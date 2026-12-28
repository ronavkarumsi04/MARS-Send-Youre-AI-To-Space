import type { ModelConfig } from "@mars/contracts";
import type { ModelProviderRegistry } from "@mars/providers";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import type { RuntimeSessionOptions } from "./runtime";

export { selectEditFormat } from "./edit-format";

export const EXECUTION_PACKAGE_VERSION: string = VERSION;
export const MAX_RUNTIME_INSTRUCTION_LENGTH = 128 * 1024;

/** Output capacity kept free of optional evidence so the first request stays dispatchable. */
export const MIN_INITIAL_OUTPUT_RESERVE = 1024;

export function selectExecutionModel(
  registry: ModelProviderRegistry,
  requested?: string,
  needsTools = true,
  fallbackModelIds?: readonly string[],
): ModelConfig {
  const ids = requested
    ? [requested, ...(fallbackModelIds ?? [])]
    : (registry.routes.default ?? []);
  for (const id of ids) {
    const model = registry.getModel(id);
    if (
      !model ||
      (needsTools && !model.capabilities.tools) ||
      registry.unavailableReason(model.providerId) !== undefined
    )
      continue;
    // Automatic selection never opts into paid routing.
    if (
      !model.pricing.free &&
      (!requested ||
        fallbackModelIds !== undefined ||
        !registry.policy.allowPaid)
    )
      continue;
    if (
      !model.pricing.free &&
      (model.pricing.inputPerMTokUsd === undefined ||
        model.pricing.outputPerMTokUsd === undefined)
    )
      continue;
    return model;
  }
  throw new Error(
    "No eligible configured model; configure a tool-capable free model or explicitly select a priced, user-authorized paid model.",
  );
}

export function executionFallbacks(
  registry: ModelProviderRegistry,
  selected: ModelConfig,
): string[] {
  const route = [...new Set(registry.routes.default)];
  const start = route.indexOf(selected.id);
  if (!selected.pricing.free || start < 0) return [];
  return route.slice(start + 1).filter((id) => {
    const model = registry.getModel(id);
    return model?.pricing.free && !registry.unavailableReason(model.providerId);
  });
}

export class ExecutionRuntimeLoadError extends Error {
  constructor(cause: unknown) {
    super("Could not load the execution runtime. Retry the task.", { cause });
    this.name = "ExecutionRuntimeLoadError";
  }
}

export function createExecutionRuntimeLoader<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(load)
        .catch((cause: unknown) => {
          pending = undefined;
          throw new ExecutionRuntimeLoadError(cause);
        });
    }
    return pending;
  };
}

export const loadExecutionRuntime = createExecutionRuntimeLoader(
  () => import("./runtime"),
);

export async function prewarmExecutionRuntime(
  load: () => Promise<unknown> = loadExecutionRuntime,
): Promise<void> {
  try {
    await load();
  } catch {}
}

export async function openRuntimeSession(options: RuntimeSessionOptions) {
  return (await loadExecutionRuntime()).openRuntimeSession(options);
}
