/**
 * Turn spans, run outcomes, missed-start synthesis, and end-of-session span
 * cleanup in the shared Durable handlers (the path the Pi Roam worker facet
 * uses).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  ATTR_PI_CANCELLED,
  ATTR_PI_MISSING_START,
  ATTR_PI_ORPHANED,
  ATTR_PI_TURN_OUTCOME,
  ATTR_PI_TURN_REASON,
  EVENT_PI_ANSWER_COMMITTED,
  SPAN_TURN,
} from "../src/attrs.ts";
import { conversationTraceId, createTraceHandlers, type TraceHookApi } from "../src/trace-core.ts";

function setup(options: { turns?: boolean; semconv?: "1.43" | "genai-0.1.0" } = {}) {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const handlers = createTraceHandlers({
    tracer: provider.getTracer("pi-otel-test"),
    semconv: options.semconv ?? "genai-0.1.0",
    captureContent: "metadata_only",
    sessionId: "session-1",
    turns: options.turns,
  });
  const api = (taskId = "task-1", conversationId = "conv-1"): TraceHookApi => ({
    conversationId,
    taskId,
  });
  const runEndApi = (conversationId = "conv-1"): TraceHookApi => ({ conversationId });
  const reply = (stopReason = "stop") => ({
    provider: "p1",
    model: "m1",
    stopReason,
    content: [{ type: "text", text: "hi" }],
    usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 },
  });
  const call = { id: "call-1", name: "read", arguments: { path: "a" } };
  const spans = () => exporter.getFinishedSpans();
  const byName = (name: string) => spans().filter((span) => span.name === name);
  const one = (name: string): ReadableSpan => {
    const found = byName(name);
    assert.equal(found.length, 1, `expected one ${name} span, got ${found.length}`);
    return found[0]!;
  };
  return {
    handlers,
    api,
    runEndApi,
    reply,
    call,
    spans,
    byName,
    one,
    close: () => provider.shutdown(),
  };
}

test("one turn span per run, with model and tool spans parented under it", async () => {
  const { handlers, api, runEndApi, reply, call, spans, byName, one, close } = setup({ turns: true });
  try {
    // First generation: model calls a tool.
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-1"));
    handlers.generation.beforeProviderRequest({ model: { id: "m1", provider: "p1" } }, api("task-1"));
    handlers.generation.afterResponse(reply("toolUse"), api("task-1"));
    handlers.tool.beforeTool(call, api("task-1"));
    handlers.tool.afterTool(call, { output: "ok" }, api("task-1"));

    // The tool round hands the run to a new generation: same turn.
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-2"));
    handlers.generation.afterResponse(reply("stop"), api("task-2"));
    handlers.generation.afterRun({ reason: "answer" }, api("task-2"));
    handlers.generation.onRunEnd({ kind: "answered", reason: "answer", taskId: "task-2" }, runEndApi());

    const turn = one(SPAN_TURN);
    assert.equal(turn.spanContext().traceId, conversationTraceId("conv-1"));
    assert.equal(turn.parentSpanContext?.traceId, conversationTraceId("conv-1"), "turn on the conversation trace");
    assert.equal(turn.attributes[ATTR_PI_TURN_OUTCOME], "answered");
    assert.equal(turn.attributes[ATTR_PI_TURN_REASON], "answer");
    assert.equal(turn.attributes["gen_ai.conversation.id"], "conv-1");
    assert.notEqual(turn.status.code, SpanStatusCode.ERROR);
    const event = turn.events.find((e) => e.name === EVENT_PI_ANSWER_COMMITTED);
    assert.ok(event, "answer-committed event on the turn");
    assert.equal(event.attributes?.[ATTR_PI_TURN_REASON], "answer");

    const models = byName("chat");
    assert.equal(models.length, 2, "one model span per generation");
    for (const model of models) {
      assert.equal(model.parentSpanContext?.spanId, turn.spanContext().spanId, "model under the turn");
      assert.equal(model.spanContext().traceId, turn.spanContext().traceId);
    }
    const tool = one("execute_tool read");
    assert.equal(tool.parentSpanContext?.spanId, turn.spanContext().spanId, "tool under the turn");
    assert.equal(spans().length, 4);
  } finally {
    await close();
  }
});

test("an unanswered run ends its turn with ERROR status and closes open spans as orphaned", async () => {
  const { handlers, api, runEndApi, call, one, byName, close } = setup({ turns: true });
  try {
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-1"));
    handlers.tool.beforeTool(call, api("task-1"));
    handlers.generation.onRunEnd({ kind: "unanswered", reason: "no_model" }, runEndApi());

    const turn = one(SPAN_TURN);
    assert.equal(turn.attributes[ATTR_PI_TURN_OUTCOME], "unanswered");
    assert.equal(turn.attributes[ATTR_PI_TURN_REASON], "no_model");
    assert.equal(turn.status.code, SpanStatusCode.ERROR);
    assert.equal(turn.status.message, "no_model");
    assert.equal(turn.events.length, 0, "no answer-committed event on an unanswered run");

    assert.equal(one("chat").attributes[ATTR_PI_ORPHANED], true);
    assert.equal(one("execute_tool read").attributes[ATTR_PI_ORPHANED], true);
  } finally {
    await close();
  }
});

test("an aborted run marks its turn cancelled", async () => {
  const { handlers, api, runEndApi, one, close } = setup({ turns: true });
  try {
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-1"));
    handlers.generation.onRunEnd({ kind: "unanswered", reason: "aborted" }, runEndApi());
    assert.equal(one(SPAN_TURN).attributes[ATTR_PI_CANCELLED], true);
  } finally {
    await close();
  }
});

test("a response whose start was not observed still lands on the turn, tagged missing_start", async () => {
  const { handlers, api, runEndApi, reply, call, one, close } = setup({ turns: true });
  try {
    // No beforeRequest and no beforeTool: the facet loaded mid-run.
    handlers.generation.afterResponse(reply("stop"), api("task-9"));
    handlers.tool.afterTool(call, { isError: true }, api("task-9"));
    handlers.generation.onRunEnd({ kind: "answered", reason: "answer" }, runEndApi());

    const turn = one(SPAN_TURN);
    const model = one("chat");
    assert.equal(model.parentSpanContext?.spanId, turn.spanContext().spanId);
    assert.equal(model.attributes[ATTR_PI_MISSING_START], true);
    assert.equal(model.attributes["gen_ai.usage.input_tokens"], 10);

    const tool = one("execute_tool read");
    assert.equal(tool.parentSpanContext?.spanId, turn.spanContext().spanId);
    assert.equal(tool.attributes[ATTR_PI_MISSING_START], true);
    assert.equal(tool.status.code, SpanStatusCode.ERROR, "tool error still recorded");
  } finally {
    await close();
  }
});

test("session.end closes open model, tool and turn spans as cancelled", async () => {
  const { handlers, api, call, spans, one, close } = setup({ turns: true });
  try {
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-1"));
    handlers.tool.beforeTool(call, api("task-1"));
    handlers.session.end();

    assert.equal(spans().length, 3);
    assert.equal(one(SPAN_TURN).attributes[ATTR_PI_CANCELLED], true);
    assert.equal(one("chat").attributes[ATTR_PI_CANCELLED], true);
    assert.equal(one("execute_tool read").attributes[ATTR_PI_CANCELLED], true);
  } finally {
    await close();
  }
});

test("a new request attempt closes the previous open model span as orphaned", async () => {
  const { handlers, api, runEndApi, reply, one, byName, close } = setup({ turns: true });
  try {
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-1"));
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-1"));
    handlers.generation.afterResponse(reply("stop"), api("task-1"));
    handlers.generation.onRunEnd({ kind: "answered", reason: "answer" }, runEndApi());

    const models = byName("chat");
    assert.equal(models.length, 2);
    assert.equal(models[0]?.attributes[ATTR_PI_ORPHANED], true, "the abandoned attempt is marked orphaned");
    assert.equal(models[1]?.attributes[ATTR_PI_ORPHANED], undefined);
    assert.equal(one(SPAN_TURN).attributes[ATTR_PI_TURN_OUTCOME], "answered");
  } finally {
    await close();
  }
});

test("turns stay flat when the host does not bind onRunEnd", async () => {
  const { handlers, api, runEndApi, reply, call, byName, one, close } = setup();
  try {
    handlers.generation.beforeRequest({ messages: [{ role: "user" }] }, api("task-1"));
    handlers.generation.afterResponse(reply("stop"), api("task-1"));
    handlers.tool.beforeTool(call, api("task-1"));
    handlers.tool.afterTool(call, { output: "ok" }, api("task-1"));
    handlers.generation.onRunEnd({ kind: "answered", reason: "answer" }, runEndApi());

    assert.equal(byName(SPAN_TURN).length, 0, "no turn span without onRunEnd");
    const chat = one("chat");
    const tool = one("execute_tool read");
    assert.equal(chat.parentSpanContext?.traceId, conversationTraceId("conv-1"), "still on the conversation trace");
    assert.equal(tool.parentSpanContext?.traceId, conversationTraceId("conv-1"));
    const spanIds = new Set(byName("chat").concat(byName("execute_tool read")).map((s) => s.spanContext().spanId));
    assert.ok(!spanIds.has(chat.parentSpanContext?.spanId ?? ""), "model parented to the synthetic root");
  } finally {
    await close();
  }
});
