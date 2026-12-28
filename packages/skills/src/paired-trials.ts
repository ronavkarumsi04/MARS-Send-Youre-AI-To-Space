import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import {
  evaluateSkillGate,
  type GateTrial,
  type SkillGateOptions,
} from "./gate";
import type { SkillOutcomeLedger } from "./outcomes";

const taskId = z.string().trim().min(1).max(256);
const amount = z.number().finite().nonnegative();
const count = amount.int().max(Number.MAX_SAFE_INTEGER);

export const PairedTrialTaskSchema = z.object({
  task_id: taskId,
  workspace_source: z.string().min(1),
  prompt: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type PairedTrialTask = z.infer<typeof PairedTrialTaskSchema>;

export const PairedTrialModelConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  temperature: amount.optional(),
  seed: z.number().int().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type PairedTrialModelConfig = z.infer<
  typeof PairedTrialModelConfigSchema
>;

export const PairedTrialBudgetSchema = z.object({
  max_tokens: count,
  max_usd: amount,
  max_duration_ms: count.min(1).max(2_147_483_647),
});
export type PairedTrialBudget = z.infer<typeof PairedTrialBudgetSchema>;

export const PairedTrialErrorSchema = z.object({
  kind: z.enum([
    "timeout",
    "rate_limit",
    "server_error",
    "provider_error",
    "cancelled",
  ]),
  message: z.string(),
  retryable: z.boolean(),
});
export type PairedTrialError = z.infer<typeof PairedTrialErrorSchema>;

const usage = z.object({
  cost_usd: amount,
  input_tokens: count,
  output_tokens: count,
  duration_ms: amount,
});
export const PairedTrialExecutionSchema = usage.extend({
  patch: z.string().optional(),
  error: PairedTrialErrorSchema.optional(),
});
export type PairedTrialExecution = z.infer<typeof PairedTrialExecutionSchema>;

const metrics = usage.extend({
  verified: z.boolean(),
  attempts: count,
  error: PairedTrialErrorSchema.optional(),
});
export const PairedTrialRecordSchema = z.object({
  task_id: taskId,
  order: z.enum(["baseline_first", "candidate_first"]),
  status: z.enum(["completed", "inconclusive", "cancelled"]),
  baseline: metrics,
  candidate: metrics,
  recorded_at: count,
});
export type PairedTrialRecord = z.infer<typeof PairedTrialRecordSchema>;
export type PairedTrialArm = "baseline" | "candidate";
export type PairedTrialArmMetrics = z.infer<typeof metrics>;

export interface PairedTrialWorkspace {
  dir: string;
  cleanup(): Promise<void>;
}
export interface PairedTrialWorkspaceProvider {
  createIsolatedPair(
    task: PairedTrialTask,
  ): Promise<Record<PairedTrialArm, PairedTrialWorkspace>>;
}

export function createDirectoryWorkspaceProvider(
  baseTempDir = tmpdir(),
): PairedTrialWorkspaceProvider {
  return {
    async createIsolatedPair(task) {
      const source = await realpath(task.workspace_source);
      if (!(await lstat(source)).isDirectory())
        throw new Error("Workspace source must be a directory.");
      await mkdir(baseTempDir, { recursive: true, mode: 0o700 });
      const make = async (
        arm: PairedTrialArm,
      ): Promise<PairedTrialWorkspace> => {
        const root = await mkdtemp(join(resolve(baseTempDir), `mars-${arm}-`));
        const cleanup = () => rm(root, { recursive: true, force: true });
        const dir = join(root, "workspace");
        try {
          await cp(source, dir, {
            recursive: true,
            verbatimSymlinks: true,
            async filter(path) {
              if ((await lstat(path)).isSymbolicLink()) {
                const link = await readlink(path);
                const target = await realpath(path);
                if (
                  isAbsolute(link) ||
                  (target !== source && !target.startsWith(source + sep))
                )
                  throw new Error(
                    "Trial workspace symbolic link leaves the source directory.",
                  );
              }
              return true;
            },
          });
          return { dir, cleanup };
        } catch (error) {
          await cleanup();
          throw error;
        }
      };
      const baseline = await make("baseline");
      try {
        return { baseline, candidate: await make("candidate") };
      } catch (error) {
        await baseline.cleanup();
        throw error;
      }
    },
  };
}

interface ArmContext {
  arm: PairedTrialArm;
  workspace_dir: string;
  task: PairedTrialTask;
  signal: AbortSignal;
}
/** Executors and verifiers must stop on abort before settling; workspaces are then removed. */
export type PairedTrialAgentExecutor = (
  input: ArmContext & {
    model_config: PairedTrialModelConfig;
    budget: PairedTrialBudget;
    candidate_skill?: { name: string; content: string };
  },
) => Promise<PairedTrialExecution>;
export interface PairedTrialVerifier {
  verify(
    input: ArmContext & { patch?: string },
  ): Promise<{ verified: boolean; details?: string }>;
}

const checkpointSchema = z.object({
  version: z.literal(1),
  experiment_digest: z.string().length(64),
  records: z.array(PairedTrialRecordSchema),
  cost_usd: amount,
});
export type PairedTrialCheckpoint = z.infer<typeof checkpointSchema>;
export interface PairedTrialCheckpointStore {
  load(): Promise<PairedTrialCheckpoint | null>;
  save(checkpoint: PairedTrialCheckpoint): Promise<void>;
}

export async function writeExperimentState(
  filePath: string,
  value: unknown,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true });
  }
}

export function createJsonCheckpointStore(
  filePath: string,
): PairedTrialCheckpointStore {
  return {
    async load() {
      try {
        return checkpointSchema.parse(
          JSON.parse(await readFile(filePath, "utf8")),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    save: (checkpoint) => writeExperimentState(filePath, checkpoint),
  };
}

export interface PairedTrialExperimentSpec {
  proposal_id: string;
  scope_key?: string;
  candidate_skill: { name: string; content: string };
  evidence_task_ids: readonly string[];
  tasks: readonly PairedTrialTask[];
  model_config: PairedTrialModelConfig;
  budget: PairedTrialBudget;
  randomize_order?: boolean;
  seed?: number | string;
  max_retries?: number;
  gate_options?: SkillGateOptions;
}
export interface PairedTrialDependencies {
  executor: PairedTrialAgentExecutor;
  verifier: PairedTrialVerifier;
  workspace_provider?: PairedTrialWorkspaceProvider;
  checkpoint?: PairedTrialCheckpointStore;
  ledger?: SkillOutcomeLedger;
  signal?: AbortSignal;
  now?: () => number;
}

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const emptyMetrics = (): PairedTrialArmMetrics => ({
  attempts: 0,
  verified: false,
  cost_usd: 0,
  input_tokens: 0,
  output_tokens: 0,
  duration_ms: 0,
});
const cancelled: PairedTrialError = {
  kind: "cancelled",
  message: "Experiment cancelled.",
  retryable: false,
};
const timeout: PairedTrialError = {
  kind: "timeout",
  message: "Arm exceeded its time budget.",
  retryable: false,
};
const failure = (error: unknown): PairedTrialError => ({
  kind: "provider_error",
  message: error instanceof Error ? error.message : String(error),
  retryable: false,
});
const cleanPair = async (
  pair: Record<PairedTrialArm, PairedTrialWorkspace>,
) => {
  const settled = await Promise.allSettled([
    Promise.resolve().then(() => pair.baseline.cleanup()),
    Promise.resolve().then(() => pair.candidate.cleanup()),
  ]);
  const rejected = settled.filter((result) => result.status === "rejected");
  if (rejected.length)
    throw new AggregateError(
      rejected.map((result) => result.reason),
      "Workspace cleanup failed.",
    );
};

async function runArm(
  arm: PairedTrialArm,
  task: PairedTrialTask,
  pair: Record<PairedTrialArm, PairedTrialWorkspace>,
  spec: PairedTrialExperimentSpec,
  deps: PairedTrialDependencies,
  provider: PairedTrialWorkspaceProvider,
  maxRetries: number,
): Promise<PairedTrialArmMetrics> {
  const result = emptyMetrics();
  const start = performance.now();
  for (let i = 0; i <= maxRetries; i++) {
    if (deps.signal?.aborted) return { ...result, error: cancelled };
    const remaining = { ...spec.budget };
    remaining.max_usd -= result.cost_usd;
    remaining.max_tokens -= result.input_tokens + result.output_tokens;
    remaining.max_duration_ms -= Math.ceil(
      Math.max(result.duration_ms, i === 0 ? 0 : performance.now() - start),
    );
    if (remaining.max_duration_ms <= 0) return { ...result, error: timeout };
    const deadline = AbortSignal.timeout(remaining.max_duration_ms);
    const signal = deps.signal
      ? AbortSignal.any([deps.signal, deadline])
      : deadline;
    let retryPair: typeof pair | undefined;
    let retry = false;
    let error: PairedTrialError | undefined;
    try {
      if (i) retryPair = await provider.createIsolatedPair(task);
      signal.throwIfAborted();
      const context = {
        arm,
        workspace_dir: (retryPair ?? pair)[arm].dir,
        task: structuredClone(task),
        signal,
      };
      result.attempts++;
      const execution = PairedTrialExecutionSchema.parse(
        await deps.executor({
          ...context,
          model_config: structuredClone(spec.model_config),
          budget: { ...remaining },
          ...(arm === "candidate"
            ? { candidate_skill: { ...spec.candidate_skill } }
            : {}),
        }),
      );
      result.cost_usd += execution.cost_usd;
      result.input_tokens += execution.input_tokens;
      result.output_tokens += execution.output_tokens;
      result.duration_ms += execution.duration_ms;
      signal.throwIfAborted();
      if (result.duration_ms > spec.budget.max_duration_ms) error = timeout;
      else if (
        result.cost_usd > spec.budget.max_usd ||
        result.input_tokens + result.output_tokens > spec.budget.max_tokens
      )
        error = failure("Arm exceeded its token or spending budget.");
      else if (execution.error) {
        error = execution.error;
        retry = error.retryable && error.kind !== "cancelled" && i < maxRetries;
      } else {
        const verification = await deps.verifier.verify({
          ...context,
          task: structuredClone(task),
          ...(execution.patch === undefined ? {} : { patch: execution.patch }),
        });
        signal.throwIfAborted();
        if (typeof verification.verified !== "boolean")
          throw new Error("Invalid verification verdict.");
        result.verified = verification.verified;
      }
    } catch (cause) {
      error = deps.signal?.aborted
        ? cancelled
        : deadline.aborted
          ? timeout
          : failure(cause);
    } finally {
      if (retryPair) {
        try {
          await cleanPair(retryPair);
        } catch (cause) {
          error = failure(cause);
          retry = false;
        }
      }
    }
    if (!retry) return error ? { ...result, verified: false, error } : result;
  }
  return result;
}

export async function runPairedTrialExperiment(
  input: PairedTrialExperimentSpec,
  deps: PairedTrialDependencies,
) {
  const spec = {
    ...input,
    model_config: PairedTrialModelConfigSchema.parse(input.model_config),
    budget: PairedTrialBudgetSchema.parse(input.budget),
  };
  const now = deps.now ?? Date.now;
  const retries = count.parse(spec.max_retries ?? 2);
  const evidence = [
    ...new Set(spec.evidence_task_ids.map((id) => id.trim()).filter(Boolean)),
  ].sort();
  const excluded = new Set(evidence);
  const tasks = spec.tasks
    .map((task) => PairedTrialTaskSchema.parse(task))
    .filter((task) => !excluded.has(task.task_id));
  const taskIds = new Set(tasks.map((task) => task.task_id));
  if (taskIds.size !== tasks.length)
    throw new Error("Duplicate paired trial task.");
  const experimentDigest = hash({
    ...spec,
    tasks,
    evidence_task_ids: evidence,
  });
  const checkpoint = await deps.checkpoint?.load();
  if (checkpoint && checkpoint.experiment_digest !== experimentDigest)
    throw new Error("Checkpoint does not match this experiment.");
  const records = new Map(
    checkpoint?.records.map((record) => [record.task_id, record]),
  );
  if (
    checkpoint &&
    (records.size !== checkpoint.records.length ||
      [...records.keys()].some((id) => !taskIds.has(id)))
  )
    throw new Error("Checkpoint contains invalid task IDs.");
  const priorCost = checkpoint?.cost_usd ?? 0;
  let incurredCost = 0;
  let ranTask = false;
  const save = () =>
    deps.checkpoint?.save({
      version: 1,
      experiment_digest: experimentDigest,
      records: [...records.values()],
      cost_usd: priorCost + incurredCost,
    });
  const provider =
    deps.workspace_provider ?? createDirectoryWorkspaceProvider();
  for (const task of tasks) {
    if (deps.signal?.aborted) break;
    if (records.get(task.task_id)?.status === "completed") continue;
    ranTask = true;
    const first: PairedTrialArm =
      spec.randomize_order !== false &&
      Number.parseInt(hash([spec.seed ?? 0, task.task_id])[0] ?? "0", 16) % 2
        ? "candidate"
        : "baseline";
    const second = first === "baseline" ? "candidate" : "baseline";
    const record: PairedTrialRecord = {
      task_id: task.task_id,
      order: first === "baseline" ? "baseline_first" : "candidate_first",
      status: "inconclusive",
      baseline: emptyMetrics(),
      candidate: emptyMetrics(),
      recorded_at: now(),
    };
    let pair:
      | Awaited<ReturnType<PairedTrialWorkspaceProvider["createIsolatedPair"]>>
      | undefined;
    try {
      pair = await provider.createIsolatedPair(task);
      for (const arm of [first, second] as const) {
        record[arm] = await runArm(
          arm,
          task,
          pair,
          spec,
          deps,
          provider,
          retries,
        );
        if (record[arm].error?.kind === "cancelled") break;
      }
      if (!record.baseline.error && !record.candidate.error)
        record.status = "completed";
    } catch (error) {
      record[first] = { ...record[first], error: failure(error) };
    } finally {
      try {
        if (pair) await cleanPair(pair);
      } finally {
        if (
          deps.signal?.aborted ||
          record.baseline.error?.kind === "cancelled" ||
          record.candidate.error?.kind === "cancelled"
        )
          record.status = "cancelled";
        record.recorded_at = now();
        records.set(task.task_id, record);
        incurredCost += record.baseline.cost_usd + record.candidate.cost_usd;
        await save();
      }
    }
    if (record.status === "cancelled") break;
  }
  const isCancelled =
    Boolean(deps.signal?.aborted) ||
    [...records.values()].some((record) => record.status === "cancelled");
  if (isCancelled) await save();
  const trials: GateTrial[] = [...records.values()]
    .filter((record) => record.status === "completed")
    .map((record) => ({
      task_id: record.task_id,
      baseline: {
        verified: record.baseline.verified,
        cost_usd: record.baseline.cost_usd,
      },
      candidate: {
        verified: record.candidate.verified,
        cost_usd: record.candidate.cost_usd,
      },
    }));
  const gate = evaluateSkillGate(
    { proposal_id: spec.proposal_id, evidence_task_ids: evidence, trials },
    spec.gate_options,
  );
  if (deps.ledger && !isCancelled) {
    deps.ledger.recordTrials(
      spec.scope_key ?? spec.proposal_id,
      spec.candidate_skill.name,
      trials,
      now(),
    );
    if (
      ranTask ||
      !checkpoint ||
      !deps.ledger
        .gates(spec.proposal_id)
        .some((prior) => prior.digest === gate.digest)
    )
      deps.ledger.recordGate(gate, now());
  }
  return {
    status: isCancelled ? ("cancelled" as const) : ("completed" as const),
    records: [...records.values()],
    trials,
    gate,
    cost_usd: priorCost + incurredCost,
    incurred_cost_usd: incurredCost,
  };
}
