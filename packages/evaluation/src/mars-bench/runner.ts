import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exceedsUsd } from "@mars/contracts";
import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import { createHeldOutGuard, HELD_OUT_SPLIT_SCHEMA } from "@mars/datasets";
import { seededRandom } from "../edit-benchmark/stats";
import { servingSeed } from "../serving-arm";
import type { EvalTaskDefinition } from "../task-manager/schemas";
import {
  MARS_BENCH_EXPERIMENTS,
  type MarsBenchExperimentConfig,
  type MarsBenchExperimentId,
} from "./configs";
import { renderMarsBenchReport } from "./report";
import {
  computeManifestSha256,
  type HumanIntervention,
  MARS_BENCH_REPORT_SCHEMA,
  MARS_BENCH_TRIAL_SCHEMA,
  type MarsBenchBudget,
  type MarsBenchFailureCategory,
  type MarsBenchManifest,
  type MarsBenchManifestInput,
  MarsBenchManifestSchema,
  type MarsBenchModelConfig,
  type MarsBenchTrialRecord,
  MarsBenchTrialRecordSchema,
  type MarsBenchTrialStatus,
} from "./schemas";
import {
  computePairedComparisons,
  type ExperimentComparison,
  type ExperimentSummary,
  summarizeExperiment,
} from "./stats";

export class MarsBenchError extends Error {
  constructor(
    readonly code:
      | "invalid_manifest"
      | "unapproved_task"
      | "split_mismatch"
      | "unpinned_repository"
      | "multi_repo_required"
      | "contamination_detected"
      | "budget_exceeded",
    message: string,
  ) {
    super(message);
    this.name = "MarsBenchError";
  }
}

export interface MarsBenchExecutionContext {
  experiment: MarsBenchExperimentConfig;
  task: EvalTaskDefinition;
  repeat: number;
  seed: number;
  model: MarsBenchModelConfig;
  budget: MarsBenchBudget;
}

export interface MarsBenchExecutionOutcome {
  status: MarsBenchTrialStatus;
  verified: boolean;
  failure_category: MarsBenchFailureCategory;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  wall_ms: number;
  turns: number;
  human_interventions?: Partial<HumanIntervention>;
  error_message?: string;
  transcript_path?: string;
}

export type MarsBenchExecutor = (
  context: MarsBenchExecutionContext,
) => Promise<MarsBenchExecutionOutcome>;

export interface MarsBenchContaminationReport {
  checked: boolean;
  clean: boolean;
  leaks: Array<{ task_id: string; reason: string }>;
}

export interface MarsBenchReport {
  schema: typeof MARS_BENCH_REPORT_SCHEMA;
  benchmark_id: string;
  simulated: boolean;
  created_at: string;
  manifest_sha256: string;
  job_seed: string;
  split: "validation" | "final";
  repeats: number;
  multi_repo: boolean;
  repositories: MarsBenchManifest["repositories"];
  model: MarsBenchModelConfig;
  budget_per_task: MarsBenchBudget;
  max_total_usd: number;
  contamination: MarsBenchContaminationReport;
  experiments: Record<string, ExperimentSummary>;
  comparisons: ExperimentComparison[];
  unsuccessful_experiments: Array<{
    experiment_id: MarsBenchExperimentId;
    task_id: string;
    repeat: number;
    status: MarsBenchTrialStatus;
    failure_category: MarsBenchFailureCategory;
    error_message?: string;
  }>;
  trials: MarsBenchTrialRecord[];
  report_sha256: string;
}

export function validateMarsBenchManifest(
  input: MarsBenchManifestInput | unknown,
  options: { requireMultiRepo?: boolean } = {},
): {
  manifest: MarsBenchManifest;
  manifest_sha256: string;
  contamination: MarsBenchContaminationReport;
} {
  const manifest = MarsBenchManifestSchema.parse(input);
  const requireMultiRepo = options.requireMultiRepo ?? true;
  if (requireMultiRepo && manifest.repositories.length < 2) {
    throw new MarsBenchError(
      "multi_repo_required",
      "MARS Bench requires at least two pinned repositories (pass requireMultiRepo: false for single-repo diagnostics).",
    );
  }

  const repoPins = new Map(
    manifest.repositories.map((repo) => [repo.id, repo]),
  );
  const distinctTaskRepos = new Set<string>();

  for (const task of manifest.tasks) {
    if (task.status !== "approved") {
      throw new MarsBenchError(
        "unapproved_task",
        `Task '${task.task_id}' has status '${task.status}'; MARS Bench requires approved tasks.`,
      );
    }
    if (task.split !== manifest.split) {
      throw new MarsBenchError(
        "split_mismatch",
        `Task '${task.task_id}' is in split '${task.split}', expected unseen split '${manifest.split}'.`,
      );
    }
    const pin = repoPins.get(task.repository.id);
    if (!pin || pin.commit !== task.repository.snapshot.commit) {
      throw new MarsBenchError(
        "unpinned_repository",
        `Task '${task.task_id}' repository '${task.repository.id}@${task.repository.snapshot.commit}' does not match any pinned repository in manifest.repositories.`,
      );
    }
    distinctTaskRepos.add(task.repository.id);
  }

  if (requireMultiRepo && distinctTaskRepos.size < 2) {
    throw new MarsBenchError(
      "multi_repo_required",
      "MARS Bench tasks must span at least two distinct repositories.",
    );
  }

  // Matched budget cap check
  const totalTrials =
    manifest.tasks.length * manifest.experiments.length * manifest.repeats;
  const requiredUsd = totalTrials * manifest.budget_per_task.max_usd;
  if (
    !Number.isFinite(requiredUsd) ||
    exceedsUsd(requiredUsd, manifest.max_total_usd)
  ) {
    throw new MarsBenchError(
      "budget_exceeded",
      `Matched trial budgets (${totalTrials} trials x $${manifest.budget_per_task.max_usd}) exceed max_total_usd ($${manifest.max_total_usd}).`,
    );
  }

  // Contamination check
  const leaks: Array<{ task_id: string; reason: string }> = [];
  const guards = manifest.contamination_guards;
  if (guards) {
    const excludedIds = new Set(guards.excluded_task_ids);
    const excludedHashes = new Set(guards.excluded_request_sha256s);
    const excludedCommits = new Set(guards.excluded_commits);
    for (const task of manifest.tasks) {
      if (excludedIds.has(task.task_id)) {
        leaks.push({ task_id: task.task_id, reason: "excluded_task_id" });
      } else if (excludedHashes.has(task.request_sha256)) {
        leaks.push({
          task_id: task.task_id,
          reason: "excluded_request_sha256",
        });
      } else if (excludedCommits.has(task.repository.snapshot.commit)) {
        leaks.push({ task_id: task.task_id, reason: "excluded_commit" });
      }
    }
    if (guards.training_lineage) {
      const heldOutGuard = createHeldOutGuard({
        schema: HELD_OUT_SPLIT_SCHEMA,
        split_id: manifest.benchmark_id,
        tasks: manifest.tasks.map((task) => ({
          task_id: task.task_id,
          domain: `code/${task.categorization.language.replace(/[^a-z0-9._-]/g, "-") || "other"}`,
          role: "worker" as const,
          complexity: task.complexity.level,
          request: task.request,
        })),
      });
      const lineage = guards.training_lineage;
      for (const leak of heldOutGuard.findLeakage({
        task_ids: lineage.task_ids,
        ...(lineage.requests !== undefined
          ? { requests: lineage.requests }
          : {}),
        ...(lineage.request_sha256s !== undefined
          ? { request_sha256s: lineage.request_sha256s }
          : {}),
        ...(lineage.dataset_sha256s !== undefined
          ? { dataset_sha256s: lineage.dataset_sha256s }
          : {}),
      })) {
        leaks.push({ task_id: leak.task_id, reason: leak.reason });
      }
    }
  }

  if (leaks.length > 0) {
    throw new MarsBenchError(
      "contamination_detected",
      `Contamination detected in unseen benchmark split: ${leaks.map((l) => `${l.task_id}:${l.reason}`).join(", ")}.`,
    );
  }

  return {
    manifest,
    manifest_sha256: computeManifestSha256(manifest),
    contamination: { checked: true, clean: true, leaks: [] },
  };
}

export async function runMarsBench(options: {
  manifest: MarsBenchManifestInput | unknown;
  mode: "live" | "offline";
  executor: MarsBenchExecutor;
  outDir?: string;
  requireMultiRepo?: boolean;
  clock?: () => Date;
}): Promise<MarsBenchReport> {
  const { manifest, manifest_sha256, contamination } =
    validateMarsBenchManifest(
      options.manifest,
      options.requireMultiRepo !== undefined
        ? { requireMultiRepo: options.requireMultiRepo }
        : {},
    );
  const now = (options.clock ?? (() => new Date()))().toISOString();
  const job_seed = sha256(
    canonicalJson([manifest.schema, manifest_sha256, manifest.seed]),
  );

  // Build deterministic randomized schedule across (task, repeat)
  const schedule = manifest.tasks
    .flatMap((task) =>
      Array.from({ length: manifest.repeats }, (_, repeat) => {
        const orderKey = sha256(
          canonicalJson([job_seed, task.task_id, repeat]),
        );
        return { task, repeat, orderKey };
      }),
    )
    .sort((a, b) => a.orderKey.localeCompare(b.orderKey));

  const trials: MarsBenchTrialRecord[] = [];

  for (const { task, repeat, orderKey } of schedule) {
    const seed = servingSeed(orderKey);
    // Deterministic arm order permutation per (task, repeat) to eliminate order bias
    const armOrder = [...manifest.experiments]
      .map((expId) => ({
        expId,
        rank: sha256(canonicalJson([orderKey, expId])),
      }))
      .sort((a, b) => a.rank.localeCompare(b.rank))
      .map((entry) => entry.expId);

    for (const experimentId of armOrder) {
      const experiment = MARS_BENCH_EXPERIMENTS[experimentId];
      let outcome: MarsBenchExecutionOutcome;
      try {
        outcome = await options.executor({
          experiment,
          task,
          repeat,
          seed,
          model: manifest.model,
          budget: manifest.budget_per_task,
        });
      } catch (error) {
        outcome = {
          status: "failed",
          verified: false,
          failure_category: "infra",
          cost_usd: 0,
          input_tokens: 0,
          output_tokens: 0,
          wall_ms: 0,
          turns: 0,
          error_message: error instanceof Error ? error.message : String(error),
        };
      }

      const interventions: HumanIntervention = {
        approvals: outcome.human_interventions?.approvals ?? 0,
        clarifications: outcome.human_interventions?.clarifications ?? 0,
        manual_edits: outcome.human_interventions?.manual_edits ?? 0,
        escalations: outcome.human_interventions?.escalations ?? 0,
        intervention_time_ms:
          outcome.human_interventions?.intervention_time_ms ?? 0,
      };

      const record = MarsBenchTrialRecordSchema.parse({
        schema: MARS_BENCH_TRIAL_SCHEMA,
        experiment_id: experimentId,
        task_id: task.task_id,
        task_version: task.version,
        task_definition_sha256: task.definition_sha256,
        repository_id: task.repository.id,
        snapshot_commit: task.repository.snapshot.commit,
        repeat,
        seed,
        model_id: manifest.model.model_id,
        status: outcome.status,
        verified: outcome.status === "completed" && outcome.verified,
        failure_category:
          outcome.status === "completed" && outcome.verified
            ? "none"
            : outcome.failure_category === "none"
              ? "runtime"
              : outcome.failure_category,
        cost_usd: outcome.cost_usd,
        input_tokens: outcome.input_tokens,
        output_tokens: outcome.output_tokens,
        wall_ms: outcome.wall_ms,
        turns: outcome.turns,
        human_interventions: interventions,
        ...(outcome.error_message
          ? { error_message: outcome.error_message.slice(0, 2000) }
          : {}),
        ...(outcome.transcript_path
          ? { transcript_path: outcome.transcript_path }
          : {}),
      });
      trials.push(record);
    }
  }

  const trialsByExperiment = new Map<
    MarsBenchExperimentId,
    MarsBenchTrialRecord[]
  >();
  for (const expId of manifest.experiments) {
    trialsByExperiment.set(expId, []);
  }
  for (const trial of trials) {
    trialsByExperiment.get(trial.experiment_id)?.push(trial);
  }

  const summaryMap = new Map<MarsBenchExperimentId, ExperimentSummary>();
  const experiments: Record<string, ExperimentSummary> = {};
  for (const expId of manifest.experiments) {
    const summary = summarizeExperiment(
      expId,
      trialsByExperiment.get(expId) ?? [],
      job_seed,
    );
    summaryMap.set(expId, summary);
    experiments[expId] = summary;
  }

  const comparisons = computePairedComparisons(trialsByExperiment, summaryMap);
  const unsuccessful_experiments = trials
    .filter((t) => t.status !== "completed" || !t.verified)
    .map((t) => ({
      experiment_id: t.experiment_id,
      task_id: t.task_id,
      repeat: t.repeat,
      status: t.status,
      failure_category: t.failure_category,
      ...(t.error_message ? { error_message: t.error_message } : {}),
    }));

  const distinctRepos = new Set(manifest.tasks.map((t) => t.repository.id));
  const payload = {
    schema: MARS_BENCH_REPORT_SCHEMA as typeof MARS_BENCH_REPORT_SCHEMA,
    benchmark_id: manifest.benchmark_id,
    simulated: options.mode === "offline",
    created_at: now,
    manifest_sha256,
    job_seed,
    split: manifest.split,
    repeats: manifest.repeats,
    multi_repo: distinctRepos.size >= 2,
    repositories: manifest.repositories,
    model: manifest.model,
    budget_per_task: manifest.budget_per_task,
    max_total_usd: manifest.max_total_usd,
    contamination,
    experiments,
    comparisons,
    unsuccessful_experiments,
    trials,
  };
  const report_sha256 = sha256(canonicalJson(payload));
  const report: MarsBenchReport = { ...payload, report_sha256 };

  if (options.outDir) {
    await mkdir(options.outDir, { recursive: true, mode: 0o700 });
    await Promise.all([
      writeFile(
        join(options.outDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      ),
      writeFile(
        join(options.outDir, "trials.jsonl"),
        `${trials.map((t) => JSON.stringify(t)).join("\n")}\n`,
        { mode: 0o600 },
      ),
      writeFile(
        join(options.outDir, "report.json"),
        `${JSON.stringify(report, null, 2)}\n`,
        { mode: 0o600 },
      ),
      writeFile(
        join(options.outDir, "report.md"),
        renderMarsBenchReport(report),
        { mode: 0o600 },
      ),
    ]);
  }

  return report;
}

/**
 * Deterministic offline executor for verifying the MARS Bench pipeline end-to-end
 * with zero real model calls. Results are always flagged `simulated: true`.
 */
export function createOfflineMarsBenchExecutor(
  seedPrefix = "mars-bench-offline",
): MarsBenchExecutor {
  const passProbability: Record<MarsBenchExperimentId, number> = {
    A: 0.38,
    B: 0.45,
    C: 0.56,
    D: 0.54,
    E: 0.52,
    F: 0.66,
    G: 0.6,
    H: 0.78,
    I: 0.58,
  };
  const costFactor: Record<MarsBenchExperimentId, number> = {
    A: 0.42,
    B: 0.38,
    C: 0.35,
    D: 0.36,
    E: 0.4,
    F: 0.33,
    G: 0.28,
    H: 0.29,
    I: 0.44,
  };

  return async (ctx) => {
    const rng = seededRandom(
      `${seedPrefix}:${ctx.experiment.id}:${ctx.task.task_id}:${ctx.repeat}:${ctx.seed}`,
    );
    const complexityPenalty =
      ctx.task.complexity.level === "heavy"
        ? 0.14
        : ctx.task.complexity.level === "medium"
          ? 0.05
          : 0;
    const prob = Math.max(
      0.05,
      Math.min(0.98, passProbability[ctx.experiment.id] - complexityPenalty),
    );
    const roll = rng();
    const verified = roll < prob;
    const providerFault = !verified && roll > 0.96;
    const cost = Number(
      Math.min(
        ctx.budget.max_usd,
        ctx.budget.max_usd *
          costFactor[ctx.experiment.id] *
          (0.8 + rng() * 0.4),
      ).toFixed(4),
    );
    const turns = Math.max(1, Math.round(3 + rng() * 6));
    const approvals = rng() < (ctx.experiment.id === "H" ? 0.15 : 0.35) ? 1 : 0;
    const clarifications = !verified && rng() < 0.3 ? 1 : 0;
    return {
      status: providerFault ? "provider_error" : "completed",
      verified,
      failure_category: verified
        ? "none"
        : providerFault
          ? "provider_error"
          : roll > 0.85
            ? "test_failure"
            : "wrong_patch",
      cost_usd: cost,
      input_tokens: Math.round(1200 + rng() * 4000),
      output_tokens: Math.round(400 + rng() * 1500),
      wall_ms: Math.round(400 + turns * 180 + rng() * 300),
      turns,
      human_interventions: {
        approvals,
        clarifications,
        manual_edits: 0,
        escalations: providerFault ? 1 : 0,
        intervention_time_ms: (approvals + clarifications) * 2500,
      },
      ...(providerFault
        ? { error_message: "Simulated transient provider error" }
        : {}),
    };
  };
}
