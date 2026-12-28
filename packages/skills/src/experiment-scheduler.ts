import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { GATE_POLICY, gateRequired } from "./gate";
import type { SkillOutcomeLedger } from "./outcomes";
import { PairedTrialTaskSchema, writeExperimentState } from "./paired-trials";
import { helpfulness } from "./selection";
import type { Proposal, SkillStore } from "./store";

const DAY_MS = 86_400_000;
const usd = z.number().finite().nonnegative();
const timestamp = z.number().int().nonnegative();
const experimentSchema = z.object({
  id: z.string(),
  proposal_id: z.string(),
  ops_digest: z.string(),
  status: z.enum([
    "insufficient-evidence",
    "queued",
    "running",
    "completed",
    "cancelled",
    "failed",
  ]),
  tasks: z.array(PairedTrialTaskSchema),
  evidence_task_ids: z.array(z.string()),
  scope_key: z.string(),
  paid: z.boolean(),
  max_cost_usd: usd,
  usefulness: z.number().finite(),
  queued_at: timestamp,
  started_at: timestamp.optional(),
  error: z.string().optional(),
});
const stateSchema = z.object({
  version: z.literal(1),
  experiments: z.array(experimentSchema),
  spend: z.array(
    z.object({
      experiment_id: z.string(),
      cost_usd: usd,
      recorded_at: timestamp,
      estimated: z.boolean(),
    }),
  ),
  last_activity_at: timestamp.optional(),
});
type SchedulerState = z.infer<typeof stateSchema>;
export type ScheduledExperiment = z.infer<typeof experimentSchema>;

export interface ExperimentSchedulerConfig {
  spending_limits: { daily_usd: number; weekly_usd: number };
  paid_inference_opted_in?: boolean;
  max_concurrent_jobs?: number;
  idle_threshold_ms?: number;
  isForegroundActive?: () => boolean;
  min_trials?: number;
  state_path?: string;
  now?: () => number;
}

export interface ExperimentSelection {
  /** The caller supplies unseen held-out tasks, for example using the evaluation task matcher. */
  tasks: readonly ScheduledExperiment["tasks"][number][];
  evidence_task_ids: readonly string[];
  scope_key?: string;
  paid?: boolean;
  /** Per-dispatch spending cap the executor must enforce, including retries. */
  max_cost_usd?: number;
  usefulness_weight?: number;
}
export type ExperimentTaskSelector = (
  proposal: Proposal,
) => ExperimentSelection | Promise<ExperimentSelection>;

export interface ExperimentExecutionResult {
  cost_usd: number;
  status?: "completed" | "cancelled" | "failed";
  error?: string;
}
export type ScheduledExperimentExecutor = (input: {
  experiment: ScheduledExperiment;
  signal: AbortSignal;
}) => Promise<ExperimentExecutionResult>;

interface ActiveJob {
  controller: AbortController;
  paused: boolean;
}

/** Use one scheduler instance per state file. */
export class ExperimentScheduler {
  private state: SchedulerState = { version: 1, experiments: [], spend: [] };
  private loaded = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly active = new Map<string, ActiveJob>();
  private lastActivity: number;
  private readonly now: () => number;
  private readonly minTrials: number;
  private readonly concurrency: number;
  private readonly idle: number;
  private readonly limits: ExperimentSchedulerConfig["spending_limits"];
  private readonly paid: boolean;

  constructor(private readonly config: ExperimentSchedulerConfig) {
    this.now = config.now ?? Date.now;
    this.lastActivity = this.now();
    this.idle = timestamp.parse(config.idle_threshold_ms ?? 60_000);
    this.concurrency = timestamp.min(1).parse(config.max_concurrent_jobs ?? 1);
    this.minTrials = timestamp
      .min(1)
      .parse(config.min_trials ?? GATE_POLICY.min_trials);
    this.limits = z
      .object({ daily_usd: usd, weekly_usd: usd })
      .parse(config.spending_limits);
    this.paid = config.paid_inference_opted_in === true;
  }

  private serial<T>(operation: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      if (!this.loaded) {
        if (this.config.state_path) {
          try {
            this.state = stateSchema.parse(
              JSON.parse(await readFile(this.config.state_path, "utf8")),
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        this.loaded = true;
      }
      return operation();
    });
    this.tail = run.catch(() => {});
    return run;
  }

  private async save(next: SchedulerState) {
    if (this.config.state_path)
      await writeExperimentState(this.config.state_path, next);
    this.state = next;
  }

  private pauseActive() {
    for (const job of this.active.values()) {
      if (!job.controller.signal.aborted) {
        job.paused = true;
        job.controller.abort();
      }
    }
  }

  recordForegroundActivity(now = this.now()) {
    this.lastActivity = Math.max(this.lastActivity, now);
    this.pauseActive();
    return this.serial(() =>
      this.save({ ...this.state, last_activity_at: this.lastActivity }),
    );
  }

  async enqueueEligibleProposals(
    store: SkillStore,
    ledger: SkillOutcomeLedger,
    taskSelector: ExperimentTaskSelector,
    now = this.now(),
  ): Promise<ScheduledExperiment[]> {
    const proposals = await store.listProposals();
    return this.serial(async () => {
      const next = structuredClone(this.state);
      const stats = ledger.stats();
      const queued: ScheduledExperiment[] = [];
      for (const proposal of proposals) {
        if (
          proposal.status !== "pending" ||
          !gateRequired(proposal.ops) ||
          ledger.gates(proposal.id).length
        )
          continue;
        const digest = createHash("sha256")
          .update(JSON.stringify(proposal.ops))
          .digest("hex");
        const id = `${proposal.id}:${digest}`;
        const previous = next.experiments.findIndex(
          (experiment) => experiment.id === id,
        );
        if (
          previous !== -1 &&
          next.experiments[previous]?.status !== "insufficient-evidence"
        )
          continue;
        const selection = await taskSelector(proposal);
        const scope = selection.scope_key ?? proposal.id;
        const names = [...new Set(proposal.ops.map((op) => op.name))];
        const evidence = [
          ...new Set(
            selection.evidence_task_ids
              .map((entry) => entry.trim())
              .filter(Boolean),
          ),
        ];
        const seen = new Set(evidence);
        for (const name of names)
          for (const trial of ledger.trials(scope, name))
            seen.add(trial.task_id);
        const tasks = selection.tasks
          .map((task) => PairedTrialTaskSchema.parse(task))
          .filter((task) => {
            if (seen.has(task.task_id)) return false;
            seen.add(task.task_id);
            return true;
          });
        const paid = selection.paid !== false;
        const cap = usd.parse(selection.max_cost_usd ?? 0);
        if (
          (!paid && cap !== 0) ||
          (paid && cap === 0 && tasks.length >= this.minTrials)
        )
          throw new RangeError(
            "Paid experiments require a positive spending cap; free experiments require a zero cap.",
          );
        const experiment = experimentSchema.parse({
          id,
          proposal_id: proposal.id,
          ops_digest: digest,
          status:
            tasks.length >= this.minTrials ? "queued" : "insufficient-evidence",
          tasks,
          evidence_task_ids: evidence,
          scope_key: scope,
          paid,
          max_cost_usd: cap,
          usefulness:
            selection.usefulness_weight ??
            Math.max(...names.map((name) => helpfulness(stats.get(name)))),
          queued_at: next.experiments[previous]?.queued_at ?? now,
        });
        if (previous === -1) next.experiments.push(experiment);
        else next.experiments[previous] = experiment;
        if (experiment.status === "queued") queued.push(experiment);
      }
      await this.save(next);
      return structuredClone(queued);
    });
  }

  private queue(now: number) {
    const score = (job: ScheduledExperiment) =>
      Math.log1p(job.tasks.length) +
      job.usefulness +
      Math.max(0, now - job.queued_at) / DAY_MS;
    return this.state.experiments
      .filter((job) => job.status === "queued")
      .sort(
        (a, b) =>
          score(b) - score(a) ||
          a.queued_at - b.queued_at ||
          a.id.localeCompare(b.id),
      );
  }

  prioritize(now = this.now()) {
    return this.serial(() => structuredClone(this.queue(now)));
  }

  resumeInterrupted(now = this.now()) {
    return this.serial(async () => {
      const next = structuredClone(this.state);
      let resumed = 0;
      for (const experiment of next.experiments) {
        if (experiment.status !== "running" || this.active.has(experiment.id))
          continue;
        // The previous process could have spent the full reservation before it stopped.
        if (experiment.max_cost_usd > 0)
          next.spend.push({
            experiment_id: experiment.id,
            cost_usd: experiment.max_cost_usd,
            recorded_at: experiment.started_at ?? now,
            estimated: true,
          });
        experiment.status = "queued";
        delete experiment.started_at;
        resumed++;
      }
      if (resumed) await this.save(next);
      return resumed;
    });
  }

  private spendSummary(now: number) {
    let daily_usd = 0;
    let weekly_usd = 0;
    let reserved_usd = 0;
    for (const row of this.state.spend) {
      const age = now - row.recorded_at;
      if (age >= 0 && age < DAY_MS) daily_usd += row.cost_usd;
      if (age >= 0 && age < 7 * DAY_MS) weekly_usd += row.cost_usd;
    }
    for (const job of this.state.experiments)
      if (job.status === "running" || this.active.has(job.id))
        reserved_usd += job.max_cost_usd;
    return { daily_usd, weekly_usd, reserved_usd };
  }

  getSpendSummary(now = this.now()) {
    return this.serial(() => this.spendSummary(now));
  }

  listExperiments() {
    return this.serial(() => structuredClone(this.state.experiments));
  }

  cancelExperiment(id: string) {
    return this.serial(async () => {
      const next = structuredClone(this.state);
      const experiment = next.experiments.find((entry) => entry.id === id);
      if (
        !experiment ||
        !["queued", "running", "insufficient-evidence"].includes(
          experiment.status,
        )
      )
        return false;
      const active = this.active.get(id);
      if (
        experiment.status === "running" &&
        !active &&
        experiment.max_cost_usd > 0
      )
        next.spend.push({
          experiment_id: id,
          cost_usd: experiment.max_cost_usd,
          recorded_at: experiment.started_at ?? this.now(),
          estimated: true,
        });
      experiment.status = "cancelled";
      await this.save(next);
      active?.controller.abort();
      return true;
    });
  }

  async tick(
    executor: ScheduledExperimentExecutor,
    at?: number,
  ): Promise<ScheduledExperiment[]> {
    const now = at ?? this.now();
    const dispatch = await this.serial(async () => {
      if (this.config.isForegroundActive?.()) {
        this.lastActivity = Math.max(this.lastActivity, now);
        this.pauseActive();
        await this.save({ ...this.state, last_activity_at: this.lastActivity });
        return [];
      }
      if (
        now - Math.max(this.lastActivity, this.state.last_activity_at ?? 0) <
        this.idle
      )
        return [];
      const lastActivity = this.lastActivity;
      const next = structuredClone(this.state);
      const running = this.state.experiments.filter(
        (job) => job.status === "running" || this.active.has(job.id),
      ).length;
      const capacity = this.concurrency - running;
      const spend = this.spendSummary(now);
      const jobs: ScheduledExperiment[] = [];
      for (const job of this.queue(now)) {
        if (jobs.length >= capacity) break;
        if (
          job.paid &&
          (!this.paid ||
            spend.daily_usd + spend.reserved_usd + job.max_cost_usd >
              this.limits.daily_usd ||
            spend.weekly_usd + spend.reserved_usd + job.max_cost_usd >
              this.limits.weekly_usd)
        )
          continue;
        const stored = next.experiments.find((entry) => entry.id === job.id);
        if (!stored) continue;
        stored.status = "running";
        stored.started_at = now;
        delete stored.error;
        jobs.push(stored);
        spend.reserved_usd += stored.max_cost_usd;
      }
      if (jobs.length) await this.save(next);
      for (const job of jobs)
        this.active.set(job.id, {
          controller: new AbortController(),
          paused: false,
        });
      if (
        this.lastActivity !== lastActivity ||
        this.config.isForegroundActive?.()
      )
        this.pauseActive();
      return structuredClone(jobs);
    });
    return Promise.all(
      dispatch.map(async (job) => {
        const active = this.active.get(job.id);
        if (!active) throw new Error("Scheduled experiment is not active.");
        let result: ExperimentExecutionResult;
        let estimated = false;
        try {
          result = active.controller.signal.aborted
            ? { status: "cancelled", cost_usd: 0 }
            : await executor({
                experiment: structuredClone(job),
                signal: active.controller.signal,
              });
          usd.parse(result.cost_usd);
        } catch (error) {
          estimated = true;
          result = {
            status: "failed",
            cost_usd: job.max_cost_usd,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        return this.serial(async () => {
          const next = structuredClone(this.state);
          const current = next.experiments.find((entry) => entry.id === job.id);
          if (!current) throw new Error("Missing scheduled experiment.");
          if (result.cost_usd > 0)
            next.spend.push({
              experiment_id: job.id,
              cost_usd: result.cost_usd,
              recorded_at: at ?? this.now(),
              estimated,
            });
          if (current.status !== "cancelled") {
            if (result.cost_usd > job.max_cost_usd) {
              current.status = "failed";
              current.error = "Executor exceeded the reserved spending cap.";
            } else {
              current.status =
                active.paused && (result.status === "cancelled" || estimated)
                  ? "queued"
                  : (result.status ?? "completed");
              if (result.error) current.error = result.error;
            }
          }
          if (current.status === "queued") delete current.started_at;
          try {
            await this.save(next);
          } finally {
            this.active.delete(job.id);
          }
          return structuredClone(current);
        });
      }),
    );
  }
}
