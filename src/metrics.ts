/**
 * Metric instrument handles, created from a MeterProvider.
 *
 * The instrument names follow the selected GenAI dialect:
 *   - 1.36 / 1.37: gen_ai.client.operation.duration, gen_ai.client.token.usage
 *   - 1.43: adds gen_ai.client.operation.time_to_first_chunk
 *   - genai-0.1: gen_ai.client.inference.duration,
 *     gen_ai.client.inference.operation.{input,output}_tokens,
 *     gen_ai.client.inference.time_to_first_chunk, the
 *     gen_ai.client.inference.usage.* counters, gen_ai.execute_tool.duration,
 *     and gen_ai.invoke_agent.{duration,inference_calls,tool_calls}
 *
 * Instruments measure things no convention covers under the pi.* namespace.
 * Histograms are used for distributions (token counts, durations); counters
 * for monotonic totals. Token usage is a histogram per spec, so backends can
 * show p50/p95 token distributions.
 *
 * Instruments are bound to the provider passed in. There is no process-wide
 * cache: each TelemetryRuntime owns its own Metrics instance so a reload
 * cannot keep writing to a shut-down provider.
 */

import { type Counter, type Histogram, type MeterProvider } from "@opentelemetry/api";
import { extensionVersion } from "./version.js";
import { DEFAULT_SEMCONV, type SemconvDialect } from "./config.js";
import {
  METRIC_OP_DURATION,
  METRIC_TOKEN_USAGE,
  METRIC_GEN_AI_TIME_TO_FIRST_CHUNK,
  METRIC_GEN_AI_INFERENCE_DURATION,
  METRIC_GEN_AI_INFERENCE_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_OUTPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_TIME_PER_OUTPUT_CHUNK,
  METRIC_GEN_AI_INFERENCE_TIME_TO_FIRST_CHUNK,
  METRIC_GEN_AI_INFERENCE_USAGE_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_OUTPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_CACHE_READ_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_CACHE_WRITE_INPUT_TOKENS,
  METRIC_GEN_AI_INFERENCE_USAGE_REASONING_OUTPUT_TOKENS,
  METRIC_GEN_AI_EXECUTE_TOOL_DURATION,
  METRIC_GEN_AI_INVOKE_AGENT_DURATION,
  METRIC_GEN_AI_INVOKE_AGENT_INFERENCE_CALLS,
  METRIC_GEN_AI_INVOKE_AGENT_TOOL_CALLS,
  METRIC_TOOL_CALLS,
  METRIC_LLM_TTFT,
  METRIC_LLM_TIME_TO_COMPLETION,
  METRIC_SESSION_DURATION,
  METRIC_PROMPT_COUNT,
  METRIC_TURN_COUNT,
  METRIC_PROVIDER_RETRIES,
  METRIC_TURN_CANCELLATIONS,
  METRIC_COMPACTION_COUNT,
} from "./attrs.js";

const METER_NAME = "pi-otel";
const METER_VERSION = extensionVersion();

export interface Metrics {
  /** gen_ai.client.operation.duration or gen_ai.client.inference.duration (s). */
  opDuration: Histogram;
  /** Time to first chunk (s), named by dialect. */
  timeToFirstToken: Histogram;
  /** genai-0.1.0: gen_ai.client.inference.time_per_output_chunk (s). */
  timePerOutputChunk?: Histogram;
  /** pi.llm.time_to_completion (s) - request start to final assistant token. */
  timeToCompletion: Histogram;
  /** gen_ai.client.token.usage ({token}) in dialects before genai-0.1. */
  tokenUsage?: Histogram;
  /** genai-0.1: gen_ai.client.inference.operation.input_tokens ({token}). */
  inputTokenUsage?: Histogram;
  /** genai-0.1: gen_ai.client.inference.operation.output_tokens ({token}). */
  outputTokenUsage?: Histogram;
  /** genai-0.1: gen_ai.client.inference.usage.* counters ({token}). */
  usageInputTokens?: Counter;
  usageOutputTokens?: Counter;
  usageCacheReadInputTokens?: Counter;
  usageCacheWriteInputTokens?: Counter;
  usageReasoningOutputTokens?: Counter;
  /** pi.tool.calls ({call}) - tool invocations. */
  toolCalls: Counter;
  /** genai-0.1: gen_ai.execute_tool.duration (s). */
  toolDuration?: Histogram;
  /** genai-0.1: gen_ai.invoke_agent.duration (s). */
  agentDuration?: Histogram;
  /** genai-0.1: gen_ai.invoke_agent.inference_calls ({inference_call}). */
  agentInferenceCalls?: Histogram;
  /** genai-0.1: gen_ai.invoke_agent.tool_calls ({tool_call}). */
  agentToolCalls?: Histogram;
  /** pi.session.duration (s). */
  sessionDuration: Histogram;
  /** pi.prompt.count - user prompts (agent interactions). */
  promptCount: Counter;
  /** pi.turn.count - LLM turns. */
  turnCount: Counter;
  /** pi.provider.retries - provider HTTP retries within a request. */
  providerRetries: Counter;
  /** pi.turn.cancellations - turns aborted via signal. */
  turnCancellations: Counter;
  /** pi.compaction.count - context compaction events. */
  compactionCount: Counter;
}

function timeToFirstChunkName(semconv: SemconvDialect): string {
  if (semconv === "genai-0.1.0") return METRIC_GEN_AI_INFERENCE_TIME_TO_FIRST_CHUNK;
  if (semconv === "1.43") return METRIC_GEN_AI_TIME_TO_FIRST_CHUNK;
  return METRIC_LLM_TTFT;
}

/** Create metric handles bound to this MeterProvider. Returns null if no provider. */
export function createMetrics(
  provider: MeterProvider | null | undefined,
  semconv: SemconvDialect = DEFAULT_SEMCONV,
): Metrics | null {
  if (!provider) return null;
  const meter = provider.getMeter(METER_NAME, METER_VERSION);
  const genai01 = semconv === "genai-0.1.0";
  const metrics: Metrics = {
    opDuration: meter.createHistogram(genai01 ? METRIC_GEN_AI_INFERENCE_DURATION : METRIC_OP_DURATION, {
      description: "Duration of GenAI client operations",
      unit: "s",
    }),
    timeToFirstToken: meter.createHistogram(timeToFirstChunkName(semconv), {
      description: "Time from LLM request start to first streamed token",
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
    sessionDuration: meter.createHistogram(METRIC_SESSION_DURATION, {
      description: "Duration of a pi session",
      unit: "s",
    }),
    promptCount: meter.createCounter(METRIC_PROMPT_COUNT, {
      description: "User prompts (agent interactions)",
      unit: "{prompt}",
    }),
    turnCount: meter.createCounter(METRIC_TURN_COUNT, {
      description: "LLM turns",
      unit: "{turn}",
    }),
    providerRetries: meter.createCounter(METRIC_PROVIDER_RETRIES, {
      description: "Provider HTTP attempts after the first within a single LLM request",
      unit: "{retry}",
    }),
    turnCancellations: meter.createCounter(METRIC_TURN_CANCELLATIONS, {
      description: "Agent turns cancelled via abort signal",
      unit: "{turn}",
    }),
    compactionCount: meter.createCounter(METRIC_COMPACTION_COUNT, {
      description: "Context compaction events",
      unit: "{event}",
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
