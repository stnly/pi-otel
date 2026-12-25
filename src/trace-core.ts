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
 * duration, token usage, time to first token, time to completion, tool calls,
 * prompt/turn counts, cancellations, compactions, session duration, and the
 * `pi.*` event logs.
 *
 * Durable's hooks only see the final assistant message, so time to first token
 * comes from wrapping the host's `Models` object (read through `HookApi.models`
 * in `beforeRequest`): the wrapper observes the normalized `AssistantMessageEvent`
 * stream and fires on the first content event (`text_start`, `thinking_start`,
 * `toolcall_start`, or a delta). The `start` event is skipped because providers
 * push it when response headers arrive, which measures TTFB, not first token.
 */

import { createHash, randomBytes } from "node:crypto";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Attributes, Context as OtelContext, Counter, Histogram, Span, SpanContext, Tracer } from "@opentelemetry/api";
import { SeverityNumber, type LogAttributes, type Logger } from "@opentelemetry/api-logs";
import {
  ATTR_ERROR_TYPE,
  ATTR_EXCEPTION_MESSAGE,
  ATTR_GEN_AI_AGENT_INVOCATION_ROOT,
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_CACHE_CREATION_INPUT_TOKENS,
  ATTR_GEN_AI_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_CACHE_READ_TOKENS,
  ATTR_GEN_AI_CACHE_WRITE_1H_TOKENS,
  ATTR_GEN_AI_CACHE_WRITE_INPUT_TOKENS,
  ATTR_GEN_AI_CACHE_WRITE_TOKENS,
  ATTR_GEN_AI_CONVERSATION_COMPACTED,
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
  ATTR_GEN_AI_REQUEST_STREAM,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK,
  ATTR_GEN_AI_RESPONSE_ID,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_TOKEN_MODALITY,
  ATTR_GEN_AI_TOKEN_TYPE,
  ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
  ATTR_GEN_AI_TOOL_CALL_ID,
  ATTR_GEN_AI_TOOL_CALL_RESULT,
  ATTR_GEN_AI_TOOL_NAME,
  ATTR_PI_CANCELLED,
  ATTR_PI_CWD,
  ATTR_PI_MISSING_START,
  ATTR_PI_ORPHANED,
  ATTR_PI_SESSION_ID,
  ATTR_PI_TOOL_IS_ERROR,
  ATTR_PI_TURN_CUT,
  ATTR_PI_TURN_OUTCOME,
  ATTR_PI_TURN_REASON,
  EVENT_PI_ANSWER_COMMITTED,
  GEN_AI_SYSTEM,
  SPAN_LLM_REQUEST,
  SPAN_TURN,
  clampAttr,
  spanToolName,
  structuredAttr,
  type ContentCapture,
} from "./attrs.js";
import { DEFAULT_SEMCONV } from "./config.js";

/** Not exported by the semconv package this repo pins. */
const ATTR_GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id";

/** The metric instruments the hooks record into (a subset of pi-otel's full set). */
export interface TraceMetrics {
  opDuration: Histogram;
  timeToFirstToken: Histogram;
  timePerOutputChunk?: Histogram;
  timeToCompletion: Histogram;
  tokenUsage?: Histogram;
  inputTokenUsage?: Histogram;
  outputTokenUsage?: Histogram;
  usageInputTokens?: Counter;
  usageOutputTokens?: Counter;
  usageCacheReadInputTokens?: Counter;
  usageCacheWriteInputTokens?: Counter;
  usageReasoningOutputTokens?: Counter;
  toolCalls: Counter;
  toolDuration?: Histogram;
  agentDuration?: Histogram;
  agentInferenceCalls?: Histogram;
  agentToolCalls?: Histogram;
  promptCount: Counter;
  turnCount: Counter;
  turnCancellations: Counter;
  compactionCount: Counter;
  sessionDuration: Histogram;
}

export interface TraceCoreOptions {
  tracer: Tracer;
  /** Default `metadata_only`. `full` ships prompts, completions, and tool payloads. */
  captureContent?: ContentCapture;
  /** `1.43` uses the registry cache and reasoning attribute names. */
  semconv?: "1.36" | "1.37" | "1.43" | "genai-0.1.0";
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
  /**
   * Emit a `pi.turn` span per run, closed by `generation.onRunEnd`. Only set
   * this when the host binds the `afterRun` and `onRunEnd` hooks; a host that
   * never calls `onRunEnd` would leave every turn span open.
   */
  turns?: boolean;
}

/** What the handlers read from the host's hook api. */
export interface TraceHookApi {
  readonly conversationId: unknown;
  /** Absent from `RunEndApi` (the `onRunEnd` hook). */
  readonly taskId?: unknown;
  now?(): number;
  /** The host's `Models` object; generation calls `streamSimple` on it. */
  readonly models?: TraceModels;
}

/** The slice of pi-ai's `Models` the TTFT wrapper needs. */
export interface TraceModels {
  streamSimple?(model: TraceModelRef, context: unknown, options?: unknown): unknown;
  stream?(model: TraceModelRef, context: unknown, options?: unknown): unknown;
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
  readonly api?: string;
}

/** The `afterRun` summary: a final answer or a terminating tool round. */
export interface TraceRunSummary {
  readonly reason: string;
}

/** The `onRunEnd` record: every run's end, answered or unanswered. */
export interface TraceRunEnd {
  readonly kind: "answered" | "unanswered";
  readonly reason: string;
  readonly detail?: string;
  readonly taskId?: unknown;
  readonly cut?: string;
}

interface OpenLlm {
  span: Span;
}

interface PendingRequest {
  readonly conversationId: string;
  readonly taskId: string;
  readonly key: string;
  /** Monotonic start time (performance.now) of the request attempt. */
  readonly startedAt: number;
  readonly span?: Span;
  provider?: string;
  model?: string;
}

interface StreamRecord {
  readonly provider?: string;
  readonly model?: string;
  seen: boolean;
  confirmed: boolean;
  lastChunkAt?: number;
  request?: PendingRequest;
}

interface ConversationTrace {
  llm: Map<string, OpenLlm>;
  /** Open `pi.turn` span for the run under way, when turn spans are enabled. */
  turn: Span | undefined;
  /** Span context of the last model call, kept after that span ends so a tool can link to it. */
  lastLlm: SpanContext | undefined;
  tools: Map<string, Span>;
  toolStarts: Map<string, number>;
  /** True after a compaction in this conversation, for gen_ai.conversation.compacted. */
  compacted: boolean;
  /** Start time of the first request, for gen_ai.invoke_agent.duration. */
  startedAt: number | undefined;
  llmCalls: number;
  toolCalls: number;
}

/** 32 hex chars. The same conversation id always yields the same trace id. */
export function conversationTraceId(conversationId: string): string {
  return createHash("sha256").update(`pi-otel:${conversationId}`).digest("hex").slice(0, 32);
}

function usageKeys(semconv: "1.36" | "1.37" | "1.43" | "genai-0.1.0") {
  if (semconv === "genai-0.1.0") {
    return {
      cacheRead: ATTR_GEN_AI_CACHE_READ_INPUT_TOKENS,
      cacheWrite: ATTR_GEN_AI_CACHE_WRITE_INPUT_TOKENS,
      reasoning: ATTR_GEN_AI_REASONING_OUTPUT_TOKENS,
    };
  }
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

function structuredInputMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((raw) => {
    const message = raw as {
      role?: unknown;
      content?: unknown;
      toolCallId?: unknown;
      toolName?: unknown;
    };
    const role = typeof message.role === "string" ? message.role : "user";
    const parts: unknown[] = [];
    if (typeof message.content === "string") {
      parts.push({ type: "text", content: message.content });
    } else if (Array.isArray(message.content)) {
      for (const block of message.content as Array<Record<string, unknown>>) {
        if (block?.type === "text" && typeof block.text === "string") {
          parts.push({ type: "text", content: block.text });
        } else if (block?.type === "toolCall") {
          parts.push({
            type: "tool_call",
            id: block.id,
            name: block.name,
            arguments: structuredAttr(block.arguments ?? {}),
          });
        }
      }
    }
    if (role === "tool") {
      const response = parts.map((part) => {
        const p = part as { content?: unknown };
        return typeof p.content === "string" ? p.content : JSON.stringify(part);
      }).join("");
      return {
        role: "tool",
        parts: [{ type: "tool_call_response", id: message.toolCallId, name: message.toolName, response }],
      };
    }
    return { role, parts };
  });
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
    beforeRequest(request: { readonly messages: readonly { readonly role?: unknown; readonly content?: unknown }[] }, api: TraceHookApi): undefined;
    beforeProviderRequest(request: { readonly model: TraceModelRef }, api: TraceHookApi): undefined;
    afterResponse(message: TraceAssistantMessage, api: TraceHookApi): undefined;
    afterRun(run: TraceRunSummary, api: TraceHookApi): undefined;
    onRunEnd(end: TraceRunEnd, api: TraceHookApi): undefined;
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
  const turnSpans = options.turns === true;
  const capture = options.captureContent ?? "metadata_only";
  const semconv = options.semconv ?? DEFAULT_SEMCONV;
  const capturePrompt = capture !== "metadata_only";
  const captureTools = capture === "full";
  const keys = usageKeys(semconv);
  const conversations = new Map<string, ConversationTrace>();
  /** Generation start times, keyed by conversation and task. */
  const starts = new Map<string, number>();
  /** Monotonic start times, keyed like `starts`, for time to first token. */
  const perfStarts = new Map<string, number>();
  /** Requests that opened an LLM span and have not yet bound to a model stream. */
  const pendingRequests: PendingRequest[] = [];
  /** Model streams currently open, for binding to a request and first-token detection. */
  const openStreams: StreamRecord[] = [];
  const wrappedModels = new WeakSet<object>();
  /** Last model seen per conversation, for `pi.model.changed`. */
  const lastModels = new Map<string, string>();
  /** Last user-message count per conversation, for prompt counts. */
  const lastUserCounts = new Map<string, number>();
  const sessionStartedAt = Date.now();

  const bucket = (id: string): ConversationTrace => {
    const found = conversations.get(id);
    if (found) return found;
    const created: ConversationTrace = {
      llm: new Map(),
      turn: undefined,
      lastLlm: undefined,
      tools: new Map(),
      toolStarts: new Map(),
      compacted: false,
      startedAt: undefined,
      llmCalls: 0,
      toolCalls: 0,
    };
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

  /** genai-0.1 agent invocation metrics for one conversation. */
  const recordAgentInvocation = (conversationId: string, state: ConversationTrace): void => {
    if (semconv !== "genai-0.1.0") return;
    const m = options.metrics;
    if (!m || state.startedAt === undefined) return;
    const base = commonAttrs(conversationId);
    base[ATTR_GEN_AI_AGENT_NAME] = GEN_AI_SYSTEM;
    base[ATTR_GEN_AI_AGENT_INVOCATION_ROOT] = true;
    const durationAttrs: Attributes = { ...base, [ATTR_GEN_AI_OPERATION_NAME]: "invoke_agent" };
    const callsAttrs: Attributes = { ...base, [ATTR_GEN_AI_OPERATION_NAME]: "invoke_agent" };
    try {
      m.agentDuration?.record(Math.max(0, (Date.now() - state.startedAt) / 1000), durationAttrs);
      m.agentInferenceCalls?.record(state.llmCalls, callsAttrs);
      m.agentToolCalls?.record(state.toolCalls, callsAttrs);
    } catch {
      /* best-effort */
    }
  };

  const noteFirstToken = (record: StreamRecord): void => {
    const request = record.request;
    if (request?.span === undefined) return;
    const elapsedSec = Math.max(0, (performance.now() - request.startedAt) / 1000);
    const attrs = commonAttrs(request.conversationId);
    if (semconv === "genai-0.1.0") {
      attrs[ATTR_GEN_AI_OPERATION_NAME] = "chat";
      attrs[ATTR_GEN_AI_AGENT_NAME] = GEN_AI_SYSTEM;
    }
    if (record.provider !== undefined) attrs[ATTR_GEN_AI_PROVIDER_NAME] = record.provider;
    if (record.model !== undefined) attrs[ATTR_GEN_AI_REQUEST_MODEL] = record.model;
    try {
      options.metrics?.timeToFirstToken.record(elapsedSec, attrs);
    } catch {
      /* best-effort */
    }
    if (semconv === "1.43" || semconv === "genai-0.1.0") {
      request.span.setAttribute(ATTR_GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK, elapsedSec);
    }
  };

  const findLastStream = (match: (stream: StreamRecord) => boolean): StreamRecord | undefined => {
    for (let index = openStreams.length - 1; index >= 0; index -= 1) {
      const stream = openStreams[index];
      if (stream !== undefined && match(stream)) return stream;
    }
    return undefined;
  };

  const removeOpenStream = (record: StreamRecord): void => {
    const index = openStreams.indexOf(record);
    if (index >= 0) openStreams.splice(index, 1);
  };

  const observeStreamEvent = (record: StreamRecord, event: unknown): void => {
    const type = (event as { type?: unknown } | null)?.type;
    if (type === "done" || type === "error") {
      removeOpenStream(record);
      return;
    }
    if (typeof type !== "string" || type === "start") return;
    const now = performance.now();
    if (!record.seen) {
      record.seen = true;
      record.lastChunkAt = now;
      noteFirstToken(record);
      return;
    }
    if (semconv === "genai-0.1.0" && record.lastChunkAt !== undefined) {
      const deltaSec = Math.max(0, (now - record.lastChunkAt) / 1000);
      record.lastChunkAt = now;
      const attrs = commonAttrs(record.request?.conversationId);
      attrs[ATTR_GEN_AI_OPERATION_NAME] = "chat";
      attrs[ATTR_GEN_AI_AGENT_NAME] = GEN_AI_SYSTEM;
      if (record.provider !== undefined) attrs[ATTR_GEN_AI_PROVIDER_NAME] = record.provider;
      if (record.model !== undefined) attrs[ATTR_GEN_AI_REQUEST_MODEL] = record.model;
      try {
        options.metrics?.timePerOutputChunk?.record(deltaSec, attrs);
      } catch {
        /* best-effort */
      }
    }
  };

  const observeStream = (stream: unknown, model: TraceModelRef, pending: PendingRequest | undefined): void => {
    if (typeof stream !== "object" || stream === null) return;
    const record: StreamRecord = {
      provider: typeof model.provider === "string" ? model.provider : undefined,
      model: typeof model.id === "string" ? model.id : undefined,
      seen: false,
      confirmed: false,
    };
    if (pending !== undefined) {
      pending.provider = record.provider;
      pending.model = record.model;
      record.request = pending;
    }
    openStreams.push(record);
    if (openStreams.length > 128) openStreams.splice(0, openStreams.length - 128);
    const target = stream as { push?: (event: unknown) => unknown };
    if (typeof target.push !== "function") return;
    const originalPush = target.push.bind(stream);
    try {
      target.push = (event: unknown) => {
        observeStreamEvent(record, event);
        return originalPush(event);
      };
    } catch {
      /* frozen stream: no time to first token */
    }
  };

  const wrapModels = (models: TraceModels | undefined): void => {
    if (models === undefined || typeof models !== "object" || models === null) return;
    if (wrappedModels.has(models)) return;
    wrappedModels.add(models);
    for (const method of ["streamSimple", "stream"] as const) {
      const original = models[method];
      if (typeof original !== "function") continue;
      try {
        models[method] = function (this: unknown, model: TraceModelRef, context: unknown, streamOptions: unknown) {
          // Bind the oldest request waiting for a stream. Hosts with
          // beforeProviderRequest confirm the binding with the model below;
          // older Durable has no such hook.
          const pending = pendingRequests.shift();
          const stream = original.call(this, model, context, streamOptions);
          observeStream(stream, model, pending);
          return stream;
        } as TraceModels[typeof method];
      } catch {
        /* frozen models object: no time to first token */
      }
    }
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

  function start(
    conversationId: string,
    name: string,
    attributes: Attributes,
    kind: SpanKind,
    parent?: Span,
  ): { span: Span } {
    // A remote parent with this trace id makes the SDK continue it instead of minting one.
    const parentContext = parent
      ? trace.setSpan(ROOT_CONTEXT, parent)
      : trace.setSpanContext(ROOT_CONTEXT, spanContextFor(conversationId));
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
      parentContext,
    );
    return { span };
  }

  /** The conversation's open `pi.turn` span, created on first use. Undefined when turn spans are off. */
  function ensureTurn(conversationId: string, state: ConversationTrace): Span | undefined {
    if (!turnSpans) return undefined;
    if (state.turn === undefined) {
      state.turn = start(conversationId, SPAN_TURN, commonAttrs(conversationId), SpanKind.INTERNAL).span;
    }
    return state.turn;
  }

  /** Ends any open model and tool spans in the conversation, tagged with `attr`. */
  function endOpenSpans(state: ConversationTrace, attr: string): void {
    for (const opened of state.llm.values()) {
      opened.span.setAttribute(attr, true);
      opened.span.end();
    }
    state.llm.clear();
    for (const span of state.tools.values()) {
      span.setAttribute(attr, true);
      span.end();
    }
    state.tools.clear();
    state.toolStarts.clear();
  }

  /** Closes a conversation: ends its open spans (cancelled) and records its agent metrics. */
  function closeConversation(conversationId: string): void {
    const state = conversations.get(conversationId);
    if (!state) return;
    recordAgentInvocation(conversationId, state);
    conversations.delete(conversationId);
    endOpenSpans(state, ATTR_PI_CANCELLED);
    if (state.turn !== undefined) {
      state.turn.setAttribute(ATTR_PI_CANCELLED, true);
      state.turn.end();
      state.turn = undefined;
    }
    for (let index = pendingRequests.length - 1; index >= 0; index -= 1) {
      if (pendingRequests[index]?.conversationId === conversationId) pendingRequests.splice(index, 1);
    }
    for (let index = openStreams.length - 1; index >= 0; index -= 1) {
      if (openStreams[index]?.request?.conversationId === conversationId) openStreams.splice(index, 1);
    }
  }

  return {
    generation: {
      beforeRequest(request, api) {
        const conversationId = String(api.conversationId);
        const taskId = String(api.taskId);
        const state = bucket(conversationId);
        // A model call that never got a response (same task retried, or a
        // handover that skipped afterResponse) is closed as orphaned.
        for (const opened of state.llm.values()) {
          opened.span.setAttribute(ATTR_PI_ORPHANED, true);
          opened.span.end();
        }
        state.llm.clear();
        for (let index = pendingRequests.length - 1; index >= 0; index -= 1) {
          if (pendingRequests[index]?.conversationId === conversationId) pendingRequests.splice(index, 1);
        }
        const turn = ensureTurn(conversationId, state);
        const attributes: Attributes = { [ATTR_GEN_AI_OPERATION_NAME]: "chat" };
        if (capturePrompt && request.messages.length > 0) {
          attributes[ATTR_GEN_AI_INPUT_MESSAGES] =
            semconv === "genai-0.1.0"
              ? structuredAttr(structuredInputMessages(request.messages))
              : clampAttr(request.messages);
        }
        if (semconv === "1.43" || semconv === "genai-0.1.0") attributes[ATTR_GEN_AI_REQUEST_STREAM] = true;
        if (semconv === "genai-0.1.0") {
          if (state.compacted) attributes[ATTR_GEN_AI_CONVERSATION_COMPACTED] = true;
          state.startedAt ??= api.now?.() ?? Date.now();
          state.llmCalls += 1;
        }
        const opened = start(
          conversationId,
          semconv === "genai-0.1.0" ? "chat" : SPAN_LLM_REQUEST,
          attributes,
          SpanKind.CLIENT,
          turn,
        );
        opened.span.setAttribute("pi.durable.task_id", taskId);
        state.llm.set(taskId, opened);

        const key = `${conversationId}:${taskId}`;
        starts.set(key, api.now?.() ?? Date.now());
        const startedAt = performance.now();
        perfStarts.set(key, startedAt);
        for (let index = pendingRequests.length - 1; index >= 0; index -= 1) {
          if (pendingRequests[index]?.key === key) pendingRequests.splice(index, 1);
        }
        pendingRequests.push({ conversationId, taskId, key, startedAt, span: opened.span });
        if (pendingRequests.length > 128) pendingRequests.splice(0, pendingRequests.length - 128);
        wrapModels(api.models);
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
        const taskId = String(api.taskId);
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
        // Confirm which open stream belongs to this request, so time to first
        // token lands on the right conversation's LLM span even when several
        // conversations stream at once.
        const key = `${conversationId}:${taskId}`;
        const record =
          findLastStream(
            (stream) =>
              !stream.confirmed &&
              stream.request?.conversationId === conversationId &&
              stream.request.taskId === taskId,
          ) ??
          findLastStream(
            (stream) => !stream.request && stream.provider === model.provider && stream.model === model.id,
          );
        if (record !== undefined) {
          record.request = {
            conversationId,
            taskId,
            key,
            startedAt: perfStarts.get(key) ?? performance.now(),
            span: conversations.get(conversationId)?.llm.get(taskId)?.span,
            provider: model.provider,
            model: model.id,
          };
          record.confirmed = true;
        }
        return undefined;
      },
      afterResponse(message, api) {
        const conversationId = String(api.conversationId);
        const taskId = String(api.taskId);
        const state = bucket(conversationId);
        let opened = state.llm.get(taskId);
        if (opened) {
          state.llm.delete(taskId);
        } else {
          // The start hook was not observed (facet loaded mid-run, or a
          // successor generation that failed before beforeRequest). Synthesize
          // the span so the response and its usage are not dropped.
          const attributes: Attributes = {
            [ATTR_GEN_AI_OPERATION_NAME]: "chat",
            [ATTR_PI_MISSING_START]: true,
          };
          if (semconv === "1.43" || semconv === "genai-0.1.0") attributes[ATTR_GEN_AI_REQUEST_STREAM] = true;
          opened = start(
            conversationId,
            semconv === "genai-0.1.0" ? "chat" : SPAN_LLM_REQUEST,
            attributes,
            SpanKind.CLIENT,
            ensureTurn(conversationId, state),
          );
        }
        state.lastLlm = opened.span.spanContext();

        const key = `${conversationId}:${taskId}`;
        const started = starts.get(key);
        starts.delete(key);
        perfStarts.delete(key);
        for (let index = pendingRequests.length - 1; index >= 0; index -= 1) {
          if (pendingRequests[index]?.key === key) pendingRequests.splice(index, 1);
        }
        const attrs = commonAttrs(conversationId);
        if (message.model) attrs[ATTR_GEN_AI_REQUEST_MODEL] = message.model;
        if (message.responseModel) attrs[ATTR_GEN_AI_RESPONSE_MODEL] = message.responseModel;
        if (message.provider) attrs[ATTR_GEN_AI_PROVIDER_NAME] = message.provider;
        if (semconv === "genai-0.1.0") {
          attrs[ATTR_GEN_AI_OPERATION_NAME] = "chat";
          attrs[ATTR_GEN_AI_AGENT_NAME] = GEN_AI_SYSTEM;
          if (message.stopReason === "error" || message.stopReason === "aborted") {
            attrs[ATTR_ERROR_TYPE] = message.stopReason;
          }
        }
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
            if (semconv === "genai-0.1.0") {
              m.inputTokenUsage?.record(usage?.input ?? 0, attrs);
              m.outputTokenUsage?.record(usage?.output ?? 0, attrs);
            }
            if (usage) {
              if (semconv === "genai-0.1.0") {
                const known = (value: number | undefined): value is number =>
                  typeof value === "number" && Number.isFinite(value);
                const positive = (value: number | undefined): value is number => known(value) && value > 0;
                const modalityAttrs: Attributes = { ...attrs, [ATTR_GEN_AI_TOKEN_MODALITY]: "unknown" };
                if (positive(usage.input)) m.usageInputTokens?.add(usage.input, modalityAttrs);
                if (positive(usage.output)) m.usageOutputTokens?.add(usage.output, modalityAttrs);
                if (positive(usage.cacheRead)) m.usageCacheReadInputTokens?.add(usage.cacheRead, modalityAttrs);
                if (positive(usage.cacheWrite)) m.usageCacheWriteInputTokens?.add(usage.cacheWrite, modalityAttrs);
                if (positive(usage.reasoning)) m.usageReasoningOutputTokens?.add(usage.reasoning, attrs);
              } else {
                const token = (value: number | undefined, tokenType: string, requirePositive = false) => {
                  if (typeof value !== "number" || !Number.isFinite(value)) return;
                  if (requirePositive && value <= 0) return;
                  m.tokenUsage?.record(value, { ...attrs, [ATTR_GEN_AI_TOKEN_TYPE]: tokenType });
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
        finishLlm(opened.span, message, capturePrompt, keys, semconv === "genai-0.1.0");
        return undefined;
      },
      afterRun(run, api) {
        const conversationId = String(api.conversationId);
        const turn = conversations.get(conversationId)?.turn;
        if (turn === undefined) return undefined;
        turn.addEvent(EVENT_PI_ANSWER_COMMITTED, { [ATTR_PI_TURN_REASON]: run.reason });
        return undefined;
      },
      onRunEnd(end, api) {
        const conversationId = String(api.conversationId);
        const state = conversations.get(conversationId);
        if (!state) return undefined;
        const turn = state.turn;
        if (turn !== undefined) {
          turn.setAttribute(ATTR_PI_TURN_OUTCOME, end.kind);
          turn.setAttribute(ATTR_PI_TURN_REASON, end.reason);
          if (end.cut !== undefined) turn.setAttribute(ATTR_PI_TURN_CUT, end.cut);
          if (end.kind === "unanswered") {
            turn.setStatus({ code: SpanStatusCode.ERROR, message: end.reason });
          }
          if (end.reason === "aborted" || end.cut === "aborted") turn.setAttribute(ATTR_PI_CANCELLED, true);
        }
        // Any model or tool span still open when the run ended was abandoned.
        endOpenSpans(state, ATTR_PI_ORPHANED);
        for (let index = pendingRequests.length - 1; index >= 0; index -= 1) {
          if (pendingRequests[index]?.conversationId === conversationId) pendingRequests.splice(index, 1);
        }
        for (let index = openStreams.length - 1; index >= 0; index -= 1) {
          if (openStreams[index]?.request?.conversationId === conversationId) openStreams.splice(index, 1);
        }
        if (turn !== undefined) {
          turn.end();
          state.turn = undefined;
        }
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
        if (captureTools) {
          attributes[ATTR_GEN_AI_TOOL_CALL_ARGUMENTS] =
            semconv === "genai-0.1.0" ? structuredAttr(call.arguments) : clampAttr(call.arguments);
        }
        const toolName = semconv === "genai-0.1.0" ? `execute_tool ${call.name}` : spanToolName(call.name);
        const opened = start(conversationId, toolName, attributes, SpanKind.INTERNAL, ensureTurn(conversationId, state));
        if (state.lastLlm?.traceId && state.lastLlm.spanId) opened.span.addLink({ context: state.lastLlm });
        state.tools.set(call.id, opened.span);
        state.toolStarts.set(call.id, performance.now());
        return undefined;
      },
      afterTool(call, result, api) {
        const conversationId = String(api.conversationId);
        const state = bucket(conversationId);
        let span = state.tools.get(call.id);
        if (span !== undefined) {
          state.tools.delete(call.id);
        } else {
          // The start hook was not observed. Synthesize the span so the tool
          // result and its error flag still land on the conversation's trace.
          const attributes: Attributes = {
            [ATTR_GEN_AI_OPERATION_NAME]: "execute_tool",
            [ATTR_GEN_AI_TOOL_NAME]: call.name,
            [ATTR_GEN_AI_TOOL_CALL_ID]: call.id,
            [ATTR_PI_MISSING_START]: true,
          };
          const toolName = semconv === "genai-0.1.0" ? `execute_tool ${call.name}` : spanToolName(call.name);
          span = start(conversationId, toolName, attributes, SpanKind.INTERNAL, ensureTurn(conversationId, state)).span;
        }
        const toolStartedAt = state.toolStarts.get(call.id);
        state.toolStarts.delete(call.id);
        state.toolCalls += 1;
        finishTool(span, result, captureTools, semconv === "genai-0.1.0");

        const attrs = commonAttrs(conversationId);
        attrs[ATTR_GEN_AI_TOOL_NAME] = call.name;
        if (result.isError === true) attrs[ATTR_ERROR_TYPE] = "tool_error";
        try {
          const m = options.metrics;
          m?.toolCalls.add(1, attrs);
          if (semconv === "genai-0.1.0" && toolStartedAt !== undefined) {
            m?.toolDuration?.record(Math.max(0, (performance.now() - toolStartedAt) / 1000), {
              ...attrs,
              [ATTR_GEN_AI_AGENT_NAME]: GEN_AI_SYSTEM,
            });
          }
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
        bucket(conversationId).compacted = true;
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
        // Close every conversation first: open model, tool and turn spans are
        // marked cancelled and ended, so they reach the exporter before shutdown.
        for (const conversationId of [...conversations.keys()]) {
          closeConversation(conversationId);
        }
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
      closeConversation(conversationId);
    },
  };
}

function finishLlm(
  span: Span,
  message: TraceAssistantMessage,
  capturePrompt: boolean,
  keys: { cacheRead: string; cacheWrite: string; reasoning: string },
  structured: boolean,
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
    if (structured) {
      span.setAttribute(
        ATTR_GEN_AI_OUTPUT_MESSAGES,
        structuredAttr([{ role: "assistant", parts: text ? [{ type: "text", content: text }] : [] }]),
      );
    } else {
      span.setAttribute(
        ATTR_GEN_AI_OUTPUT_MESSAGES,
        clampAttr([{ role: "assistant", parts: text ? [{ type: "text", content: text }] : [], finish_reason: message.stopReason }]),
      );
    }
  }
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    span.setAttribute(ATTR_ERROR_TYPE, message.stopReason);
    span.setAttribute(ATTR_PI_CANCELLED, message.stopReason === "aborted");
    if (message.errorMessage) span.setAttribute(ATTR_EXCEPTION_MESSAGE, clampAttr(message.errorMessage));
    span.setStatus({ code: SpanStatusCode.ERROR, message: message.stopReason });
  }
  span.end();
}

function finishTool(span: Span, result: TraceToolResult, captureTools: boolean, structured: boolean): void {
  const isError = result.isError === true;
  span.setAttribute(ATTR_PI_TOOL_IS_ERROR, isError);
  if (isError) {
    span.setAttribute(ATTR_ERROR_TYPE, "tool_error");
    span.setStatus({ code: SpanStatusCode.ERROR, message: "tool_error" });
  }
  if (captureTools && result.output !== undefined) {
    span.setAttribute(ATTR_GEN_AI_TOOL_CALL_RESULT, structured ? structuredAttr(result.output) : clampAttr(result.output));
  }
  span.end();
}
