/**
 * Metrics and logs from the shared trace handlers (the path the Pi Roam worker
 * facet uses). Uses fake instruments and a fake logger so no provider is needed.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Attributes } from "@opentelemetry/api";
import type { Logger, LogRecord } from "@opentelemetry/api-logs";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_REQUEST_STREAM,
  ATTR_GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK,
  EVENT_GEN_AI_FIRST_TOKEN,
} from "../src/attrs.ts";
import { createTraceHandlers, type TraceHookApi, type TraceMetrics } from "../src/trace-core.ts";

interface MetricRecord {
  instrument: string;
  value: number;
  attrs: Attributes;
}

function setup() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const tracer = provider.getTracer("pi-otel-test");
  const records: MetricRecord[] = [];
  const instrument = (name: string) => ({
    record: (value: number, attrs: Attributes = {}) => records.push({ instrument: name, value, attrs }),
    add: (value: number, attrs: Attributes = {}) => records.push({ instrument: name, value, attrs }),
  });
  const metrics = {
    opDuration: instrument("opDuration"),
    timeToFirstToken: instrument("timeToFirstToken"),
    timeToCompletion: instrument("timeToCompletion"),
    tokenUsage: instrument("tokenUsage"),
    toolCalls: instrument("toolCalls"),
    promptCount: instrument("promptCount"),
    turnCount: instrument("turnCount"),
    turnCancellations: instrument("turnCancellations"),
    compactionCount: instrument("compactionCount"),
    sessionDuration: instrument("sessionDuration"),
  } as unknown as TraceMetrics;
  const logs: LogRecord[] = [];
  const logger = {
    emit(record: LogRecord) {
      logs.push(record);
    },
  } as unknown as Logger;
  let now = 1000;
  const api: TraceHookApi = { conversationId: "conv-1", taskId: "task-1", now: () => now };
  const handlers = createTraceHandlers({
    tracer,
    metrics,
    logger,
    sessionId: "session-1",
    cwd: "/work",
  });
  return {
    handlers,
    api,
    records,
    logs,
    exporter,
    advance: (ms: number) => {
      now += ms;
    },
    close: () => provider.shutdown(),
  };
}

test("generation hooks record duration, token usage, prompt and turn counts", async () => {
  const { handlers, api, records, advance, close } = setup();
  try {
    handlers.generation.beforeRequest({ messages: [{ role: "system" }, { role: "user" }] }, api);
    handlers.generation.beforeProviderRequest({ model: { id: "m1", provider: "p1" } }, api);
    advance(500);
    handlers.generation.afterResponse(
      {
        provider: "p1",
        model: "m1",
        responseModel: "m1-2026",
        stopReason: "stop",
        content: [{ type: "text", text: "hi" }],
        usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 },
      },
      api,
    );

    const byName = (name: string) => records.filter((r) => r.instrument === name);
    assert.equal(byName("turnCount")[0]?.value, 1);
    assert.equal(byName("promptCount")[0]?.value, 1);
    assert.equal(byName("opDuration")[0]?.value, 0.5);
    assert.equal(byName("timeToCompletion")[0]?.value, 0.5);
    const tokens = byName("tokenUsage").map((r) => [r.attrs["gen_ai.token.type"], r.value]);
    assert.deepEqual(tokens, [
      ["input", 10],
      ["output", 4],
    ]);
    // A second request with the same user count adds no prompt.
    handlers.generation.beforeRequest({ messages: [{ role: "system" }, { role: "user" }] }, api);
    assert.equal(byName("promptCount").length, 1);
    assert.equal(byName("turnCount").length, 2);
  } finally {
    await close();
  }
});

test("tool, error, compaction and session events record metrics and logs", async () => {
  const { handlers, api, records, logs, close } = setup();
  try {
    handlers.session.start();
    handlers.tool.beforeTool({ id: "call-1", name: "read", arguments: { path: "a" } }, api);
    handlers.tool.afterTool({ id: "call-1", name: "read", arguments: { path: "a" } }, { isError: false }, api);
    handlers.tool.beforeTool({ id: "call-2", name: "bash", arguments: { command: "false" } }, api);
    handlers.tool.afterTool(
      { id: "call-2", name: "bash", arguments: { command: "false" } },
      { isError: true },
      api,
    );
    handlers.compaction.beforeCompact({ reason: "threshold", entries: [{}, {}] }, api);
    handlers.session.end();

    const names = records.map((r) => r.instrument);
    assert.equal(names.filter((n) => n === "toolCalls").length, 2);
    assert.equal(records.find((r) => r.instrument === "toolCalls" && r.attrs["error.type"] === "tool_error")?.value, 1);
    assert.equal(records.find((r) => r.instrument === "compactionCount")?.value, 1);
    assert.ok((records.find((r) => r.instrument === "sessionDuration")?.value ?? -1) >= 0);

    const events = logs.map((l) => l.attributes?.["event.name"]);
    assert.deepEqual(events, ["pi.session.start", "pi.tool.error", "pi.session.compact", "pi.session.end"]);
  } finally {
    await close();
  }
});

test("first content event on the model stream records time to first token", async () => {
  const { handlers, api, records, exporter, close } = setup();
  try {
    const events: unknown[] = [];
    const stream = {
      push(event: unknown) {
        events.push(event);
      },
      result: async () => undefined,
    };
    const noopTelemetry = Object.freeze({});
    let seenTelemetry: unknown;
    let requestSpan: Promise<unknown> | undefined;
    const models = {
      streamSimple: (_model: unknown, _context: unknown, streamOptions: unknown) => {
        const telemetry = (streamOptions as { telemetry?: { startSpan: Function } } | undefined)?.telemetry;
        seenTelemetry = telemetry;
        if (telemetry !== undefined) {
          requestSpan = telemetry.startSpan(
            { name: "pi.ai.request", attributes: { provider: "p1" } },
            async (span: { addEvent: (name: string) => void }) => {
              span.addEvent("pi.ai.first_chunk");
            },
          );
        }
        return stream;
      },
    };
    const apiWithModels = { ...api, models };
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, apiWithModels);
    models.streamSimple({ id: "m1", provider: "p1" }, {}, { telemetry: noopTelemetry });
    await requestSpan;
    assert.ok(seenTelemetry !== noopTelemetry, "an inert host telemetry context is replaced");
    assert.equal(typeof (seenTelemetry as { startSpan?: unknown }).startSpan, "function");
    stream.push({ type: "start", partial: {} });
    assert.equal(records.find((r) => r.instrument === "timeToFirstToken"), undefined, "start is TTFB, not TTFT");
    handlers.generation.beforeProviderRequest({ model: { id: "m1", provider: "p1" } }, apiWithModels);
    stream.push({ type: "text_start", contentIndex: 0, partial: {} });
    stream.push({ type: "text_delta", contentIndex: 0, delta: "hi", partial: {} });
    const ttft = records.filter((r) => r.instrument === "timeToFirstToken");
    assert.equal(ttft.length, 1, "only the first content event records TTFT");
    assert.ok((ttft[0]?.value ?? -1) >= 0);
    assert.equal(ttft[0]?.attrs[ATTR_GEN_AI_PROVIDER_NAME], "p1");
    assert.equal(ttft[0]?.attrs[ATTR_GEN_AI_REQUEST_MODEL], "m1");

    handlers.generation.afterResponse(
      { provider: "p1", model: "m1", stopReason: "stop", content: [] },
      apiWithModels,
    );
    const finished = exporter.getFinishedSpans();
    const span = finished.find((s) => s.name === "pi.llm_request");
    assert.ok(span);
    assert.equal(span.attributes[ATTR_GEN_AI_REQUEST_STREAM], true);
    assert.ok(typeof span.attributes[ATTR_GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK] === "number");
    assert.ok(span.events.some((event) => event.name === EVENT_GEN_AI_FIRST_TOKEN));
    const aiRequest = finished.find((s) => s.name === "pi.ai.request");
    assert.ok(aiRequest, "pi-ai telemetry lands as a child span");
    assert.equal(aiRequest.parentSpanContext?.spanId, span.spanContext().spanId);
    assert.equal(aiRequest.spanContext().traceId, span.spanContext().traceId);
    assert.ok(aiRequest.events.some((event) => event.name === "pi.ai.first_chunk"));
  } finally {
    await close();
  }
});

test("llm errors log and aborted responses bump cancellations", async () => {
  const { handlers, api, records, logs, close } = setup();
  try {
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api);
    handlers.generation.afterResponse(
      {
        provider: "p1",
        model: "m1",
        stopReason: "error",
        errorMessage: "rate limited",
        content: [],
      },
      api,
    );
    assert.equal(records.find((r) => r.instrument === "turnCancellations"), undefined);
    assert.ok(logs.some((l) => l.attributes?.["event.name"] === "pi.llm_request.error"));

    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api);
    handlers.generation.afterResponse(
      { provider: "p1", model: "m1", stopReason: "aborted", content: [] },
      api,
    );
    assert.equal(records.find((r) => r.instrument === "turnCancellations")?.value, 1);
  } finally {
    await close();
  }
});
