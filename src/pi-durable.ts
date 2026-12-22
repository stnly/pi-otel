/**
 * Pi Durable tracing, exported as `pi-otel/pi-durable`. `src/index.ts` never
 * imports it, so a coding-agent install does not load `@earendil-works/pi-durable`.
 *
 * The host installs the returned extension and passes a Tracer. The hook
 * handlers live in `trace-core.ts`; this file binds them to the
 * `@earendil-works/pi-durable` package this entry targets. The Pi Roam plugin
 * (`src/worker.ts`) binds the same handlers to `@earendil-works/pi-roam/v1/worker`.
 */

import { GenerationTask, ToolTask, defineExtension, hook } from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";
import { conversationTraceId, createTraceHandlers, type TraceCoreOptions } from "./trace-core.js";

export { conversationTraceId };
export { createOtelTelemetry, type PiTelemetryContext, type PiTelemetrySpan } from "./pi-telemetry.js";

export interface DurableTraceOptions extends TraceCoreOptions {}

/**
 * Extension the host installs beside its own tools. `endConversation` closes
 * spans a model call left open in this process.
 */
export function createDurableTraces(options: DurableTraceOptions): {
  extension: Extension;
  endConversation(conversationId: string): void;
} {
  const handlers = createTraceHandlers(options);
  const extension = defineExtension({
    name: "pi-otel",
    hooks: [
      hook(GenerationTask, {
        beforeRequest: (request, api) => handlers.generation.beforeRequest(request, api),
        afterResponse: (message, api) => handlers.generation.afterResponse(message, api),
      }),
      hook(ToolTask, {
        beforeTool: (call, api) => handlers.tool.beforeTool(call, api),
        afterTool: (call, result, api) => handlers.tool.afterTool(call, result, api),
      }),
    ],
  });
  return { extension, endConversation: handlers.endConversation };
}
