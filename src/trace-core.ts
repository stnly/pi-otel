/**
 * Durable trace handlers, independent of the host's Durable package.
 *
 * `src/pi-durable.ts` (the coding-agent/pi-durable entry) and `src/worker.ts`
 * (the Pi Roam plugin's worker facet) both build a Durable extension from
 * these handlers with their own Durable's `hook()` and `defineExtension()`.
 * Keeping the hooks here means neither host's Durable types leak into the
 * other's build.
 *
 * Generation hooks open `pi.llm_request` (CLIENT). Tool hooks open
 * `pi.tool.<name>` as a sibling and add a link to the llm span that is open
 * for that task. Every span is a root whose trace id is sha256 of the
 * conversation id, so a process that resumes the same conversation continues
 * the trace. Open spans live in memory.
 *
 * When a host passes `metrics` and/or `logger`, the same hooks also record
 * the metrics and lifecycle logs the coding-agent tracker emits: operation
 * duration, token usage, time to completion, tool calls, prompt/turn counts,
 * cancellations, compactions, session duration, and the `pi.*` event logs.
 * Time to first token is not available because Durable's hooks see the final
 * assistant message, not streamed chunks.
 */

import { createHash, randomBytes } from "node:crypto";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Attributes, Counter, Histogram, Span, SpanContext, Tracer } from "@opentelemetry/api";
import { SeverityNumber, type LogAttributes, type Logger } from "@opentelemetry/api-logs";
import {
  ATTR_ERROR_TYPE,
  ATTR_EXCEPTION_MESSAGE,
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_CACHE_CREATION_INPUT_TOKENS,
  ATTR_GEN_AI_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_CACHE_READ_TOKENS,
  ATTR_GEN_AI_CACHE_WRITE_1H_TOKENS,
  ATTR_GEN_AI_CACHE_WRITE_TOKENS,
  ATTR_GEN_AI_COST_USD,
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_INPUT_TOKENS,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_OUTPUT_TOKENS,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REASONING_OUTPUT_TOKENS,
  ATTR_GEN_AI_REASONING_TOKENS,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_ID,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_TOKEN_TYPE,
  ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
  ATTR_GEN_AI_TOOL_CALL_ID,
  ATTR_GEN_AI_TOOL_CALL_RESULT,
  ATTR_GEN_AI_TOOL_NAME,
  ATTR_PI_CANCELLED,
  ATTR_PI_CWD,
  ATTR_PI_SESSION_ID,
  ATTR_PI_TOOL_IS_ERROR,
  GEN_AI_SYSTEM,
  SPAN_LLM_REQUEST,
  clampAttr,
  spanToolName,
  type ContentCapture,
} from "./attrs.js";

/** Not exported by the semconv package this repo pins. */
const ATTR_GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id";

/** The metric instruments the hooks record into (a subset of pi-otel's full set). */
export interface TraceMetrics {
  readonly opDuration: Histogram;
  readonly timeToCompletion: Histogram;
  readonly tokenUsage: Histogram;
  readonly toolCalls: Counter;
  readonly promptCount: Counter;
  readonly turnCount: Counter;
  readonly turnCancellations: Counter;
  readonly compactionCount: Counter;
  readonly sessionDuration: Histogram;
}

export interface TraceCoreOptions {
  tracer: Tracer;
  /** Default `metadata_only`. `full` ships prompts, completions, and tool payloads. */
  captureContent?: ContentCapture;
  /** `1.43` uses the registry cache and reasoning attribute names. */
  semconv?: "1.36" | "1.37" | "1.43";
  /** Optional metric instruments. Without them no metrics are recorded. */
  metrics?: TraceMetrics | null;
  /** Optional logger for `pi.*` lifecycle events. Without it no logs are emitted. */
  logger?: Logger | null;
  /** Gate for lifecycle logs (`pi.session.*`, `pi.tool.error`, ...); default true. */
  selfLogs?: boolean;
  /** Session id stamped on metrics and logs. */
  sessionId?: string;
  /** Working directory stamped on metrics and logs. */
  cwd?: string;
}

/** What the handlers read from the host's hook api. */
export interface TraceHookApi {
  readonly conversationId: unknown;
  readonly taskId: unknown;
  now?(): number;
}

/** The assistant-message fields the LLM span records. */
export interface TraceAssistantMessage {
  readonly provider: string;
  readonly model: string;
  readonly responseModel?: string;
  readonly responseId?: string;
  readonly stopReason: string;
  readonly errorMessage?: string;
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly usage?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly reasoning?: number;
    readonly cacheWrite1h?: number;
    readonly cost?: { readonly total?: number };
  };
}

export interface TraceToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export interface TraceToolResult {
  readonly isError?: boolean;
  readonly output?: unknown;
}

export interface TraceModelRef {
  readonly id?: string;
  readonly provider?: string;
}

interface OpenLlm {
  span: Span;
}

interface ConversationTrace {
  llm: Map<string, OpenLlm>;
  /** Span context of the last model call, kept after that span ends so a tool can link to it. */
  lastLlm: SpanContext | undefined;
  tools: Map<string, Span>;
}

/** 32 hex chars. The same conversation id always yields the same trace id. */
export function conversationTraceId(conversationId: string): string {
  return createHash("sha256").update(`pi-otel:${conversationId}`).digest("hex").slice(0, 32);
}

function usageKeys(semconv: "1.36" | "1.37" | "1.43") {
  if (semconv === "1.43") {
    return {
      cacheRead: ATTR_GEN_AI_CACHE_READ_INPUT_TOKENS,
      cacheWrite: ATTR_GEN_AI_CACHE_CREATION_INPUT_TOKENS,
      reasoning: ATTR_GEN_AI_REASONING_OUTPUT_TOKENS,
    };
  }
  return {
    cacheRead: ATTR_GEN_AI_CACHE_READ_TOKENS,
    cacheWrite: ATTR_GEN_AI_CACHE_WRITE_TOKENS,
    reasoning: ATTR_GEN_AI_REASONING_TOKENS,
  };
}

function textOf(message: TraceAssistantMessage): string {
  return message.content
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("");
}

/** A root span whose trace id is the conversation's, not a freshly minted one. */
function spanContextFor(conversationId: string): SpanContext {
  return {
    traceId: conversationTraceId(conversationId),
    spanId: randomBytes(8).toString("hex"),
    traceFlags: 1,
    isRemote: true,
  };
}

export interface TraceHandlers {
  readonly generation: {
    beforeRequest(request: { readonly messages: readonly { readonly role?: unknown }[] }, api: TraceHookApi): undefined;
    beforeProviderRequest(request: { readonly model: TraceModelRef }, api: TraceHookApi): undefined;
    afterResponse(message: TraceAssistantMessage, api: TraceHookApi): undefined;
  };
  readonly tool: {
    beforeTool(call: TraceToolCall, api: TraceHookApi): undefined;
    afterTool(call: TraceToolCall, result: TraceToolResult, api: TraceHookApi): undefined;
  };
  readonly compaction: {
    beforeCompact(compaction: { readonly reason?: string; readonly entries?: readonly unknown[] }, api: TraceHookApi): undefined;
  };
  readonly session: {
    start(): void;
    end(reason?: string): void;
  };
  /** Closes spans a model call left open in this process. */
  endConversation(conversationId: string): void;
}

/** Builds the Durable hook handlers over one tracer (and optional metrics/logger). */
export function createTraceHandlers(options: TraceCoreOptions): TraceHandlers {
  const capture = options.captureContent ?? "metadata_only";
  const semconv = options.semconv ?? "1.43";
  const capturePrompt = capture !== "metadata_only";
  const captureTools = capture === "full";
  const keys = usageKeys(semconv);
  const conversations = new Map<string, ConversationTrace>();
  /** Generation start times, keyed by conversation and task. */
  const starts = new Map<string, number>();
  /** Last model seen per conversation, for `pi.model.changed`. */
  const lastModels = new Map<string, string>();
  /** Last user-message count per conversation, for prompt counts. */
  const lastUserCounts = new Map<string, number>();
  const sessionStartedAt = Date.now();

  const bucket = (id: string): ConversationTrace => {
    const found = conversations.get(id);
    if (found) return found;
    const created: ConversationTrace = { llm: new Map(), lastLlm: undefined, tools: new Map() };
    conversations.set(id, created);
    return created;
  };

  const commonAttrs = (conversationId?: string): Attributes => {
    const attrs: Attributes = {};
    if (conversationId !== undefined) attrs[ATTR_GEN_AI_CONVERSATION_ID] = conversationId;
    if (options.sessionId) attrs[ATTR_PI_SESSION_ID] = options.sessionId;
    if (options.cwd) attrs[ATTR_PI_CWD] = options.cwd;
    return attrs;
  };

  const emit = (eventName: string, severity: SeverityNumber, body: string, attrs: LogAttributes = {}): void => {
    if (options.selfLogs === false || !options.logger) return;
    try {
      options.logger.emit({
        severityNumber: severity,
        severityText: SeverityNumber[severity],
        body,
        attributes: { "event.name": eventName, ...attrs },
      });
    } catch {
      /* best-effort */
    }
  };

  function start(conversationId: string, name: string, attributes: Attributes, kind: SpanKind): { span: Span } {
    // A remote parent with this trace id makes the SDK continue it instead of minting one.
    const root = trace.setSpanContext(ROOT_CONTEXT, spanContextFor(conversationId));
    const span = options.tracer.startSpan(
      name,
      {
        kind,
        attributes: {
          [ATTR_GEN_AI_AGENT_NAME]: GEN_AI_SYSTEM,
          [ATTR_GEN_AI_CONVERSATION_ID]: conversationId,
          ...attributes,
        },
      },
      root,
    );
    return { span };
  }

  return {
    generation: {
      beforeRequest(request, api) {
        const conversationId = String(api.conversationId);
        const taskId = String(api.taskId);
        const state = bucket(conversationId);
        state.llm.get(taskId)?.span.end();
        const attributes: Attributes = { [ATTR_GEN_AI_OPERATION_NAME]: "chat" };
        if (capturePrompt && request.messages.length > 0) {
          attributes[ATTR_GEN_AI_INPUT_MESSAGES] = clampAttr(request.messages);
        }
        const opened = start(conversationId, SPAN_LLM_REQUEST, attributes, SpanKind.CLIENT);
        opened.span.setAttribute("pi.durable.task_id", taskId);
        state.llm.set(taskId, opened);

        const key = `${conversationId}:${taskId}`;
        starts.set(key, api.now?.() ?? Date.now());
        const attrs = commonAttrs(conversationId);
        try {
          options.metrics?.turnCount.add(1, attrs);
        } catch {
          /* best-effort */
        }
        // A growing count of user messages in the context means new user input.
        const users = request.messages.filter((message) => message.role === "user").length;
        const previousUsers = lastUserCounts.get(conversationId) ?? 0;
        if (users > previousUsers) {
          const added = users - previousUsers;
          try {
            options.metrics?.promptCount.add(added, attrs);
          } catch {
            /* best-effort */
          }
          emit("pi.input", SeverityNumber.INFO, `user input (${added} message${added === 1 ? "" : "s"})`, {
            "pi.input.count": added,
          });
        }
        lastUserCounts.set(conversationId, users);
        return undefined;
      },
      beforeProviderRequest(request, api) {
        const conversationId = String(api.conversationId);
        const model = request.model;
        if (typeof model?.id !== "string" || typeof model?.provider !== "string") return undefined;
        const current = `${model.provider}/${model.id}`;
        const previous = lastModels.get(conversationId);
        if (previous !== current) {
          const attrs: LogAttributes = { "pi.model.current": current, "pi.model.source": "pi-roam" };
          if (previous !== undefined) attrs["pi.model.previous"] = previous;
          emit("pi.model.changed", SeverityNumber.INFO, `model changed: ${current}`, attrs);
          lastModels.set(conversationId, current);
        }
        return undefined;
      },
      afterResponse(message, api) {
        const conversationId = String(api.conversationId);
        const taskId = String(api.taskId);
        const state = conversations.get(conversationId);
        const opened = state?.llm.get(taskId);
        if (!state || !opened) return undefined;
        state.lastLlm = opened.span.spanContext();
        state.llm.delete(taskId);

        const key = `${conversationId}:${taskId}`;
        const started = starts.get(key);
        starts.delete(key);
        const attrs = commonAttrs(conversationId);
        if (message.model) attrs[ATTR_GEN_AI_REQUEST_MODEL] = message.model;
        if (message.responseModel) attrs[ATTR_GEN_AI_RESPONSE_MODEL] = message.responseModel;
        if (message.provider) attrs[ATTR_GEN_AI_PROVIDER_NAME] = message.provider;
        const m = options.metrics;
        if (m) {
          try {
            const elapsedSec =
              started === undefined ? undefined : Math.max(0, ((api.now?.() ?? Date.now()) - started) / 1000);
            if (elapsedSec !== undefined) {
              m.opDuration.record(elapsedSec, attrs);
              m.timeToCompletion.record(elapsedSec, attrs);
            }
            const usage = message.usage;
            if (usage) {
              const token = (value: number | undefined, tokenType: string, requirePositive = false): void => {
                if (typeof value !== "number" || !Number.isFinite(value)) return;
                if (requirePositive && value <= 0) return;
                m.tokenUsage.record(value, { ...attrs, [ATTR_GEN_AI_TOKEN_TYPE]: tokenType });
              };
              token(usage.input, "input");
              token(usage.output, "output");
              if (semconv !== "1.43") {
                token(usage.cacheRead, "cache_read", true);
                token(usage.cacheWrite, "cache_write", true);
                token(usage.cacheWrite1h, "cache_write_1h", true);
                token(usage.reasoning, "reasoning", true);
              }
            }
            if (message.stopReason === "aborted") m.turnCancellations.add(1, attrs);
          } catch {
            /* best-effort */
          }
        }
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          emit(
            "pi.llm_request.error",
            message.stopReason === "aborted" ? SeverityNumber.WARN : SeverityNumber.ERROR,
            message.errorMessage ?? `llm request ${message.stopReason}`,
            { "gen_ai.response.finish_reasons": message.stopReason },
          );
        }
        finishLlm(opened.span, message, capturePrompt, keys);
        return undefined;
      },
    },
    tool: {
      beforeTool(call, api) {
        const conversationId = String(api.conversationId);
        const state = bucket(conversationId);
        const attributes: Attributes = {
          [ATTR_GEN_AI_OPERATION_NAME]: "execute_tool",
          [ATTR_GEN_AI_TOOL_NAME]: call.name,
          [ATTR_GEN_AI_TOOL_CALL_ID]: call.id,
        };
        if (captureTools) attributes[ATTR_GEN_AI_TOOL_CALL_ARGUMENTS] = clampAttr(call.arguments);
        const opened = start(conversationId, spanToolName(call.name), attributes, SpanKind.INTERNAL);
        if (state.lastLlm?.traceId && state.lastLlm.spanId) opened.span.addLink({ context: state.lastLlm });
        state.tools.set(call.id, opened.span);
        return undefined;
      },
      afterTool(call, result, api) {
        const conversationId = String(api.conversationId);
        const state = conversations.get(conversationId);
        const span = state?.tools.get(call.id);
        if (!state || !span) return undefined;
        state.tools.delete(call.id);
        finishTool(span, result, captureTools);

        const attrs = commonAttrs(conversationId);
        attrs[ATTR_GEN_AI_TOOL_NAME] = call.name;
        if (result.isError === true) attrs[ATTR_ERROR_TYPE] = "tool_error";
        try {
          options.metrics?.toolCalls.add(1, attrs);
        } catch {
          /* best-effort */
        }
        if (result.isError === true) {
          emit("pi.tool.error", SeverityNumber.ERROR, `tool ${call.name} failed`, {
            "gen_ai.tool.name": call.name,
            "gen_ai.tool.call.id": call.id,
          });
        }
        return undefined;
      },
    },
    compaction: {
      beforeCompact(compaction, api) {
        const conversationId = String(api.conversationId);
        const attrs = commonAttrs(conversationId);
        const logAttrs: LogAttributes = {};
        if (compaction.reason !== undefined) {
          attrs["pi.compaction.reason"] = compaction.reason;
          logAttrs["pi.compaction.reason"] = compaction.reason;
        }
        if (compaction.entries !== undefined) logAttrs["pi.compaction.entries"] = compaction.entries.length;
        try {
          options.metrics?.compactionCount.add(1, attrs);
        } catch {
          /* best-effort */
        }
        emit(
          "pi.session.compact",
          SeverityNumber.INFO,
          `session compacted (${compaction.reason ?? "unknown"})`,
          logAttrs,
        );
        return undefined;
      },
    },
    session: {
      start() {
        emit("pi.session.start", SeverityNumber.INFO, `pi session ${options.sessionId ?? "(ephemeral)"} started`, {
          ...(options.cwd ? { [ATTR_PI_CWD]: options.cwd } : {}),
          ...(options.sessionId ? { [ATTR_PI_SESSION_ID]: options.sessionId } : {}),
        });
      },
      end(reason = "worker_end") {
        const elapsedSec = Math.max(0, (Date.now() - sessionStartedAt) / 1000);
        try {
          options.metrics?.sessionDuration.record(elapsedSec, commonAttrs());
        } catch {
          /* best-effort */
        }
        emit("pi.session.end", SeverityNumber.INFO, `pi session ${options.sessionId ?? "(ephemeral)"} ended (${reason})`, {
          "pi.session.reason": reason,
        });
      },
    },
    endConversation(conversationId) {
      const state = conversations.get(conversationId);
      if (!state) return;
      conversations.delete(conversationId);
      for (const opened of state.llm.values()) {
        opened.span.setAttribute(ATTR_PI_CANCELLED, true);
        opened.span.end();
      }
      for (const span of state.tools.values()) {
        span.setAttribute(ATTR_PI_CANCELLED, true);
        span.end();
      }
    },
  };
}

function finishLlm(
  span: Span,
  message: TraceAssistantMessage,
  capturePrompt: boolean,
  keys: { cacheRead: string; cacheWrite: string; reasoning: string },
): void {
  span.setAttribute(ATTR_GEN_AI_PROVIDER_NAME, message.provider);
  span.setAttribute(ATTR_GEN_AI_REQUEST_MODEL, message.model);
  if (message.responseModel) span.setAttribute(ATTR_GEN_AI_RESPONSE_MODEL, message.responseModel);
  if (message.responseId) span.setAttribute(ATTR_GEN_AI_RESPONSE_ID, message.responseId);
  span.setAttribute(ATTR_GEN_AI_RESPONSE_FINISH_REASONS, [message.stopReason]);
  const usage = message.usage;
  if (usage) {
    span.setAttribute(ATTR_GEN_AI_INPUT_TOKENS, usage.input);
    span.setAttribute(ATTR_GEN_AI_OUTPUT_TOKENS, usage.output);
    span.setAttribute(keys.cacheRead, usage.cacheRead);
    span.setAttribute(keys.cacheWrite, usage.cacheWrite);
    if (typeof usage.reasoning === "number") span.setAttribute(keys.reasoning, usage.reasoning);
    if (typeof usage.cacheWrite1h === "number") {
      span.setAttribute(ATTR_GEN_AI_CACHE_WRITE_1H_TOKENS, usage.cacheWrite1h);
    }
    if (typeof usage.cost?.total === "number") span.setAttribute(ATTR_GEN_AI_COST_USD, usage.cost.total);
  }
  if (capturePrompt) {
    const text = textOf(message);
    span.setAttribute(
      ATTR_GEN_AI_OUTPUT_MESSAGES,
      clampAttr([{ role: "assistant", parts: text ? [{ type: "text", content: text }] : [], finish_reason: message.stopReason }]),
    );
  }
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    span.setAttribute(ATTR_ERROR_TYPE, message.stopReason);
    span.setAttribute(ATTR_PI_CANCELLED, message.stopReason === "aborted");
    if (message.errorMessage) span.setAttribute(ATTR_EXCEPTION_MESSAGE, clampAttr(message.errorMessage));
    span.setStatus({ code: SpanStatusCode.ERROR, message: message.stopReason });
  }
  span.end();
}

function finishTool(span: Span, result: TraceToolResult, captureTools: boolean): void {
  const isError = result.isError === true;
  span.setAttribute(ATTR_PI_TOOL_IS_ERROR, isError);
  if (isError) {
    span.setAttribute(ATTR_ERROR_TYPE, "tool_error");
    span.setStatus({ code: SpanStatusCode.ERROR, message: "tool_error" });
  }
  if (captureTools && result.output !== undefined) {
    span.setAttribute(ATTR_GEN_AI_TOOL_CALL_RESULT, clampAttr(result.output));
  }
  span.end();
}
