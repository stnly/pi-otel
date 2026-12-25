// pi-otel on a session's worker (Pi Roam plugin).
//
// Builds OTLP tracer, meter and logger providers from the same env vars and
// settings (`OTEL_*`, `PI_OTEL_*`, `~/.pi/agent/settings.json`'s `otel`) the
// coding-agent extension reads, then contributes one always-installed Durable
// extension whose generation, tool and compaction hooks emit spans, metrics
// and `pi.*` lifecycle logs. The worker's `atEnd` step records the session
// duration, logs the session end and flushes the providers.

import { readFileSync } from "node:fs";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet, reportError } from "@earendil-works/pi-roam/v1";
import {
  CompactionTask,
  GenerationTask,
  ToolTask,
  WorkerRuntime,
  defineExtension,
  hook,
  type Extension,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { resolveConfig } from "./config.js";
import { otelPlugin } from "./plugin.js";
import { buildRoamTelemetry } from "./roam-telemetry.js";
import { createTraceHandlers } from "./trace-core.js";

/** The plugin's version from package.json, read through pluginFile (import.meta.url is refused in a facet). */
function extensionVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(pluginFile("package.json"), "utf8")) as { version?: string };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export default defineFacet((host, _self) => {
  contribute(host, otelPlugin.id("telemetry"), (part) => {
    const runtime = part.registry(WorkerRuntime).value;
    let cfg;
    try {
      cfg = resolveConfig(process.cwd());
    } catch (error) {
      reportError("pi-otel: failed to resolve config", error);
      return;
    }

    let telemetry;
    try {
      telemetry = buildRoamTelemetry(cfg, extensionVersion());
    } catch (error) {
      reportError("pi-otel: failed to build telemetry", error);
      return;
    }
    if (telemetry === null) return;

    const handlers = createTraceHandlers({
      tracer: telemetry.tracer,
      captureContent: cfg.captureContent,
      semconv: cfg.semconv,
      metrics: telemetry.metrics,
      logger: telemetry.logger,
      selfLogs: cfg.selfLogs,
      sessionId: String(runtime.session),
      cwd: cfg.cwd,
      // Roam binds afterRun and onRunEnd below, so each run gets a closed turn span.
      turns: true,
    });

    const extension: Extension = defineExtension({
      name: "pi-otel",
      hooks: [
        hook(GenerationTask, {
          beforeRequest: (request, api) => handlers.generation.beforeRequest(request, api),
          beforeProviderRequest: (request, api) => handlers.generation.beforeProviderRequest(request, api),
          afterResponse: (message, api) => handlers.generation.afterResponse(message, api),
          afterRun: (run, api) => handlers.generation.afterRun(run, api),
          onRunEnd: (end, api) => handlers.generation.onRunEnd(end, api),
        }),
        hook(ToolTask, {
          beforeTool: (call, api) => handlers.tool.beforeTool(call, api),
          afterTool: (call, result, api) => handlers.tool.afterTool(call, result, api),
        }),
        hook(CompactionTask, {
          beforeCompact: (compaction, api) => handlers.compaction.beforeCompact(compaction, api),
        }),
      ],
    });

    part.contribute(HarnessPlugins, [extension]);
    handlers.session.start();

    runtime.atEnd(async () => {
      handlers.session.end();
      await telemetry.shutdown();
    });
  });
});
