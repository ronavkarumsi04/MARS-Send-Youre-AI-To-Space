import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isTerminalTaskStatus, type Task } from "@mars/contracts";
import { ensurePrivateStateDirectory } from "@mars/contracts/private-state";
import {
  ExecutionRuntimeLoadError,
  openRuntimeSession,
  selectExecutionModel,
} from "@mars/execution/preflight";
import type { ModelProviderRegistry } from "@mars/providers";
import { createTaskStore } from "@mars/tasks";
import { createLocalWorkspaceProvider } from "@mars/workspaces";
import { z } from "zod";
import {
  createWorkbenchHost,
  type WorkbenchHostApi,
  type WorkbenchHostOptions,
} from "./host";
import { internalContext } from "./host-shared";
import { openWorktreeBatch } from "./parallel-worktrees";
import {
  type Approvals,
  ApprovalsSchema,
  type DiffResult,
  DiffResultSchema,
} from "./protocol";
import { MAX_RESPONSE_BYTES, WorkbenchError } from "./server";
import { workspaceHost } from "./workspace-host";

export interface ParallelOptions {
  sourceRoot: string;
  request: string;
  candidates: readonly { modelId: string; signal?: AbortSignal }[];
  concurrency: number;
  approvals: Approvals;
  registry: ModelProviderRegistry;
  signal?: AbortSignal;
  runtimeFactory?: WorkbenchHostOptions["runtimeFactory"];
}

type Outcome =
  | { status: "completed"; answer: string; diff: DiffResult }
  | { status: "failed"; reason: string }
  | { status: "cancelled" };

type Batch = Awaited<ReturnType<typeof openWorktreeBatch>>;

function makeTask(request: string, modelId: string): Task {
  return {
    schema_version: 1,
    task_id: randomUUID(),
    session_id: randomUUID(),
    scope: { owner_id: "local", project_id: randomUUID() },
    revision: 0,
    request,
    requested_model_id: modelId,
    acceptance_criteria: [
      "Respond to the request using only this isolated workspace.",
    ],
    budget: {
      max_tokens: 24000,
      max_usd: 0,
      max_duration_ms: 300000,
      max_depth: 0,
      max_concurrency: 1,
    },
    status: "pending",
    specialist_revision: null,
    artifacts: [],
  };
}

async function review(host: WorkbenchHostApi, task: Task): Promise<Outcome> {
  const context = internalContext(task.scope);
  const diff = DiffResultSchema.parse(await host.diff(context, task.task_id));
  // The host appends the runtime's final response after collecting the workspace.
  const ref = task.artifacts.at(-1);
  if (!ref || ref.media_type !== "text/plain")
    throw new WorkbenchError("unavailable");
  if (
    ref.byte_length + Buffer.byteLength(JSON.stringify(diff)) >
    MAX_RESPONSE_BYTES
  )
    throw new WorkbenchError("too_large");
  const artifact = await host.artifact(context, task.task_id, ref);
  return {
    status: "completed",
    answer: Buffer.from(artifact.data_base64, "base64").toString("utf8"),
    diff,
  };
}

async function runInHost(
  batch: Batch,
  sourceRoot: string,
  task: Task,
  options: ParallelOptions,
  signal: AbortSignal,
): Promise<Outcome> {
  const root = await mkdtemp(join(batch.root, "state-"));
  const close: (() => Promise<void>)[] = [];
  try {
    if (!(await ensurePrivateStateDirectory(root)))
      throw new WorkbenchError("forbidden");
    const hostPrivateRoots = [batch.root, options.sourceRoot];
    const store = await createTaskStore({
      rootDir: join(root, "tasks"),
      workspaceRoots: [sourceRoot],
      hostPrivateRoots,
    });
    close.unshift(() => store.close());
    const provider = await createLocalWorkspaceProvider({
      rootDir: join(root, "workspaces"),
      sourceRoot,
      artifacts: store.artifacts,
      approveCommand: () => false,
    });
    close.unshift(() => provider.close());
    const host = await createWorkbenchHost({
      scope: task.scope,
      workspaceLabel: "parallel",
      stateRoot: root,
      hostPrivateRoots,
      store,
      workspace: workspaceHost(provider, false),
      registry: options.registry,
      canExecute: false,
      verifiedExportsOnly: true,
      async runtimeFactory(session) {
        signal.throwIfAborted();
        const runtime = await (options.runtimeFactory ?? openRuntimeSession)(
          session,
        );
        if (signal.aborted) {
          await runtime.dispose();
          signal.throwIfAborted();
        }
        return runtime;
      },
    });
    close.unshift(() => host.close());

    const context = internalContext(task.scope);
    const created = await host.create(context, task);
    signal.throwIfAborted();
    let current = await host.start(context, {
      task_id: task.task_id,
      expected_revision: created.revision,
      approvals: options.approvals,
    });
    while (!isTerminalTaskStatus(current.status)) {
      if (signal.aborted || current.status === "paused") {
        await host.cancel(context, task.task_id);
        return signal.aborted
          ? { status: "cancelled" }
          : { status: "failed", reason: "paused" };
      }
      await delay(75);
      current = await store.inspect(context, task.task_id);
    }
    if (current.status === "completed") return await review(host, current);
    if (current.status === "cancelled") return { status: "cancelled" };
    return { status: "failed", reason: "task_failed" };
  } finally {
    let closed = true;
    for (const step of close) {
      try {
        await step();
      } catch {
        closed = false;
      }
    }
    if (closed) await rm(root, { recursive: true });
  }
}

/** Independent foreground tasks, not delegated children sharing a candidate or budget. */
export async function runParallelTasks(input: ParallelOptions) {
  const approvals = ApprovalsSchema.parse(input.approvals);
  if (!approvals.read || approvals.execute)
    throw new WorkbenchError("forbidden");
  const request = z.string().trim().min(1).max(16000).parse(input.request);
  const concurrency = z.number().int().min(1).max(4).parse(input.concurrency);
  if (input.candidates.length < 2 || input.candidates.length > 8)
    throw new WorkbenchError("invalid_request");
  const jobs = input.candidates.map(({ modelId, signal }, index) => {
    const model = z.string().trim().min(1).max(256).parse(modelId);
    if (!selectExecutionModel(input.registry, model).pricing.free)
      throw new WorkbenchError("forbidden");
    return {
      index,
      model,
      task: makeTask(request, model),
      signal: AbortSignal.any([
        ...(input.signal ? [input.signal] : []),
        ...(signal ? [signal] : []),
      ]),
    };
  });
  const options = {
    ...input,
    approvals,
    sourceRoot: await realpath(input.sourceRoot),
  };
  const batch = await openWorktreeBatch(options.sourceRoot);
  const outcomes: Outcome[] = [];
  const queue = jobs.values();
  async function worker() {
    for (const { index, signal, task } of queue) {
      try {
        signal.throwIfAborted();
        const tree = await batch.checkout();
        try {
          signal.throwIfAborted();
          outcomes[index] = await runInHost(
            batch,
            tree.path,
            task,
            options,
            signal,
          );
        } finally {
          // A refused removal leaves the checkout registered. close() reports it.
          await tree.remove().catch(() => undefined);
        }
      } catch (error) {
        outcomes[index] = signal.aborted
          ? { status: "cancelled" }
          : {
              status: "failed",
              reason:
                error instanceof WorkbenchError
                  ? error.code
                  : error instanceof ExecutionRuntimeLoadError
                    ? "unavailable"
                    : "candidate_failed",
            };
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const retained = await batch.close().catch(() => batch.root);
  const paths = new Map<string, number[]>();
  const candidates = jobs.map(({ index, model, task }) => {
    const outcome = outcomes[index];
    if (!outcome) throw new WorkbenchError("internal_error");
    if (outcome.status === "completed") {
      for (const { path } of outcome.diff.files) {
        const indexes = paths.get(path) ?? [];
        indexes.push(index);
        paths.set(path, indexes);
      }
    }
    return { index, model, task_id: task.task_id, ...outcome };
  });
  return {
    base: batch.base,
    verified: false,
    candidates,
    changed_paths: Array.from(paths, ([path, candidates]) => ({
      path,
      candidates,
    })),
    retained,
  };
}
