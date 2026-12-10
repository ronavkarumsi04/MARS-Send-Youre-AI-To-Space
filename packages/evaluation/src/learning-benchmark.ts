import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import {
  EXECUTION_PACKAGE_VERSION,
  selectExecutionModel,
} from "@mars/execution";
import type { ModelProviderRegistry } from "@mars/providers";
import { z } from "zod";
import { runEditTrial, type TrialResult } from "./edit-benchmark/arms";
import { MIN_POWERED_TASKS, POWER_DESIGN } from "./edit-benchmark/power";
import { exactSignTest, wilsonInterval } from "./edit-benchmark/stats";
import type { EditBenchmarkTask } from "./edit-benchmark/tasks";
import {
  assertLearningHoldout,
  assertLearningVendorProvenance,
  type LearningSuite,
} from "./learning-suite";
import { servingSeed } from "./serving-arm";

const Arms = ["baseline", "specialist"] as const;
type Arm = (typeof Arms)[number];
const ModelId = z.string().min(1);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const Usd = z.number().finite().nonnegative();
const PositiveInt = z.number().int().positive().safe();

export const LearningPlanSchema = z
  .object({
    schema: z.literal("mars.learning-plan/v1"),
    suite_sha256: Sha,
    seed: z.string().min(1),
    task_preamble: z.string().trim().min(1).max(2000).optional(),
    read_summary_threshold_bytes: PositiveInt.max(24 * 1024).optional(),
    retry_without_edit: z.boolean().optional(),
    require_tool_on_retry: z.boolean().optional(),
    simple_edits: z.boolean().optional(),
    budget_per_task: z
      .object({
        max_tokens: PositiveInt,
        max_usd: Usd,
        max_duration_ms: PositiveInt,
      })
      .strict(),
    max_total_usd: Usd,
    arms: z
      .object({
        baseline: z.object({ model: ModelId }).strict(),
        specialist: z.union([
          z.object({ model: ModelId, lineage_sha256: Sha }).strict(),
          z.object({ model: ModelId, vendor_provenance_sha256: Sha }).strict(),
        ]),
      })
      .strict(),
  })
  .strict();

type Plan = z.infer<typeof LearningPlanSchema>;
type Transport = (url: string, init?: RequestInit) => Promise<Response>;
type Binding = {
  registry: ModelProviderRegistry;
  fetch: Transport;
  env?: Record<string, string | undefined>;
};
type ProviderFailure =
  | "timeout"
  | "rate_limit"
  | "server_error"
  | "other_provider";
type Failure =
  | "budget"
  | "edit_tool"
  | "runtime"
  | "unreadable_patch"
  | "no_patch"
  | "wrong_patch";
type Outcome = Pick<
  TrialResult,
  | "solved"
  | "status"
  | "failure"
  | "verification"
  | "turns"
  | "cost_usd"
  | "wall_ms"
  | "edit_failures"
  | "transcript"
> & {
  category: Failure | null;
  provider_failure: ProviderFailure | null;
  http_errors: Partial<Record<ProviderFailure, number>>;
};

function failureCategory(
  trial: TrialResult,
  task: EditBenchmarkTask,
): Failure | null {
  if (trial.solved) return null;
  if (trial.verification.unreadable) return "unreadable_patch";
  if (
    trial.failure === "budget_exhausted" ||
    trial.failure === "deadline_exceeded"
  )
    return "budget";
  if (trial.edit_failures > 0) return "edit_tool";
  if (trial.status !== "completed") return "runtime";
  return trial.verification.changed.length ||
    trial.verification.missing.some((path) => task.before.has(path)) ||
    [...task.before.keys()].some(
      (path) =>
        !task.after.has(path) && !trial.verification.unexpected.includes(path),
    )
    ? "wrong_patch"
    : "no_patch";
}

function statusCategory(status: number): ProviderFailure {
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server_error";
  return "other_provider";
}

function nearestRank(sorted: number[], q: number) {
  return sorted[Math.ceil(q * sorted.length) - 1] ?? null;
}

function summarize(outcomes: Outcome[]) {
  const eligible = outcomes.filter((item) => item.provider_failure === null);
  const solved = eligible.filter((item) => item.solved);
  const provider_errors = {
    timeout: 0,
    rate_limit: 0,
    server_error: 0,
    other_provider: 0,
  };
  const http_errors = { ...provider_errors };
  const failures: Partial<Record<Failure, number>> = {};
  for (const item of outcomes) {
    if (item.provider_failure) provider_errors[item.provider_failure]++;
    if (item.category)
      failures[item.category] = (failures[item.category] ?? 0) + 1;
    for (const key of Object.keys(http_errors) as ProviderFailure[])
      http_errors[key] += item.http_errors[key] ?? 0;
  }
  const durations = solved.map((item) => item.wall_ms).sort((a, b) => a - b);
  const metered_cost_usd = outcomes.reduce(
    (sum, item) => sum + item.cost_usd,
    0,
  );
  return {
    attempted: outcomes.length,
    eligible: eligible.length,
    solved: solved.length,
    solve_rate: eligible.length ? solved.length / eligible.length : null,
    wilson_95: eligible.length
      ? wilsonInterval(solved.length, eligible.length)
      : null,
    provider_errors,
    http_errors,
    failures,
    metered_cost_usd,
    metered_cost_per_verified_solve_usd: solved.length
      ? metered_cost_usd / solved.length
      : null,
    median_time_to_verified_patch_ms:
      durations.length % 2
        ? nearestRank(durations, 0.5)
        : durations.length
          ? ((durations[durations.length / 2 - 1] ?? 0) +
              (durations[durations.length / 2] ?? 0)) /
            2
          : null,
    p90_time_to_verified_patch_ms: nearestRank(durations, 0.9),
  };
}

// Bonferroni difference of marginal 97.5% Wilson intervals for the two
// discordance probabilities; useful even when all observed pairs are ties.
function pairedInterval(wins: number, losses: number, n: number) {
  const interval = (count: number) => {
    const z = 2.2414027276;
    const p = count / n;
    const denominator = 1 + (z * z) / n;
    const center = (p + (z * z) / (2 * n)) / denominator;
    const half =
      (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
    return {
      lower: Math.max(0, center - half),
      upper: Math.min(1, center + half),
    };
  };
  const win = interval(wins);
  const loss = interval(losses);
  return { lower: win.lower - loss.upper, upper: win.upper - loss.lower };
}

type Pair = Record<Arm, Outcome>;
type PairedResult = Record<Arm, Pick<Outcome, "solved" | "provider_failure">>;

type PairRow = {
  task_id: string;
  route: string;
  seed: number;
  arm_order: readonly Arm[];
  outcomes: Pair;
};

async function readCheckpoint(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function writeCheckpoint(path: string, contents: string) {
  const scratch = `${path}.${randomUUID()}.tmp`;
  await writeFile(scratch, contents, { mode: 0o600, flag: "wx" });
  await rename(scratch, path);
}

function paired(pairs: PairedResult[]) {
  const complete = pairs.filter(
    ({ baseline, specialist }) =>
      !baseline.provider_failure && !specialist.provider_failure,
  );
  const wins = complete.filter(
    ({ baseline, specialist }) => !baseline.solved && specialist.solved,
  ).length;
  const losses = complete.filter(
    ({ baseline, specialist }) => baseline.solved && !specialist.solved,
  ).length;
  const n = complete.length;
  return {
    pairs: n,
    excluded_provider_pairs: pairs.length - n,
    wins,
    losses,
    ties: n - wins - losses,
    difference: n ? (wins - losses) / n : null,
    ci_95: n ? pairedInterval(wins, losses, n) : null,
    sign_test_p_two_sided: n ? exactSignTest(wins, losses).p_two_sided : null,
    underpowered: n < MIN_POWERED_TASKS,
  };
}

export function learningRouteEvidence(
  mode: "live" | "offline",
  group: PairedResult[],
  vendorProvenance = false,
) {
  const evidence = paired(group);
  const reason =
    mode === "offline"
      ? "simulated"
      : evidence.underpowered
        ? "insufficient_complete_pairs"
        : evidence.excluded_provider_pairs
          ? "incomplete_provider_coverage"
          : vendorProvenance
            ? "vendor_lineage_unverified"
            : evidence.wins <= evidence.losses ||
                (evidence.sign_test_p_two_sided ?? 1) >= POWER_DESIGN.alpha
              ? "positive_lift_not_established"
              : "positive_lift_candidate_for_review";
  return {
    recommendation:
      reason === "positive_lift_candidate_for_review"
        ? ("review_specialist" as const)
        : ("stay_on_base" as const),
    reason,
    ...evidence,
  };
}

export type LearningReport = Awaited<ReturnType<typeof runLearningBenchmark>>;

export async function runLearningBenchmark(
  options: {
    plan: unknown;
    suite: LearningSuite;
    outDir: string;
  } & (
    | ({
        mode: "live";
        binding: Binding;
        resume?: boolean;
      } & (
        | { lineage: string; vendorProvenance?: never }
        | { vendorProvenance: string; lineage?: never }
      ))
    | { mode: "offline"; bindings: Record<Arm, Binding> }
  ),
) {
  const plan: Plan = LearningPlanSchema.parse(options.plan);
  if (plan.simple_edits && plan.require_tool_on_retry)
    throw new Error("Simple edits must allow a prose reply on retry.");
  const { suite } = options;
  if (plan.suite_sha256 !== suite.sha256)
    throw new Error("Held-out suite digest mismatch.");
  const count = suite.tasks.length * 2;
  if (count * plan.budget_per_task.max_usd > plan.max_total_usd + 1e-12)
    throw new Error("Matched trial budgets exceed the total USD cap.");
  if (options.mode === "live") {
    if (
      options.lineage !== undefined &&
      "lineage_sha256" in plan.arms.specialist
    ) {
      assertLearningHoldout(
        suite,
        options.lineage,
        plan.arms.specialist.lineage_sha256,
      );
    } else if (
      !(
        options.vendorProvenance !== undefined &&
        "vendor_provenance_sha256" in plan.arms.specialist
      )
    )
      throw new Error(
        "Live evidence must match the provenance digest field in the plan.",
      );
    if (plan.arms.baseline.model === plan.arms.specialist.model)
      throw new Error("Live arms must select distinct models.");
  }
  const bindingFor = (arm: Arm) =>
    options.mode === "live" ? options.binding : options.bindings[arm];
  const [baseline, specialist] = Arms.map((arm) =>
    selectExecutionModel(bindingFor(arm).registry, plan.arms[arm].model, true),
  ) as [
    ReturnType<typeof selectExecutionModel>,
    ReturnType<typeof selectExecutionModel>,
  ];
  if (
    plan.require_tool_on_retry &&
    (!plan.retry_without_edit ||
      Arms.some(
        (arm) =>
          bindingFor(arm).registry.getProvider(
            arm === "baseline" ? baseline.providerId : specialist.providerId,
          )?.kind !== "openai-compatible",
      ))
  )
    throw new Error(
      "Required retry tools need retry_without_edit and OpenAI-compatible providers.",
    );
  if (
    options.mode === "live" &&
    (baseline.model === specialist.model ||
      baseline.providerId !== specialist.providerId ||
      canonicalJson(baseline.capabilities) !==
        canonicalJson(specialist.capabilities) ||
      baseline.requestTimeoutMs !== specialist.requestTimeoutMs ||
      baseline.maxOutputTokens !== specialist.maxOutputTokens)
  )
    throw new Error(
      "Live models must name different served checkpoints under the same provider, capabilities, timeout and output cap.",
    );
  const vendorProvenance =
    options.mode === "live" &&
    options.vendorProvenance !== undefined &&
    "vendor_provenance_sha256" in plan.arms.specialist
      ? assertLearningVendorProvenance(
          suite,
          options.vendorProvenance,
          plan.arms.specialist.vendor_provenance_sha256,
          { baseline: baseline.model, specialist: specialist.model },
        )
      : undefined;

  const { outDir } = options;
  const resume = options.mode === "live" && options.resume;
  if (
    resume &&
    (plan.max_total_usd !== 0 ||
      [baseline, specialist].some(
        ({ pricing }) =>
          !pricing.free ||
          (pricing.inputPerMTokUsd ?? 0) !== 0 ||
          (pricing.outputPerMTokUsd ?? 0) !== 0,
      ))
  )
    throw new Error(
      "Resumable learning runs require free arms and a zero total USD cap.",
    );
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const transcriptRoot = join(outDir, "transcripts");
  const workRoot = join(outDir, "work");
  const checkpointRoot = join(outDir, "checkpoints");
  const identityPath = join(checkpointRoot, "identity");
  const identity = resume
    ? sha256(
        canonicalJson({
          plan,
          baseline,
          specialist,
          provider: bindingFor("baseline").registry.getProvider(
            baseline.providerId,
          ),
          runtime: EXECUTION_PACKAGE_VERSION,
        }),
      )
    : undefined;
  const previous = resume ? await readCheckpoint(identityPath) : undefined;
  if (previous !== undefined && previous !== identity)
    throw new Error(
      "Learning resume configuration does not match the saved run.",
    );
  if (identity !== undefined) {
    if (previous === undefined) {
      const exists = await lstat(transcriptRoot).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
      if (exists)
        throw new Error(
          "Use a fresh benchmark output directory; transcripts already exist.",
        );
      await mkdir(checkpointRoot, { recursive: true, mode: 0o700 });
      await writeCheckpoint(identityPath, identity);
    } else {
      await rm(workRoot, { recursive: true, force: true });
    }
    await mkdir(transcriptRoot, { recursive: true, mode: 0o700 });
  } else {
    try {
      await mkdir(transcriptRoot, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(
        "Use a fresh benchmark output directory; transcripts already exist.",
      );
    }
  }
  const jobSeed = sha256(canonicalJson([plan.schema, suite.sha256, plan.seed]));
  const matches = [...suite.tasks]
    .map(({ task, pin }) => ({
      task,
      pin,
      order: sha256(canonicalJson([jobSeed, pin.task_id])),
    }))
    .sort((left, right) => left.order.localeCompare(right.order));
  const rows: PairRow[] = [];
  for (const { task, pin, order } of matches) {
    const seed = servingSeed(order);
    const orderOfArms =
      Number.parseInt(order.slice(-1), 16) % 2 ? [...Arms].reverse() : Arms;
    const route = `${pin.domain}:worker:${pin.complexity}`;
    const checkpoint = join(checkpointRoot, `${order}.json`);
    const saved = resume ? await readCheckpoint(checkpoint) : undefined;
    if (saved !== undefined) {
      const row = JSON.parse(saved) as PairRow;
      if (
        row.task_id !== pin.task_id ||
        row.route !== route ||
        row.seed !== seed ||
        canonicalJson(row.arm_order) !== canonicalJson(orderOfArms)
      )
        throw new Error(`Invalid learning checkpoint for ${pin.task_id}.`);
      rows.push(row);
      continue;
    }
    const outcomes = {} as Pair;
    for (const arm of orderOfArms) {
      const binding = bindingFor(arm);
      let lastStatus: number | undefined;
      const http_errors: Outcome["http_errors"] = {};
      const request = plan.simple_edits
        ? task.instruction.replace(
            ` Limit the change to ${pin.paths.join(", ")}.`,
            "",
          )
        : task.instruction;
      const instruction = plan.task_preamble
        ? `${plan.task_preamble}\n\n${request}`
        : request;
      const result = await runEditTrial({
        arm: plan.simple_edits ? "mars:replace" : "mars:apply_patch",
        task: { ...task, instruction },
        repeat: 0,
        registry: binding.registry,
        modelId: plan.arms[arm].model,
        seed,
        budget: plan.budget_per_task,
        ...(plan.read_summary_threshold_bytes === undefined
          ? {}
          : {
              readSummary: {
                thresholdBytes: plan.read_summary_threshold_bytes,
              },
            }),
        ...(plan.retry_without_edit ? { retryWithoutEdit: true } : {}),
        ...(plan.require_tool_on_retry ? { requireToolOnRetry: true } : {}),
        ...(plan.simple_edits ? { simpleEdits: true } : {}),
        ...(binding.env ? { env: binding.env } : {}),
        workRoot,
        transcriptRoot: join(transcriptRoot, arm),
        async fetch(url, init) {
          lastStatus = undefined;
          const response = await binding.fetch(url, init);
          lastStatus = response.status;
          if (!response.ok) {
            const key = statusCategory(response.status);
            http_errors[key] = (http_errors[key] ?? 0) + 1;
          }
          return response;
        },
      });
      const provider_failure =
        result.failure === "provider_timeout"
          ? "timeout"
          : result.failure === "provider_error"
            ? lastStatus !== undefined && lastStatus >= 400
              ? statusCategory(lastStatus)
              : "other_provider"
            : null;
      outcomes[arm] = {
        solved: result.solved && !provider_failure,
        failure: result.failure,
        status: result.status,
        verification: result.verification,
        turns: result.turns,
        cost_usd: result.cost_usd,
        wall_ms:
          options.mode === "offline" ? 100 * result.turns : result.wall_ms,
        edit_failures: result.edit_failures,
        transcript: result.transcript
          ? join("transcripts", arm, result.transcript)
          : null,
        category: provider_failure ? null : failureCategory(result, task),
        provider_failure,
        http_errors,
      };
    }
    const row = {
      task_id: pin.task_id,
      route,
      seed,
      arm_order: orderOfArms,
      outcomes,
    };
    if (resume) await writeCheckpoint(checkpoint, JSON.stringify(row));
    rows.push(row);
  }
  const routes = new Map<string, Pair[]>();
  for (const row of rows) {
    const group = routes.get(row.route) ?? [];
    group.push(row.outcomes);
    routes.set(row.route, group);
  }
  return {
    schema: "mars.learning-report/v1",
    simulated: options.mode === "offline",
    ...(vendorProvenance ? { vendor_provenance: vendorProvenance } : {}),
    plan,
    job_seed: jobSeed,
    models: { baseline, specialist },
    policy: {
      runtime: "mars",
      runtime_revision: EXECUTION_PACKAGE_VERSION,
      edit_format: plan.simple_edits ? "replace" : "apply_patch",
      execute: false,
      check: "exact-pinned-tree",
      repeats: 1,
    },
    suite: {
      ...suite.manifest,
      sha256: suite.sha256,
      split_sha256: suite.guard.split().sha256,
    },
    power: {
      ...POWER_DESIGN,
      minimum_complete_pairs: MIN_POWERED_TASKS,
      detectable_lift: 0.16,
      planned_underpowered: suite.tasks.length < MIN_POWERED_TASKS,
    },
    arms: {
      baseline: summarize(rows.map(({ outcomes }) => outcomes.baseline)),
      specialist: summarize(rows.map(({ outcomes }) => outcomes.specialist)),
    },
    paired: paired(rows.map(({ outcomes }) => outcomes)),
    routing: [...routes]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([route, group]) => ({
        route,
        ...learningRouteEvidence(
          options.mode,
          group,
          vendorProvenance !== undefined,
        ),
      })),
    tasks: rows,
  };
}
