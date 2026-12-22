/**
 * An OpenTelemetry adapter for `@earendil-works/pi-telemetry`.
 *
 * Pi's packages (pi-ai, pi-durable, Chord, Pi Roam) record through a
 * vendor-neutral `TelemetryContext` / `TelemetrySpan` contract with no exporter.
 * This adapter maps those spans, events, attributes, statuses, links and
 * propagation onto the OpenTelemetry API, so pi-ai's `pi.ai.request` spans and
 * (when a host passes it as `HarnessOptions.telemetry`) Durable's
 * `pi.durable.*` spans land in the same trace as pi-otel's `pi.llm_request`.
 *
 * Metrics are deliberately omitted: pi-ai's `pi.ai.tokens` / `pi.ai.cost` /
 * `pi.ai.request.duration` overlap pi-otel's `gen_ai.*` metrics, and exporting
 * both would double-count them. Without a `metrics` member, pi-telemetry's
 * typed metric helpers fall back to the no-op metrics.
 *
 * The types are structural copies of pi-telemetry's public shapes, so pi-otel
 * takes no dependency on that package.
 */

import { ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import type {
  AttributeValue,
  Attributes,
  Context as OtelContext,
  Link,
  Span,
  SpanContext,
  Tracer,
} from "@opentelemetry/api";

export type PiTelemetryAttributes = Record<string, unknown>;

export interface PiTelemetryStatus {
  readonly status: "ok" | "error";
  readonly error?: { readonly name: string; readonly message: string };
}

export interface PiTelemetryLink {
  readonly context: PiTelemetrySpan;
  readonly attributes?: PiTelemetryAttributes;
}

export interface PiTelemetrySpanOptions {
  readonly name: string;
  readonly attributes?: PiTelemetryAttributes;
  readonly links?: readonly PiTelemetryLink[];
}

export interface PiTelemetryPropagation {
  inject(context: PiTelemetryContext): Record<string, string> | undefined;
  extract(carrier: Record<string, string> | undefined): PiTelemetrySpan;
}

export interface PiTelemetryContext {
  readonly metrics?: undefined;
  readonly propagation?: PiTelemetryPropagation;
  startSpan<T>(options: PiTelemetrySpanOptions, callback: (span: PiTelemetrySpan) => T | Promise<T>): Promise<T>;
}

export interface PiTelemetrySpan extends PiTelemetryContext {
  addLink(link: PiTelemetryLink): void;
  addEvent(name: string, attributes?: PiTelemetryAttributes): void;
  setAttributes(attributes: PiTelemetryAttributes): void;
  setStatus(status: PiTelemetryStatus): void;
}

interface SpanState {
  readonly context: OtelContext;
  readonly span: Span | undefined;
  /** Set when a folded span delegates its events and status to an existing recording span. */
  readonly foldedInto?: Span;
  readonly spanContext: SpanContext | undefined;
  explicitStatus: boolean;
}

const states = new WeakMap<object, SpanState>();

function toAttributes(attributes: PiTelemetryAttributes | undefined): Attributes {
  const result: Attributes = {};
  if (attributes === undefined) return result;
  for (const [key, value] of Object.entries(attributes)) {
    if (isAttributeValue(value)) result[key] = value;
  }
  return result;
}

function isAttributeValue(value: unknown): value is AttributeValue {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (!Array.isArray(value)) return false;
  return value.every((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean");
}

function formatTraceparent(spanContext: SpanContext): string {
  const flags = (spanContext.traceFlags & 0xff).toString(16).padStart(2, "0");
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}

function parseTraceparent(carrier: Record<string, string> | undefined): SpanContext | undefined {
  const header = carrier?.["traceparent"];
  if (typeof header !== "string") return undefined;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header.trim());
  if (match === null) return undefined;
  const traceId = match[1];
  const spanId = match[2];
  const flags = match[3];
  if (traceId === undefined || spanId === undefined || flags === undefined) return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return { traceId, spanId, traceFlags: Number.parseInt(flags, 16), isRemote: true };
}

function linkOf(link: PiTelemetryLink): Link | undefined {
  const context = states.get(link.context)?.spanContext;
  if (context === undefined) return undefined;
  const attributes = toAttributes(link.attributes);
  return Object.keys(attributes).length > 0 ? { context, attributes } : { context };
}

function makePropagation(tracer: Tracer): PiTelemetryPropagation {
  return {
    inject(target) {
      const context = states.get(target)?.spanContext;
      return context === undefined ? undefined : { traceparent: formatTraceparent(context) };
    },
    extract(carrier) {
      const remote = parseTraceparent(carrier);
      if (remote === undefined) return createOtelTelemetry(tracer);
      return createHandle(
        tracer,
        makePropagation(tracer),
        {
          context: trace.setSpanContext(ROOT_CONTEXT, remote),
          span: undefined,
          spanContext: remote,
          explicitStatus: false,
        },
        undefined,
      );
    },
  };
}

function createHandle(
  tracer: Tracer,
  propagation: PiTelemetryPropagation,
  state: SpanState,
  fold: readonly string[] | undefined,
): PiTelemetrySpan {
  const span = state.span;
  const target = state.span ?? state.foldedInto;
  const handle: PiTelemetrySpan = {
    propagation,
    startSpan<T>(options: PiTelemetrySpanOptions, callback: (child: PiTelemetrySpan) => T | Promise<T>): Promise<T> {
      return startSpan(tracer, propagation, state.context, options, callback, fold);
    },
    addLink(link) {
      if (target === undefined) return;
      const otelLink = linkOf(link);
      if (otelLink !== undefined) target.addLink(otelLink);
    },
    addEvent(name, attributes) {
      target?.addEvent(name, toAttributes(attributes));
    },
    setAttributes(attributes) {
      // A folded span's attributes duplicate the gen_ai.* attributes of the span it folds into.
      span?.setAttributes(toAttributes(attributes));
    },
    setStatus(status) {
      if (target === undefined) return;
      state.explicitStatus = true;
      if (status.status === "error") {
        const message = status.error?.message ?? status.error?.name;
        target.setStatus(message === undefined ? { code: SpanStatusCode.ERROR } : { code: SpanStatusCode.ERROR, message });
      } else if (span !== undefined) {
        span.setStatus({ code: SpanStatusCode.OK });
      }
    },
  };
  states.set(handle, state);
  return handle;
}

function startSpan<T>(
  tracer: Tracer,
  propagation: PiTelemetryPropagation,
  parent: OtelContext,
  options: PiTelemetrySpanOptions,
  callback: (span: PiTelemetrySpan) => T | Promise<T>,
  fold: readonly string[] | undefined,
): Promise<T> {
  const parentSpan = trace.getSpan(parent);
  if (fold?.includes(options.name) === true && parentSpan?.isRecording() === true) {
    const foldedState: SpanState = {
      context: parent,
      span: undefined,
      foldedInto: parentSpan,
      spanContext: parentSpan.spanContext(),
      explicitStatus: false,
    };
    const folded = createHandle(tracer, propagation, foldedState, fold);
    return (async () => {
      try {
        return await callback(folded);
      } catch (error) {
        if (!foldedState.explicitStatus) {
          parentSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    })();
  }
  const links = options.links?.map((link) => linkOf(link)).filter((link): link is Link => link !== undefined);
  const span = tracer.startSpan(
    options.name,
    {
      attributes: toAttributes(options.attributes),
      ...(links !== undefined && links.length > 0 ? { links } : {}),
    },
    parent,
  );
  const state: SpanState = {
    context: trace.setSpan(parent, span),
    span,
    spanContext: span.spanContext(),
    explicitStatus: false,
  };
  const handle = createHandle(tracer, propagation, state, fold);
  return (async () => {
    try {
      return await callback(handle);
    } catch (error) {
      if (!state.explicitStatus) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    } finally {
      span.end();
    }
  })();
}

/**
 * Creates an OTel-backed pi-telemetry context. Pass it as
 * `HarnessOptions.telemetry` to route Durable's spans and pi-ai's
 * `pi.ai.request` spans into OTel; with `parent`, its spans nest under the
 * span in that context.
 */
export function createOtelTelemetry(
  tracer: Tracer,
  parent?: OtelContext,
  fold: readonly string[] = [],
): PiTelemetrySpan {
  const context = parent ?? ROOT_CONTEXT;
  const parentSpan = trace.getSpan(context);
  return createHandle(
    tracer,
    makePropagation(tracer),
    {
      context,
      span: undefined,
      spanContext: parentSpan?.spanContext(),
      explicitStatus: false,
    },
    fold,
  );
}
