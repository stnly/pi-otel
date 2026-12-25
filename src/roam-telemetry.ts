/**
 * Telemetry runtime for the Pi Roam worker facet.
 *
 * Builds the OTLP tracer, meter and logger providers from the same
 * `ResolvedConfig` the coding-agent extension uses, and returns the tracer,
 * metric instruments and logger the Durable hooks write to. The providers are
 * owned by the worker facet and shut down from `WorkerRuntime.atEnd`.
 *
 * All OTel packages are listed under `chord.external` in package.json so the
 * plugin build keeps them external (their code uses dynamic imports, which a
 * plugin script refuses).
 */

import { randomBytes } from "node:crypto";
import { trace, type MeterProvider as ApiMeterProvider, type Tracer } from "@opentelemetry/api";
import type { Logger } from "@opentelemetry/api-logs";
import { Metadata } from "@grpc/grpc-js";
import { OTLPLogExporter as LogGrpcExporter } from "@opentelemetry/exporter-logs-otlp-grpc";
import { OTLPLogExporter as LogHttpExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPLogExporter as LogProtoExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { AggregationTemporalityPreference } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPMetricExporter as MetricGrpcExporter } from "@opentelemetry/exporter-metrics-otlp-grpc";
import { OTLPMetricExporter as MetricHttpExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPMetricExporter as MetricProtoExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter as TraceGrpcExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
import { OTLPTraceExporter as TraceHttpExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPTraceExporter as TraceProtoExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_INSTANCE_ID, ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import {
  BatchLogRecordProcessor,
  ConsoleLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
  type LogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  ConsoleMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics";
import {
  AlwaysOffSampler,
  TracerProvider,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  type Sampler,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import {
  METRIC_COMPACTION_COUNT,
  METRIC_GEN_AI_EXECUTE_TOOL_DURATION,
  METRIC_GEN_AI_INFERENCE_DURATION,
  METRIC_GEN_AI_INFERENCE_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_OUTPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_TIME_PER_OUTPUT_CHUNK,
  METRIC_GEN_AI_INFERENCE_TIME_TO_FIRST_CHUNK,
  METRIC_GEN_AI_INFERENCE_USAGE_CACHE_READ_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_CACHE_WRITE_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_OUTPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_REASONING_OUTPUT_TOKENS,
  METRIC_GEN_AI_INVOKE_AGENT_DURATION,
  METRIC_GEN_AI_INVOKE_AGENT_INFERENCE_CALLS,
  METRIC_GEN_AI_INVOKE_AGENT_TOOL_CALLS,
  METRIC_GEN_AI_TIME_TO_FIRST_CHUNK,
  METRIC_LLM_TIME_TO_COMPLETION,
  METRIC_LLM_TTFT,
  METRIC_OP_DURATION,
  METRIC_PROMPT_COUNT,
  METRIC_SESSION_DURATION,
  METRIC_TOKEN_USAGE,
  METRIC_TOOL_CALLS,
  METRIC_TURN_CANCELLATIONS,
  METRIC_TURN_COUNT,
} from "./attrs.js";
import type { ResolvedConfig } from "./config.js";
import type { TraceMetrics } from "./trace-core.js";

export interface RoamTelemetry {
  readonly tracer: Tracer;
  readonly metrics: TraceMetrics | null;
  readonly logger: Logger | null;
  /** Flushes and shuts down every provider the runtime created. */
  shutdown(): Promise<void>;
}

interface Stoppable {
  forceFlush?(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Builds the telemetry runtime for `cfg`. Returns null when every signal is
 * disabled or no exporter is active.
 */
export function buildRoamTelemetry(cfg: ResolvedConfig, version: string): RoamTelemetry | null {
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: cfg.serviceName,
    [ATTR_SERVICE_VERSION]: version,
    [ATTR_SERVICE_INSTANCE_ID]: `${process.pid}-${randomBytes(4).toString("hex")}`,
    "pi.cwd": cfg.cwd,
    "pi.extension.name": "pi-otel",
    "pi.extension.version": version,
    ...cfg.resourceAttributes,
  });

  let traceProvider: TracerProvider | undefined;
  if (cfg.enabled && cfg.traces.enabled) {
    const processors = traceProcessors(cfg);
    if (processors.length > 0) {
      traceProvider = new TracerProvider({
        resource,
        sampler: buildSampler(cfg),
        spanProcessors: processors,
      });
    }
  }

  let meterProvider: MeterProvider | undefined;
  if (cfg.enabled && cfg.metrics.enabled) {
    const readers: PeriodicExportingMetricReader[] = [];
    for (const token of cfg.metricsExporters) {
      if (token === "none") continue;
      if (token === "console") {
        readers.push(
          new PeriodicExportingMetricReader({
            exporter: new ConsoleMetricExporter(),
            exportIntervalMillis: cfg.metricExportInterval,
          }),
        );
      } else if (token === "otlp") {
        readers.push(
          new PeriodicExportingMetricReader({
            exporter: metricExporter(cfg),
            exportIntervalMillis: cfg.metricExportInterval,
          }),
        );
      }
    }
    if (readers.length > 0) meterProvider = new MeterProvider({ resource, readers });
  }

  let loggerProvider: LoggerProvider | undefined;
  if (cfg.enabled && cfg.logs.enabled) {
    const processors: LogRecordProcessor[] = [];
    for (const token of cfg.logsExporters) {
      if (token === "none") continue;
      if (token === "console") {
        processors.push(new SimpleLogRecordProcessor({ exporter: new ConsoleLogRecordExporter() }));
      } else if (token === "otlp") {
        processors.push(
          new BatchLogRecordProcessor({
            exporter: logExporter(cfg),
            scheduledDelayMillis: cfg.logsExportInterval,
            maxQueueSize: cfg.logsMaxQueueSize,
            maxExportBatchSize: cfg.logsMaxExportBatchSize,
            exportTimeoutMillis: cfg.logsBatchExportTimeoutMs,
          }),
        );
      }
    }
    if (processors.length > 0) loggerProvider = new LoggerProvider({ resource, processors });
  }

  if (traceProvider === undefined && meterProvider === undefined && loggerProvider === undefined) return null;

  const tracer = traceProvider?.getTracer("pi-otel", version) ?? trace.getTracer("pi-otel", version);
  const metrics = meterProvider ? createTraceMetrics(meterProvider, version, cfg.semconv) : null;
  const logger = loggerProvider ? loggerProvider.getLogger("pi-otel", version) : null;

  return {
    tracer,
    metrics,
    logger,
    async shutdown() {
      const providers: Stoppable[] = [];
      if (traceProvider !== undefined) providers.push(traceProvider);
      if (meterProvider !== undefined) providers.push(meterProvider);
      if (loggerProvider !== undefined) providers.push(loggerProvider);
      const stop = async (provider: Stoppable): Promise<void> => {
        try {
          await provider.forceFlush?.();
        } catch {
          /* best-effort */
        }
        try {
          await provider.shutdown();
        } catch {
          /* best-effort */
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, cfg.shutdownTimeoutMs);
      });
      await Promise.race([Promise.allSettled(providers.map(stop)).then(() => undefined), timeout]);
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

function createTraceMetrics(provider: ApiMeterProvider, version: string, semconv: ResolvedConfig["semconv"]): TraceMetrics {
  const meter = provider.getMeter("pi-otel", version);
  const genai01 = semconv === "genai-0.1.0";
  const ttftName = genai01
    ? METRIC_GEN_AI_INFERENCE_TIME_TO_FIRST_CHUNK
    : semconv === "1.43"
      ? METRIC_GEN_AI_TIME_TO_FIRST_CHUNK
      : METRIC_LLM_TTFT;
  const metrics: TraceMetrics = {
    opDuration: meter.createHistogram(genai01 ? METRIC_GEN_AI_INFERENCE_DURATION : METRIC_OP_DURATION, {
      description: "Duration of GenAI client operations",
      unit: "s",
    }),
    timeToFirstToken: meter.createHistogram(ttftName, {
      description: "Time from request start to the first streamed content chunk",
      unit: "s",
    }),
    timeToCompletion: meter.createHistogram(METRIC_LLM_TIME_TO_COMPLETION, {
      description: "Duration of LLM operations from request start to completion",
      unit: "s",
    }),
    toolCalls: meter.createCounter(METRIC_TOOL_CALLS, {
      description: "Total number of tool calls invoked by the agent",
      unit: "{call}",
    }),
    promptCount: meter.createCounter(METRIC_PROMPT_COUNT, {
      description: "User prompts (agent interactions)",
      unit: "{prompt}",
    }),
    turnCount: meter.createCounter(METRIC_TURN_COUNT, {
      description: "LLM turns",
      unit: "{turn}",
    }),
    turnCancellations: meter.createCounter(METRIC_TURN_CANCELLATIONS, {
      description: "Agent turns cancelled via abort signal",
      unit: "{turn}",
    }),
    compactionCount: meter.createCounter(METRIC_COMPACTION_COUNT, {
      description: "Context compaction events",
      unit: "{event}",
    }),
    sessionDuration: meter.createHistogram(METRIC_SESSION_DURATION, {
      description: "Duration of a pi session",
      unit: "s",
    }),
  };
  if (genai01) {
    metrics.timePerOutputChunk = meter.createHistogram(METRIC_GEN_AI_INFERENCE_TIME_PER_OUTPUT_CHUNK, {
      description: "Time between streamed output chunks after the first",
      unit: "s",
    });
    metrics.inputTokenUsage = meter.createHistogram(METRIC_GEN_AI_INFERENCE_INPUT_TOKENS, {
      description: "Input tokens per inference operation",
      unit: "{token}",
    });
    metrics.outputTokenUsage = meter.createHistogram(METRIC_GEN_AI_INFERENCE_OUTPUT_TOKENS, {
      description: "Output tokens per inference operation",
      unit: "{token}",
    });
    metrics.usageInputTokens = meter.createCounter(METRIC_GEN_AI_INFERENCE_USAGE_INPUT_TOKENS, {
      description: "Input tokens used, including cached tokens",
      unit: "{token}",
    });
    metrics.usageOutputTokens = meter.createCounter(METRIC_GEN_AI_INFERENCE_USAGE_OUTPUT_TOKENS, {
      description: "Output tokens used, including reasoning tokens",
      unit: "{token}",
    });
    metrics.usageCacheReadInputTokens = meter.createCounter(METRIC_GEN_AI_INFERENCE_USAGE_CACHE_READ_INPUT_TOKENS, {
      description: "Input tokens served from a provider-managed cache",
      unit: "{token}",
    });
    metrics.usageCacheWriteInputTokens = meter.createCounter(METRIC_GEN_AI_INFERENCE_USAGE_CACHE_WRITE_INPUT_TOKENS, {
      description: "Input tokens written to a provider-managed cache",
      unit: "{token}",
    });
    metrics.usageReasoningOutputTokens = meter.createCounter(METRIC_GEN_AI_INFERENCE_USAGE_REASONING_OUTPUT_TOKENS, {
      description: "Output tokens used for reasoning",
      unit: "{token}",
    });
    metrics.toolDuration = meter.createHistogram(METRIC_GEN_AI_EXECUTE_TOOL_DURATION, {
      description: "Duration of a single tool execution",
      unit: "s",
    });
    metrics.agentDuration = meter.createHistogram(METRIC_GEN_AI_INVOKE_AGENT_DURATION, {
      description: "End-to-end duration of a single agent invocation",
      unit: "s",
    });
    metrics.agentInferenceCalls = meter.createHistogram(METRIC_GEN_AI_INVOKE_AGENT_INFERENCE_CALLS, {
      description: "Inference calls made during a single agent invocation",
      unit: "{inference_call}",
    });
    metrics.agentToolCalls = meter.createHistogram(METRIC_GEN_AI_INVOKE_AGENT_TOOL_CALLS, {
      description: "Tool calls made during a single agent invocation",
      unit: "{tool_call}",
    });
  } else {
    metrics.tokenUsage = meter.createHistogram(METRIC_TOKEN_USAGE, {
      description: "Number of tokens used in GenAI client operations",
      unit: "{token}",
    });
  }
  return metrics;
}

function traceProcessors(cfg: ResolvedConfig): SpanProcessor[] {
  const processors: SpanProcessor[] = [];
  for (const token of cfg.tracesExporters) {
    if (token === "none") continue;
    if (token === "console") {
      processors.push(new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() }));
    } else if (token === "otlp") {
      processors.push(
        new BatchSpanProcessor({ exporter: traceExporter(cfg),
          scheduledDelayMillis: cfg.tracesExportInterval,
          maxQueueSize: cfg.tracesMaxQueueSize,
          maxExportBatchSize: cfg.tracesMaxExportBatchSize,
          exportTimeoutMillis: cfg.tracesBatchExportTimeoutMs,
        }),
      );
    }
  }
  return processors;
}

function metadataOf(headers: Record<string, string>): Metadata {
  const metadata = new Metadata();
  for (const [key, value] of Object.entries(headers)) metadata.set(key, value);
  return metadata;
}

function timeoutOf(exportTimeoutMs: number, shutdownTimeoutMs: number): number {
  return Math.max(100, Math.min(exportTimeoutMs, shutdownTimeoutMs));
}

function temporalityPreference(): AggregationTemporalityPreference {
  const raw = process.env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE?.trim().toLowerCase();
  if (raw === "cumulative") return AggregationTemporalityPreference.CUMULATIVE;
  if (raw === "lowmemory") return AggregationTemporalityPreference.LOWMEMORY;
  return AggregationTemporalityPreference.DELTA;
}

function traceExporter(cfg: ResolvedConfig): SpanExporter {
  const timeoutMillis = timeoutOf(cfg.tracesExportTimeoutMs, cfg.shutdownTimeoutMs);
  if (cfg.protocol === "grpc") {
    return new TraceGrpcExporter({ url: cfg.tracesEndpoint, metadata: metadataOf(cfg.tracesHeaders), timeoutMillis });
  }
  const options = { url: cfg.tracesEndpoint, headers: cfg.tracesHeaders, timeoutMillis };
  return cfg.protocol === "http/json" ? new TraceHttpExporter(options) : new TraceProtoExporter(options);
}

function metricExporter(cfg: ResolvedConfig): PushMetricExporter {
  const timeoutMillis = timeoutOf(cfg.metricsExportTimeoutMs, cfg.shutdownTimeoutMs);
  const temporalityPreferenceValue = temporalityPreference();
  if (cfg.protocol === "grpc") {
    return new MetricGrpcExporter({
      url: cfg.metricsEndpoint,
      metadata: metadataOf(cfg.metricsHeaders),
      timeoutMillis,
      temporalityPreference: temporalityPreferenceValue,
    });
  }
  const options = {
    url: cfg.metricsEndpoint,
    headers: cfg.metricsHeaders,
    timeoutMillis,
    temporalityPreference: temporalityPreferenceValue,
  };
  return cfg.protocol === "http/json" ? new MetricHttpExporter(options) : new MetricProtoExporter(options);
}

function logExporter(cfg: ResolvedConfig): LogRecordExporter {
  const timeoutMillis = timeoutOf(cfg.logsExportTimeoutMs, cfg.shutdownTimeoutMs);
  if (cfg.protocol === "grpc") {
    return new LogGrpcExporter({ url: cfg.logsEndpoint, metadata: metadataOf(cfg.logsHeaders), timeoutMillis });
  }
  const options = { url: cfg.logsEndpoint, headers: cfg.logsHeaders, timeoutMillis };
  return cfg.protocol === "http/json" ? new LogHttpExporter(options) : new LogProtoExporter(options);
}

function buildSampler(cfg: ResolvedConfig): Sampler | undefined {
  if (cfg.sampler === "always_on") return undefined;
  if (cfg.sampler === "always_off") return new AlwaysOffSampler();
  const ratio = Math.min(1, Math.max(0, cfg.sampleRatio));
  if (cfg.sampler === "traceidratio") return new TraceIdRatioBasedSampler(ratio);
  if (ratio >= 1) return undefined;
  return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
}
