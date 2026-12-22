/**
 * Metrics and logs from the shared trace handlers (the path the Pi Roam worker
 * facet uses). Uses fake instruments and a fake logger so no provider is needed.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Attributes } from "@opentelemetry/api";
import type { Logger, LogRecord } from "@opentelemetry/api-logs";
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_REQUEST_STREAM,
  ATTR_GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK,
} from "../src/attrs.ts";
import { createTraceHandlers, type TraceHookApi, type TraceMetrics } from "../src/trace-core.ts";

interface MetricRecord {
  instrument: string;
  value: number;
  attrs: Attributes;
}

function setup(semconv: "1.36" | "1.37" | "1.43" | "genai-0.1.0" = "1.43", captureContent: "metadata_only" | "full" = "metadata_only") {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const tracer = provider.getTracer("pi-otel-test");
  const records: MetricRecord[] = [];
  const instrument = (name: string) => ({
    record: (value: number, attrs: Attributes = {}) => records.push({ instrument: name, value, attrs }),
    add: (value: number, attrs: Attributes = {}) => records.push({ instrument: name, value, attrs }),
  });
  const metrics = {
    opDuration: instrument("opDuration"),
    timeToFirstToken: instrument("timeToFirstToken"),
    timePerOutputChunk: instrument("timePerOutputChunk"),
    timeToCompletion: instrument("timeToCompletion"),
    tokenUsage: instrument("tokenUsage"),
    inputTokenUsage: instrument("inputTokenUsage"),
    outputTokenUsage: instrument("outputTokenUsage"),
    usageInputTokens: instrument("usageInputTokens"),
    usageOutputTokens: instrument("usageOutputTokens"),
    usageCacheReadInputTokens: instrument("usageCacheReadInputTokens"),
    usageCacheWriteInputTokens: instrument("usageCacheWriteInputTokens"),
    usageReasoningOutputTokens: instrument("usageReasoningOutputTokens"),
    toolCalls: instrument("toolCalls"),
    toolDuration: instrument("toolDuration"),
    agentDuration: instrument("agentDuration"),
    agentInferenceCalls: instrument("agentInferenceCalls"),
    agentToolCalls: instrument("agentToolCalls"),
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
    semconv,
    captureContent,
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
    const models = {
      streamSimple: (_model: unknown, _context: unknown, streamOptions: unknown) => {
        seenTelemetry = (streamOptions as { telemetry?: unknown } | undefined)?.telemetry;
        return stream;
      },
    };
    const apiWithModels = { ...api, models };
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, apiWithModels);
    models.streamSimple({ id: "m1", provider: "p1" }, {}, { telemetry: noopTelemetry });
    assert.equal(seenTelemetry, noopTelemetry, "the host telemetry context is left unchanged");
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
    assert.deepEqual(span.events, [], "no custom span events are added to the gen_ai span");
    assert.equal(finished.find((s) => s.name === "pi.ai.request"), undefined);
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


test("genai-0.1 dialect records v0.1.0 attributes and metrics", async () => {
  const { handlers, api, records, exporter, close } = setup("genai-0.1.0", "full");
  try {
    const stream = { push: (_event: unknown) => {}, result: async () => undefined };
    (api as { models?: unknown }).models = { streamSimple: () => stream };
    handlers.session.start();
    handlers.compaction.beforeCompact({ reason: "threshold" }, api);
    handlers.generation.beforeRequest({ messages: [{ role: "user", content: "hello" }] }, api);
    (api as { models?: { streamSimple?: (...args: unknown[]) => unknown } }).models?.streamSimple?.(
      { id: "m1", provider: "p1" },
      {},
      {},
    );
    handlers.generation.beforeProviderRequest({ model: { id: "m1", provider: "p1" } }, api);
    stream.push({ type: "start", partial: {} });
    stream.push({ type: "text_start", contentIndex: 0, partial: {} });
    stream.push({ type: "text_delta", contentIndex: 0, delta: "a", partial: {} });
    handlers.tool.beforeTool({ id: "c1", name: "read", arguments: { path: "/x" } }, api);
    handlers.tool.afterTool({ id: "c1", name: "read", arguments: {} }, { isError: false }, api);
    handlers.generation.afterResponse(
      {
        provider: "p1",
        model: "m1",
        stopReason: "stop",
        content: [],
        usage: { input: 10, output: 4, cacheRead: 2, cacheWrite: 3, reasoning: 1 },
      },
      api,
    );
    handlers.endConversation("conv-1");

    const finished = exporter.getFinishedSpans();
    const llm = finished.find((span) => span.name === "chat");
    assert.ok(llm);
    assert.ok(Array.isArray(llm.attributes["gen_ai.input.messages"]), "structured input messages");
    assert.equal(llm.attributes["gen_ai.conversation.compacted"], true);
    assert.equal(llm.attributes["gen_ai.request.stream"], true);
    assert.equal(llm.attributes["gen_ai.usage.cache_write.input_tokens"], 3);
    assert.equal(llm.attributes["gen_ai.usage.cache_creation.input_tokens"], undefined);

    const by = (name: string) => records.filter((r) => r.instrument === name);
    assert.equal(by("tokenUsage").length, 0, "old token.usage is not recorded");
    assert.equal(by("opDuration")[0]?.attrs["gen_ai.operation.name"], "chat");
    assert.equal(by("opDuration")[0]?.attrs["gen_ai.provider.name"], "p1");
    assert.equal(by("inputTokenUsage")[0]?.value, 10);
    assert.equal(by("outputTokenUsage")[0]?.value, 4);
    assert.equal(by("usageInputTokens")[0]?.value, 10);
    assert.equal(by("usageInputTokens")[0]?.attrs["gen_ai.token.modality"], "unknown");
    assert.equal(by("usageOutputTokens")[0]?.value, 4);
    assert.equal(by("usageCacheReadInputTokens")[0]?.value, 2);
    assert.equal(by("usageCacheWriteInputTokens")[0]?.value, 3);
    assert.equal(by("usageReasoningOutputTokens")[0]?.value, 1);
    assert.equal(by("usageReasoningOutputTokens")[0]?.attrs["gen_ai.token.modality"], undefined);
    assert.ok((by("toolDuration")[0]?.value ?? -1) >= 0);
    assert.equal(by("toolDuration")[0]?.attrs["gen_ai.tool.name"], "read");
    assert.equal(by("timePerOutputChunk").length, 1);
    assert.equal(by("timePerOutputChunk")[0]?.attrs["gen_ai.operation.name"], "chat");
    const toolSpan = finished.find((span) => span.name === "execute_tool read");
    assert.ok(toolSpan);
    assert.deepEqual(toolSpan.attributes["gen_ai.tool.call.arguments"], { path: "/x" });
    assert.equal(by("agentDuration").length, 1);
    assert.equal(by("agentDuration")[0]?.attrs["gen_ai.operation.name"], "invoke_agent");
    assert.equal(by("agentInferenceCalls")[0]?.value, 1);
    assert.equal(by("agentToolCalls")[0]?.value, 1);
  } finally {
    await close();
  }
});
