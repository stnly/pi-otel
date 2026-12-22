/**
 * OTel adapter for pi-telemetry's TelemetryContext contract: spans, events,
 * attributes, links, status, child spans, explicit parents and propagation.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { createOtelTelemetry } from "../src/pi-telemetry.ts";

function setup() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  return { exporter, tracer: provider.getTracer("pi-otel-pi-telemetry-test"), close: () => provider.shutdown() };
}

test("maps spans, attributes, events, links and child spans", async () => {
  const { exporter, tracer, close } = setup();
  try {
    const root = createOtelTelemetry(tracer);
    const result = await root.startSpan(
      { name: "pi.ai.request", attributes: { provider: "p1", model: "m1", skip: { nested: true } } },
      async (span) => {
        span.addEvent("pi.ai.first_chunk");
        span.setAttributes({ stop: "stop" });
        await span.startSpan({ name: "child" }, async (child) => {
          child.setAttributes({ nested: true });
          child.addLink({ context: span, attributes: { kind: "parent" } });
        });
        return 7;
      },
    );
    assert.equal(result, 7);
    const spans = exporter.getFinishedSpans();
    const parent = spans.find((span) => span.name === "pi.ai.request");
    const child = spans.find((span) => span.name === "child");
    assert.ok(parent);
    assert.ok(child);
    assert.equal(parent.attributes.provider, "p1");
    assert.equal(parent.attributes.skip, undefined, "non-attribute values are dropped");
    assert.equal(parent.attributes.stop, "stop");
    assert.ok(parent.events.some((event) => event.name === "pi.ai.first_chunk"));
    assert.equal(child.parentSpanContext?.spanId, parent.spanContext().spanId);
    assert.equal(child.spanContext().traceId, parent.spanContext().traceId);
    assert.equal(child.links.length, 1);
    assert.equal(child.links[0]?.context.spanId, parent.spanContext().spanId);
  } finally {
    await close();
  }
});

test("explicit error status wins and a thrown callback ends the span as an error", async () => {
  const { exporter, tracer, close } = setup();
  try {
    const root = createOtelTelemetry(tracer);
    await root.startSpan({ name: "explicit" }, async (span) => {
      span.setStatus({ status: "error", error: { name: "provider_error", message: "rate limited" } });
    });
    await assert.rejects(
      root.startSpan({ name: "thrown" }, async () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    await root.startSpan({ name: "ok" }, async (span) => {
      span.setStatus({ status: "ok" });
    });
    const spans = exporter.getFinishedSpans();
    const explicit = spans.find((span) => span.name === "explicit");
    const thrown = spans.find((span) => span.name === "thrown");
    const ok = spans.find((span) => span.name === "ok");
    assert.equal(explicit?.status.code, SpanStatusCode.ERROR);
    assert.equal(explicit?.status.message, "rate limited");
    assert.equal(thrown?.status.code, SpanStatusCode.ERROR);
    assert.equal(thrown?.status.message, "boom");
    assert.equal(ok?.status.code, SpanStatusCode.OK);
  } finally {
    await close();
  }
});

test("propagation round-trips a W3C traceparent and children nest under the extracted parent", async () => {
  const { exporter, tracer, close } = setup();
  try {
    const root = createOtelTelemetry(tracer);
    let carrier: Record<string, string> | undefined;
    await root.startSpan({ name: "origin" }, async (span) => {
      carrier = span.propagation?.inject(span);
      assert.ok(carrier?.["traceparent"]?.startsWith("00-"));
    });
    assert.ok(carrier);
    const remote = root.propagation?.extract(carrier);
    assert.ok(remote);
    await remote.startSpan({ name: "continued" }, async () => {});
    const spans = exporter.getFinishedSpans();
    const origin = spans.find((span) => span.name === "origin");
    const continued = spans.find((span) => span.name === "continued");
    assert.ok(origin);
    assert.ok(continued);
    assert.equal(continued.spanContext().traceId, origin.spanContext().traceId);
    assert.equal(continued.parentSpanContext?.spanId, origin.spanContext().spanId);
    // Unknown carriers fall back to a root context.
    const fallback = root.propagation?.extract({ traceparent: "garbage" });
    assert.ok(fallback);
    await fallback.startSpan({ name: "fallback" }, async () => {});
    const fallbackSpan = exporter.getFinishedSpans().find((span) => span.name === "fallback");
    assert.ok(fallbackSpan);
    assert.notEqual(fallbackSpan.spanContext().traceId, origin.spanContext().traceId);
  } finally {
    await close();
  }
});

test("folded spans attach events and status to the parent without a child span", async () => {
  const { exporter, tracer, close } = setup();
  try {
    const parent = tracer.startSpan("pi.llm_request");
    const context = createOtelTelemetry(tracer, trace.setSpan(ROOT_CONTEXT, parent), ["pi.ai.request"]);
    await context.startSpan({ name: "pi.ai.request", attributes: { provider: "p1" } }, async (span) => {
      span.addEvent("pi.ai.first_chunk");
      span.setAttributes({ model: "m1" });
    });
    await context.startSpan({ name: "pi.other" }, async () => {});
    parent.end();
    const spans = exporter.getFinishedSpans();
    const llm = spans.find((span) => span.name === "pi.llm_request");
    assert.ok(llm);
    assert.equal(spans.find((span) => span.name === "pi.ai.request"), undefined);
    assert.ok(spans.find((span) => span.name === "pi.other"));
    assert.ok(llm.events.some((event) => event.name === "pi.ai.first_chunk"));
    assert.equal(llm.attributes.provider, undefined);
    assert.equal(llm.attributes.model, undefined);
  } finally {
    await close();
  }
});

test("a folded span records an error on the parent", async () => {
  const { exporter, tracer, close } = setup();
  try {
    const parent = tracer.startSpan("pi.llm_request");
    const context = createOtelTelemetry(tracer, trace.setSpan(ROOT_CONTEXT, parent), ["pi.ai.request"]);
    await assert.rejects(
      context.startSpan({ name: "pi.ai.request" }, async () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    parent.end();
    const llm = exporter.getFinishedSpans().find((span) => span.name === "pi.llm_request");
    assert.ok(llm);
    assert.equal(llm.status.code, SpanStatusCode.ERROR);
    assert.equal(llm.status.message, "boom");
  } finally {
    await close();
  }
});

test("an explicit OTel parent nests the context's spans under it", async () => {
  const { exporter, tracer, close } = setup();
  try {
    const parent = tracer.startSpan("pi.llm_request");
    const context = createOtelTelemetry(tracer, trace.setSpan(ROOT_CONTEXT, parent));
    await context.startSpan({ name: "pi.ai.request" }, async () => {});
    parent.end();
    const spans = exporter.getFinishedSpans();
    const llm = spans.find((span) => span.name === "pi.llm_request");
    const ai = spans.find((span) => span.name === "pi.ai.request");
    assert.ok(llm);
    assert.ok(ai);
    assert.equal(ai.parentSpanContext?.spanId, llm.spanContext().spanId);
    assert.equal(ai.spanContext().traceId, llm.spanContext().traceId);
  } finally {
    await close();
  }
});
