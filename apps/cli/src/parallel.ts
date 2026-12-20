import { resolve } from "node:path";
import type { ParallelOptions } from "@mars/workbench";
import { parseArgs } from "./cli-args";
import { CliUsageError } from "./cli-errors";
import { PARALLEL_USAGE as USAGE } from "./usage";

export async function runParallel(
  args: string[],
  out: (line: string) => void = console.log,
  dependencies: Partial<
    Pick<ParallelOptions, "registry" | "runtimeFactory">
  > = {},
): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      source: { type: "string" },
      task: { type: "string" },
      model: { type: "string", multiple: true },
      jobs: { type: "string", default: "2" },
      "approve-read": { type: "boolean" },
      "approve-write": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    out(USAGE);
    return 0;
  }
  if (!values["approve-read"])
    throw new CliUsageError(
      `Reading the repository requires --approve-read.\n${USAGE}`,
    );
  if (!values.task?.trim() || values.task.length > 16000)
    throw new CliUsageError(
      "--task requires a request of 1 to 16000 characters.",
    );
  if (
    !values.model ||
    values.model.length < 2 ||
    values.model.length > 8 ||
    values.model.some((id) => !id.trim())
  )
    throw new CliUsageError("Repeat --model ID for 2 to 8 candidates.");
  if (!/^[1-4]$/.test(values.jobs))
    throw new CliUsageError("--jobs must be an integer between 1 and 4.");

  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const [{ runParallelTasks }, { loadModelRegistry }] = await Promise.all([
      import("@mars/workbench"),
      import("@mars/providers"),
    ]);
    const result = await runParallelTasks({
      sourceRoot: resolve(values.source ?? process.cwd()),
      request: values.task,
      candidates: values.model.map((modelId) => ({ modelId })),
      concurrency: Number(values.jobs),
      approvals: {
        read: true,
        write: values["approve-write"] === true,
        execute: false,
      },
      registry:
        dependencies.registry ??
        (await loadModelRegistry({ trustProjectConfig: false })),
      runtimeFactory: dependencies.runtimeFactory,
      signal: controller.signal,
    });
    out(JSON.stringify(result, null, 2));
    if (controller.signal.aborted) return 130;
    return result.retained ||
      result.candidates.some((c) => c.status !== "completed")
      ? 1
      : 0;
  } catch (error) {
    if (controller.signal.aborted) return 130;
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
