/**
 * In-process Pi Roam integration test: loads the real plugin facets through
 * Roam's public test harness, drives a tool round and a failed run with the
 * faux model provider, and asserts the spans that reach a loopback collector.
 *
 * Skips when `@earendil-works/pi-roam` is not resolvable (it is an optional
 * peer, installed outside the tree for typecheck in CI).
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

type KeyValue = { key: string; value: { stringValue?: string; boolValue?: boolean; intValue?: string } };
type WireSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: KeyValue[];
  status?: { code: number; message?: string };
  events?: { name: string; attributes?: KeyValue[] }[];
};
type Received = { path: string | undefined; text: string };

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_SERVICE_NAME",
  "PI_OTEL_CAPTURE_CONTENT",
  "PI_OTEL_SEMCONV",
  "OTEL_BSP_SCHEDULE_DELAY",
  "OTEL_BLP_SCHEDULE_DELAY",
  "OTEL_METRIC_EXPORT_INTERVAL",
  "PI_OTEL_SHUTDOWN_TIMEOUT_MS",
] as const;

function attr(attributes: KeyValue[], key: string): KeyValue["value"] | undefined {
  return attributes.find((pair) => pair.key === key)?.value;
}

test(
  "Roam harness: one turn per run, run outcomes, and a clean flush at worker end",
  { timeout: 90_000 },
  async (t) => {
    let roam: typeof import("@earendil-works/pi-roam/v1");
    let testing: typeof import("@earendil-works/pi-roam/v1/testing");
    let workerApi: typeof import("@earendil-works/pi-roam/v1/worker");
    try {
      [roam, testing, workerApi] = await Promise.all([
        import("@earendil-works/pi-roam/v1"),
        import("@earendil-works/pi-roam/v1/testing"),
        import("@earendil-works/pi-roam/v1/worker"),
      ]);
    } catch (error) {
      t.skip(`@earendil-works/pi-roam not installed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const context = roam.BACKGROUND_CONTEXT;

    const requests: Received[] = [];
    const sink = createServer(async (request, response) => {
      request.setEncoding("utf8");
      let text = "";
      for await (const chunk of request) text += chunk;
      requests.push({ path: request.url, text });
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end("{}");
    });
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    const address = sink.address();
    assert.ok(address !== null && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;

    const saved: Record<string, string | undefined> = {};
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = url;
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json";
    process.env.OTEL_SERVICE_NAME = "roam-integration";
    process.env.PI_OTEL_CAPTURE_CONTENT = "metadata_only";
    process.env.PI_OTEL_SEMCONV = "genai-0.1.0";
    process.env.OTEL_BSP_SCHEDULE_DELAY = "200";
    process.env.OTEL_BLP_SCHEDULE_DELAY = "200";
    process.env.OTEL_METRIC_EXPORT_INTERVAL = "200";
    process.env.PI_OTEL_SHUTDOWN_TIMEOUT_MS = "1500";

    let server: Awaited<ReturnType<typeof testing.testServer>> | undefined;
    let harness: Awaited<ReturnType<typeof testing.testHarness>> | undefined;
    t.after(async () => {
      try {
        await harness?.close(context);
      } finally {
        try {
          await server?.close(context);
        } finally {
          sink.closeAllConnections();
          sink.close();
          for (const key of ENV_KEYS) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
          }
        }
      }
    });

    server = await testing.testServer(
      { plugins: [PLUGIN_DIR, testing.TEST_MODEL_PROVIDER], bases: "installed" },
      context,
    );
    harness = await testing.testHarness(server, { plugins: [PLUGIN_DIR] }, context);

    const toolCall = workerApi.fauxAssistantMessage(
      [workerApi.fauxToolCall("codemode", { code: "return 'integration-tool-fixture';" })],
      { stopReason: "toolUse" },
    );
    const { durable } = await harness.harness(context);
    const conversation = await durable.root(context);
    const live = () => durable.snapshot(workerApi.LiveDoc, conversation.id, context);
    const taskIds: number[] = [];
    const track = (message: typeof toolCall) => async () => {
      const taskId = (await live())?.run?.taskId;
      assert.ok(taskId);
      taskIds.push(taskId);
      return message;
    };

    // Run 1: model -> tool -> model, one turn across the generation handover.
    harness.respond([
      track(toolCall),
      track(workerApi.fauxAssistantMessage([workerApi.fauxText("integration-answer-fixture")])),
    ]);
    const done = await harness.ask("integration-input-fixture", context);
    assert.equal(done.status, "done");
    assert.equal(new Set(taskIds).size, 2, "the tool round handed the run to a new generation");

    // Run 2: the first request holds its model; the successor fails lookup before beforeRequest.
    const { model } = await conversation.agent(context);
    assert.ok(model);
    harness.respond([
      async () => {
        const reply = await track(toolCall)();
        await conversation.configure({ model: { ...model, modelId: "missing-integration-model" } }, context);
        return reply;
      },
    ]);
    const failed = await harness.ask("integration-input-fixture", context);
    assert.equal(failed.status, "unanswered");
    assert.equal(failed.reason, "no_model");

    const { value: worker } = await harness.host.registry(workerApi.WorkerRuntime, context);
    worker.end();
    for (let i = 0; i < 200 && !requests.some(({ text }) => text.includes("pi.session.end")); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(requests.some(({ text }) => text.includes("pi.session.end")), "worker end flushed the session end log");

    const bodies = requests.filter(({ path }) => path?.endsWith("/v1/traces")).map(({ text }) => JSON.parse(text) as {
      resourceSpans: {
        resource: { attributes: KeyValue[] };
        scopeSpans: { spans: WireSpan[] }[];
      }[];
    });
    const spans = bodies.flatMap(({ resourceSpans }) =>
      resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans: list }) => list)),
    );
    const turns = spans.filter(({ name }) => name === "pi.turn");
    assert.equal(turns.length, 2, "one turn span per run");
    const [answered, unanswered] = turns;
    assert.ok(answered && unanswered);
    assert.equal(attr(answered.attributes, "pi.turn.outcome")?.stringValue, "answered");
    assert.equal(attr(answered.attributes, "pi.turn.reason")?.stringValue, "answer");
    assert.notEqual(answered.status?.code, 2, "answered run is not an error");
    assert.equal(attr(unanswered.attributes, "pi.turn.outcome")?.stringValue, "unanswered");
    assert.equal(attr(unanswered.attributes, "pi.turn.reason")?.stringValue, "no_model");
    assert.equal(unanswered.status?.code, 2, "unanswered run is an error");

    const childrenOf = (span: WireSpan) =>
      spans.filter(({ parentSpanId }) => parentSpanId === span.spanId).map(({ name }) => name).sort();
    assert.deepEqual(childrenOf(answered), ["chat", "chat", "execute_tool codemode"]);
    assert.deepEqual(childrenOf(unanswered), ["chat", "execute_tool codemode"]);
    assert.ok(answered.events?.some((event) => event.name === "pi.answer.committed"));
    for (const span of spans) {
      assert.equal(span.traceId, answered.traceId, "every span on the conversation trace");
    }

    const allText = requests.map(({ text }) => text).join("\n");
    assert.match(allText, /roam-integration/, "resource service.name from the environment");
    assert.doesNotMatch(allText, /integration-(input|answer|tool)-fixture/, "metadata_only ships no payloads");
  },
);
