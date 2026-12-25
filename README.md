# pi-otel

OpenTelemetry traces, metrics, and logs for the [pi coding agent](https://github.com/earendil-works/pi).

The extension is a pure OTLP exporter. It speaks the OpenTelemetry wire protocol and emits strict semantic conventions (`gen_ai.*`, `service.*`, `process.*`, `host.*`). Point it at a hosted platform, a collector, or a local dev backend.

## What it emits

All three signals are on by default: traces, metrics, and logs.

**Span tree:**

```
pi.session                       root span, one per session
└─ pi.interaction                one per user prompt
   └─ pi.turn                    one per LLM call plus its tool calls
      ├─ pi.llm_request          CLIENT span, gen_ai.* attributes
      └─ pi.tool.<name>          one per tool call, sibling of the LLM span
```

The LLM span is a `CLIENT` span carrying the GenAI semantic conventions. Backends that understand `gen_ai.*` render it as a model call with token usage, cost, model, and finish reason, no extra configuration on their side.

Tool spans sit as siblings of the LLM span under the turn. Tools run after the model returns, so parenting them under the LLM span would misrepresent causality. Each tool span carries a span link back to the LLM span that triggered it, so backends that render links recover the causality without distorting timing. Several other agent exporters parent tools under the model call.

When pi auto-retries a failed provider call, auto-compacts, or continues with queued follow-up messages, it re-runs the agent loop without a new user prompt. The interaction span stays open across those re-runs and closes on `agent_settled` (pi 0.80.5+; older pi closes at `agent_end`), so every retry lands in the same interaction and on the session's trace. A run pi starts without a user prompt at all (an extension-triggered turn on an idle session) opens an interaction tagged `pi.interaction.origin=agent` instead of counting itself as a user prompt.

**Metrics** split by whether a released convention actually defines the name:

Metric names depend on the dialect. `genai-0.1.0` (default) follows semantic-conventions-genai v0.1.0; `1.43` uses the semantic-conventions v1.43.0 registry set:

- `gen_ai.client.inference.duration` (histogram, seconds; `gen_ai.client.operation.duration` in 1.43)
- `gen_ai.client.inference.operation.input_tokens` and `.output_tokens` (histograms, `{token}`; in 1.43 these are one `gen_ai.client.token.usage` histogram by `gen_ai.token.type`, and 1.36/1.37 keep `cache_read`, `cache_write`, `cache_write_1h`, and `reasoning` series)
- `gen_ai.client.inference.usage.{input_tokens,output_tokens,cache_read.input_tokens,cache_write.input_tokens,reasoning.output_tokens}` (counters, `genai-0.1.0` only; modality counters carry `gen_ai.token.modality`)
- `gen_ai.client.inference.time_to_first_chunk` (histogram, seconds; `gen_ai.client.operation.time_to_first_chunk` in 1.43)
- `gen_ai.client.inference.time_per_output_chunk` (histogram, seconds; `genai-0.1.0` only)
- `gen_ai.execute_tool.duration` (histogram, seconds; `genai-0.1.0` only)
- `gen_ai.invoke_agent.duration`, `gen_ai.invoke_agent.inference_calls`, `gen_ai.invoke_agent.tool_calls` (`genai-0.1.0` only)

The remaining instruments measure things no convention covers, so they live under `pi.*`:

- `pi.llm.time_to_first_token` (histogram, seconds; gap between request start and the first streamed assistant token; the name the 1.36/1.37 dialects use)
- `pi.llm.time_to_completion` (histogram, seconds; gap between request start and the last streamed assistant token; no convention metric measures this)
- `pi.tool.calls` (counter)

Plus the rest of the `pi.*` set: `pi.session.duration`, `pi.prompt.count`, `pi.turn.count`, `pi.provider.retries`, `pi.turn.cancellations`, `pi.compaction.count`. The `genai-0.1.0` dialect also sets `gen_ai.conversation.compacted` on LLM spans after a compaction, writes `gen_ai.usage.cache_write.input_tokens` in place of `cache_creation`, uses structured `AnyValue` attributes for `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, and tool arguments/results, and names spans by the convention templates (`chat <model>`, `execute_tool <tool>`, `invoke_agent pi`). Older dialects keep JSON strings and `pi.*` span names.

Token usage uses a histogram. The semconv is explicit about this. Histograms let the backend show the p50 and p95 token distribution per request, which a counter cannot.

**Logs** carry `pi.*` lifecycle events: `pi.session.start`, `pi.session.end`, `pi.session.compact`, `pi.model.changed`, `pi.user_bash`, `pi.input`, `pi.llm_request.error`, `pi.tool.error`. Each is a log record with an `event.name` attribute, a severity, and a human-readable body.

## Capabilities

- All three signals are on by default: traces, metrics, logs.
- Standard OTLP over HTTP/protobuf (port 4318) or gRPC, configured with the standard `OTEL_*` env vars; `OTEL_EXPORTER_OTLP_HEADERS` auth works in both protocols.
- Full GenAI semantic conventions on LLM spans, with dialects `genai-0.1.0` (default), `1.43`, `1.37` and `1.36`.
- Per-project content capture: `full` (default), `no_tool_content`, `metadata_only`.
- Per-signal toggles (`PI_OTEL_TRACES`, `PI_OTEL_METRICS`, `PI_OTEL_LOGS`) and per-signal exporters (`otlp`, `console`, `none`).
- Head sampling, `parentbased_traceidratio` by default, tuned with `PI_OTEL_SAMPLE_RATIO`.
- Session summaries, prompt fingerprints, parent session links, and `pi.orphaned`/`pi.cancelled` cleanup across reloads, forks and aborts.
- Shutdown bounded by `PI_OTEL_SHUTDOWN_TIMEOUT_MS`; a hanging collector cannot hold the process open.
- `/otel-status`, `/otel-flush` and `/otel-test` commands, plus the `pi-otel:log` event channel for other extensions.

The reasoning behind each capability lives in [docs/capabilities.md](docs/capabilities.md) and [CHANGELOG.md](CHANGELOG.md).

## Install

```
pi install git:github.com/stnly/pi-otel@v0.6.0
```

Pin a release tag with `@vX.Y.Z`; omit it to track `main`. Then `/reload` in pi, or restart.

This package ships TypeScript source under `src/` and is loaded by pi via jiti. It is not a precompiled library API for general Node imports.

## Pi Durable

Pi Durable does not load `src/index.ts` and does not emit `session_start`. A harness imports the second entry and installs the extension in its own registry. The peer is optional and pinned to `@earendil-works/pi-durable@1.3.0`, so a coding-agent install does not pull it in.

```ts
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { createDurableTraces } from "pi-otel/pi-durable";

const provider = new BasicTracerProvider({
  spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())],
});
const traces = createDurableTraces({
  tracer: provider.getTracer("pi-otel"),
  captureContent: "metadata_only", // "no_tool_content" or "full"
  semconv: "genai-0.1.0",
});
registry.install(traces.extension);
```

`OTEL_EXPORTER_OTLP_ENDPOINT` selects the collector. The extension does not read `PI_OTEL_*` or `.pi/settings.json`. You pass the tracer and the capture mode in.

The same entry exports `createOtelTelemetry(tracer)`, an OTel-backed `TelemetryContext` for `@earendil-works/pi-telemetry`. Pass it as `HarnessOptions.telemetry` to put Durable's `pi.durable.*` spans and Chord's spans in the same trace. The Durable handlers do not attach it themselves, so the `pi.llm_request` span carries only `gen_ai.*` attributes and metrics with no `pi.ai.*` spans or events. pi-telemetry metrics are not exported because `pi.ai.tokens`, `pi.ai.cost`, and `pi.ai.request.duration` overlap the `gen_ai.*` metrics.

Generation hooks emit `chat` (`gen_ai.operation.name=chat`, provider, model, finish reasons, usage); in older dialects the span is `pi.llm_request`. Tool hooks emit `execute_tool <name>` (`pi.tool.<name>` in older dialects) as a sibling and link it to the model span that requested the call. The trace id is the first 32 hex chars of `sha256("pi-otel:" + conversationId)`. After a restart, `harness.resume()` continues the conversation and the next model call lands on that same trace. Spans still open when the process died are gone. Call `traces.endConversation(conversationId)` when you finish with a conversation, then `provider.forceFlush()` before the process exits.

`metadata_only` ships no prompt, completion, or tool payload. Metrics and logs from the coding-agent entry are not part of this path. Time to first token is recorded: the extension wraps the harness's `Models` object through `HookApi.models` and watches the normalized event stream, so the LLM span carries `gen_ai.response.time_to_first_chunk` (1.43 and `genai-0.1.0`).

## Pi Roam

The same folder is a Pi Roam plugin (`plugin.json`, `src/worker.ts`). Add it as a plugin source:

```
pi-roam plugin install git:github.com/stnly/pi-otel@v0.6.0
```

The worker facet builds OTLP tracer, meter and logger providers from the same config the extension reads (`OTEL_*`, `PI_OTEL_*`, `~/.pi/agent/settings.json`'s `otel`), then contributes an always-installed Durable extension over the shared `trace-core.ts` handlers. It emits `chat` and `execute_tool <name>` spans (or `pi.llm_request` and `pi.tool.<name>` in older dialects), the hook-derivable metrics (`gen_ai.client.inference.*` in `genai-0.1.0`, `gen_ai.client.operation.*` in 1.43, plus `pi.llm.time_to_completion`, `pi.tool.calls`, `pi.prompt.count`, `pi.turn.count`, `pi.turn.cancellations`, `pi.compaction.count`, `pi.session.duration`), and `pi.*` lifecycle logs (`pi.session.start/end/compact`, `pi.model.changed`, `pi.input`, `pi.llm_request.error`, `pi.tool.error`). Time to first token comes from wrapping the harness's `Models` object and watching the normalized event stream for the first content event; the `start` event is skipped because providers push it when response headers arrive, which measures TTFB rather than the first token. It records `gen_ai.client.inference.time_to_first_chunk` and `gen_ai.client.inference.time_per_output_chunk` in `genai-0.1.0`, `gen_ai.client.operation.time_to_first_chunk` in 1.43, and `pi.llm.time_to_first_token` in 1.36/1.37, plus the same `gen_ai.response.time_to_first_chunk` span attribute as the coding-agent path. The wrapper leaves the host telemetry context untouched, so pi-ai's `pi.ai.*` spans and events are not emitted; the LLM span carries only `gen_ai.*` data. Durable's `pi.durable.*` and Chord's spans remain no-op in Pi Roam until it passes a host telemetry adapter. `pi.session.end` and the final flush run from `WorkerRuntime.atEnd`.

Each Roam run gets a `pi.turn` span on the conversation trace, closed by the `onRunEnd` hook with `pi.turn.outcome` (`answered` or `unanswered`), `pi.turn.reason`, and ERROR status on an unanswered run; `afterRun` adds a `pi.answer.committed` event. Model and tool spans are parented under the turn, so one run across a generation handover stays one turn. A completion hook that arrives without its start (a facet loaded mid-run, or a successor generation that failed model lookup before `beforeRequest`) synthesizes the span and tags it `pi.missing_start`. `session.end` closes every open model, tool and turn span as `pi.cancelled` before the providers shut down. The worker reads config at activation, so an unconfigured worker stays inert.

## Quick start

Point the extension at an OTLP/HTTP backend and run pi.

Local Jaeger for development (used here as a local, OTLP-native backend with a built-in trace UI; the extension works with any OTLP receiver):

```bash
docker run --rm -p 16686:16686 -p 4318:4318 \
  -e COLLECTOR_OTLP_ENABLED=true jaegertracing/all-in-one:1.76.0

export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
pi
```

Run `/otel-test` in pi. It emits one synthetic span, one metric, and one log record, then force-flushes. Open Jaeger at http://localhost:16686 and look for the `pi.otel.self_test` service. If you see it, the pipeline works. `/otel-status` shows the resolved config and the last export error if anything failed.

### Direct to a hosted platform

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.your-platform.com
export OTEL_EXPORTER_OTLP_HEADERS="x-api-key=YOUR_KEY"
pi
```

No collector required.

### Via a collector gateway

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://my-collector:4318
pi
```

Put a collector in front for batching, tail-sampling, redaction, and any platform-specific translation. See [docs/collector-getting-started.md](docs/collector-getting-started.md) for a ready-to-run docker compose setup, a tail-sampling config tuned for agent traces, and prompt-redaction examples.

### gRPC instead of HTTP

```bash
export OTEL_EXPORTER_OTLP_PROTOCOL=grpc
export OTEL_EXPORTER_OTLP_ENDPOINT=http://my-collector:4317
pi
```

## Configuration

Sources, highest precedence first:

1. `OTEL_*` and `PI_OTEL_*` environment variables
2. project `.pi/settings.json` under `otel`
3. global `~/.pi/agent/settings.json` under `otel`

### `.pi/settings.json`

```jsonc
{
  "otel": {
    "enabled": true,
    "endpoint": "https://ingest.your-platform.com",
    "protocol": "http/protobuf",
    "headers": { "x-api-key": "..." },
    "serviceName": "pi",
    "resourceAttributes": { "deployment.env": "dev" },
    "captureContent": "full",
    "semconv": "genai-0.1.0",
    "sampleRatio": 1.0,
    "metricExportInterval": 10000,
    "tracesExportInterval": 5000,
    "logsExportInterval": 5000,
    "tracesExporters": ["otlp"],
    "metricsExporters": ["otlp"],
    "logsExporters": ["otlp"],
    "traces": true,
    "metrics": true,
    "logs": true,
    "selfLogs": true,
    "diagLogLevel": "none"
  }
}
```

There is no default endpoint: without `OTEL_EXPORTER_OTLP_ENDPOINT`, a per-signal `_TRACES/_METRICS/_LOGS_ENDPOINT`, or `endpoint` in settings, every OTLP signal stays off and the host stays inert. An endpoint that is not an http(s) URL (or a bare `host:port` under gRPC) turns that signal's OTLP exporter off instead of falling back to another source; a `console` exporter still works without an endpoint. `OTEL_EXPORTER_OTLP_HEADERS` attach only to endpoints whose origin (scheme, host, port) matches the environment endpoint for that signal, so a settings-file endpoint on another origin never receives environment credentials; `headers` in settings always attach.

`protocol` accepts `grpc`, `http/protobuf`, or `http/json`. `captureContent` accepts `metadata_only`, `no_tool_content`, or `full`; unrecognized values resolve to `metadata_only`, and an unset value defaults to `full`. `semconv` selects the GenAI convention set: `genai-0.1.0` (default; `genai-0.1` is accepted as an alias) follows semantic-conventions-genai v0.1.0 with `gen_ai.client.inference.*` metrics, the `gen_ai.client.inference.usage.*` counters, `gen_ai.execute_tool.duration`, the `gen_ai.invoke_agent.*` metrics, `gen_ai.usage.cache_write.input_tokens`, `gen_ai.conversation.compacted`, structured message and tool attributes, and the convention span names; `1.43` writes the semantic-conventions v1.43.0 registry set with JSON message attributes and `pi.*` span names; `1.37` writes the 2025-10 rename set with the historical underscore usage names; `1.36` writes the pre-rename `gen_ai.system` key and the message span events. `gen_ai.usage.cache_write_1h_input_tokens` and `gen_ai.usage.cost_usd` stay as documented extension-specific extras. Each dialect emits exactly its own set, with no dual-write. `sampleRatio` is a float in [0, 1]; 1.0 means no sampling. `selfLogs` controls whether the extension emits its own `pi.*` lifecycle log records. `diagLogLevel` routes the OpenTelemetry SDK's internal diagnostics to stderr (default `none`).

### Environment variables

Standard OTel, honored verbatim:

`OTEL_SDK_DISABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_TIMEOUT` (and per-signal `_TRACES/_METRICS/_LOGS_TIMEOUT`; the effective request timeout is bounded by the shutdown budget, so a configured export timeout longer than `PI_OTEL_SHUTDOWN_TIMEOUT_MS` is clamped to it), `OTEL_BSP_SCHEDULE_DELAY`, `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BSP_EXPORT_TIMEOUT`, `OTEL_BLP_SCHEDULE_DELAY`, `OTEL_BLP_MAX_QUEUE_SIZE`, `OTEL_BLP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BLP_EXPORT_TIMEOUT`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_SERVICE_NAME`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_TRACES_EXPORT_INTERVAL`, `OTEL_METRIC_EXPORT_INTERVAL`, `OTEL_LOGS_EXPORT_INTERVAL`, and `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`. Metric temporality defaults to `DELTA` when `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` is unset, so cumulative counters from a short-lived agent run do not mislead backends. The preference is passed to the metric exporter constructor; process.env is not mutated. Set the env var yourself to override. `OTEL_BSP_*` and `OTEL_BLP_*` bound the trace and log batch queues (schedule delay, queue size, export batch size, export timeout); the spec names win over `OTEL_TRACES_EXPORT_INTERVAL`/`OTEL_LOGS_EXPORT_INTERVAL` when both are set. `OTEL_TRACES_SAMPLER` selects `parentbased_traceidratio` (default), `traceidratio`, `always_on`, or `always_off`.

Extension-specific:

`PI_OTEL_ENABLED`, `PI_OTEL_DISABLED`, `PI_OTEL_CAPTURE_CONTENT`, `PI_OTEL_SAMPLE_RATIO`, `PI_OTEL_SEMCONV` (accepts `genai-0.1.0`, `genai-0.1`, `1.43`, `1.37`, or `1.36`), `PI_OTEL_TRACES`, `PI_OTEL_METRICS`, `PI_OTEL_LOGS`, `PI_OTEL_SELF_LOGS`, `PI_OTEL_DIAG_LOG_LEVEL`, `PI_OTEL_SHUTDOWN_TIMEOUT_MS`, `PI_OTEL_PARENT_SESSION_ID` (links a subagent child session to its orchestrating session as `pi.session.parent_id`; `PI_SUBAGENT_PARENT_SESSION` is honored as an alternate name). Per-signal exporter env vars `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, and `OTEL_LOGS_EXPORTER` accept `otlp`, `console`, and `none` (comma-separated).

Per-signal exporter tokens and the `DELTA` metric default are described above. `tracesExportInterval` and `logsExportInterval` set each signal's batch processor `scheduledDelayMillis`. `metricExportInterval` sets the metric reader's export interval.

## Commands

| Command | What it does |
|---|---|
| `/otel-status` | Print the resolved config and export health: per-signal exporter lists, shutdown timeout, the active trace id, last error from each signal, last shutdown error, spans accepted vs exported (with an unexported hint when the batch queue is backed up), metric export batches, and log records accepted vs exported. |
| `/otel-flush` | Force-flush pending telemetry to the backend. |
| `/otel-test` | Emit one synthetic span, metric, and log record, flush, then report what actually shipped (export deltas) and surface any export errors. Use it to verify the pipeline end to end. |

Command output goes through `ctx.ui.notify` in the TUI and rpc modes, prints to stdout in print mode, and writes to stderr in json mode so it never interleaves with the JSON-lines event stream on stdout.

## Cross-extension log channel

Other pi extensions can route structured log records through this exporter:

```ts
pi.events.emit("pi-otel:log", {
  eventName: "my-extension.something",
  severity: "info",
  body: "human-readable message",
  attributes: { "key": "value" },
});
```

`eventName` lands as the `event.name` attribute. `severity` accepts `trace`, `debug`, `info`, `warn`, `error`, or `fatal`. The call is a no-op when logs are disabled or the runtime is not up.

## Resource attributes

Populated by the SDK detectors plus explicit values:

- `service.name`, `service.version` (the installed pi version), `service.instance.id`
- `host.name`, `host.id` (machine-id on Linux, hostname elsewhere)
- `process.pid`, `process.executable.name`, `process.executable.path`, `process.command`, `process.command_line`, `process.owner`, `process.runtime.name`, `process.runtime.version`
- `os.type`, `os.version`, and friends from the OS detector
- `pi.cwd`, `pi.extension.name`, `pi.extension.version`

Anything you put in `OTEL_RESOURCE_ATTRIBUTES` overrides or extends these.

## Tests

```
npm test
```

Tests span seven layers: config resolution, attribute helpers, the span tracker, metric instrument naming, the SDK lifecycle, the `/otel-status` command, and an end-to-end run over a loopback OTLP/HTTP sink. The in-process Pi Roam harness test (`test/roam.integration.test.ts`) loads the real plugin facets, drives a tool round and a failed run with the faux model provider, and asserts turn spans, run outcomes and the final flush against a loopback collector; it skips when `@earendil-works/pi-roam` is not installed. The end-to-end test replays a full session — including a provider-error auto-retry re-run — through a fake `ExtensionAPI` and asserts that traces, metrics, and logs all arrive over HTTP with the documented span names and that retried runs stay inside one interaction. `npm run typecheck` covers `src/` and `test/`; it needs `@earendil-works/pi-roam` installed for the worker facet's types (`npm install --no-save @earendil-works/pi-roam`, which CI runs). `npm run coverage` prints a per-file coverage report. CI runs both on Node 22 and 24. Requires Node 22+.

## License

MIT
