import {
  bootstrapRatio,
  exactSignTest,
  holmAdjust,
  type RatioInterval,
  wilsonInterval,
} from "../edit-benchmark/stats";
import {
  MARS_BENCH_DEFAULT_COMPARISONS,
  MARS_BENCH_EXPERIMENTS,
  type MarsBenchExperimentId,
} from "./configs";
import {
  type MarsBenchFailureCategory,
  type MarsBenchTrialRecord,
  totalHumanInterventions,
} from "./schemas";

export interface ConfidenceInterval {
  lower: number;
  upper: number;
}

export interface RepositoryBreakdown {
  repository_id: string;
  tasks: number;
  verified_tasks: number;
  pass_rate: number | null;
  wilson_95: ConfidenceInterval | null;
  total_cost_usd: number;
  cost_per_verified_completion_usd: number | null;
}

export interface HumanInterventionSummary {
  total_interventions: number;
  mean_per_trial: number;
  approvals: number;
  clarifications: number;
  manual_edits: number;
  escalations: number;
  total_intervention_time_ms: number;
  autonomous_completions: number;
  autonomous_rate: number | null;
  autonomous_wilson_95: ConfidenceInterval | null;
}

export interface ExperimentSummary {
  experiment_id: MarsBenchExperimentId;
  label: string;
  agent_kind: "baseline" | "mars" | "competing";
  attempted_trials: number;
  completed_trials: number;
  unsuccessful_trials: number;
  verified_trials: number;
  trial_solve_rate: number | null;
  trial_wilson_95: ConfidenceInterval | null;
  tasks_total: number;
  tasks_passed: number;
  tasks_unstable: number;
  task_pass_rate: number | null;
  task_wilson_95: ConfidenceInterval | null;
  total_cost_usd: number;
  cost_per_verified_completion: RatioInterval;
  total_tokens: number;
  median_verified_wall_ms: number | null;
  p90_verified_wall_ms: number | null;
  human_interventions: HumanInterventionSummary;
  failures: Partial<Record<MarsBenchFailureCategory, number>>;
  by_repository: RepositoryBreakdown[];
}

export interface ExperimentComparison {
  candidate: MarsBenchExperimentId;
  baseline: MarsBenchExperimentId;
  hypothesis: string;
  paired_tasks: number;
  wins: number;
  losses: number;
  ties: number;
  lift: number | null;
  lift_ci_95: ConfidenceInterval | null;
  sign_test_p_two_sided: number | null;
  holm_adjusted_p: number | null;
  cost_per_verified_delta_usd: number | null;
  mean_intervention_delta: number;
}

function nearestRank(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(q * sorted.length) - 1),
  );
  return sorted[idx] ?? null;
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length % 2 === 1) return sorted[(sorted.length - 1) / 2] ?? null;
  const mid = sorted.length / 2;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

// Bonferroni difference of marginal 97.5% Wilson intervals for paired discordance.
function pairedDiffCi95(
  wins: number,
  losses: number,
  n: number,
): ConfidenceInterval | null {
  if (n <= 0) return null;
  const margin = (count: number) => {
    const z = 2.2414027276;
    const p = count / n;
    const denom = 1 + (z * z) / n;
    const center = (p + (z * z) / (2 * n)) / denom;
    const half =
      (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
    return {
      lower: Math.max(0, center - half),
      upper: Math.min(1, center + half),
    };
  };
  const win = margin(wins);
  const loss = margin(losses);
  return { lower: win.lower - loss.upper, upper: win.upper - loss.lower };
}

function groupByTask(
  trials: readonly MarsBenchTrialRecord[],
): Map<string, MarsBenchTrialRecord[]> {
  const map = new Map<string, MarsBenchTrialRecord[]>();
  for (const trial of trials) {
    const list = map.get(trial.task_id) ?? [];
    list.push(trial);
    map.set(trial.task_id, list);
  }
  return map;
}

function taskPassed(rows: readonly MarsBenchTrialRecord[]): {
  passed: boolean;
  unstable: boolean;
} {
  const passes = rows.filter((r) => r.verified).length;
  return {
    passed: passes * 2 > rows.length,
    unstable: passes > 0 && passes < rows.length,
  };
}

export function summarizeExperiment(
  experimentId: MarsBenchExperimentId,
  trials: readonly MarsBenchTrialRecord[],
  seed: string,
): ExperimentSummary {
  const config = MARS_BENCH_EXPERIMENTS[experimentId];
  const byTask = groupByTask(trials);
  let tasksPassed = 0;
  let tasksUnstable = 0;

  const taskCostUnits: Array<{ numerator: number; denominator: number }> = [];
  for (const [, rows] of [...byTask.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const vote = taskPassed(rows);
    if (vote.passed) tasksPassed++;
    if (vote.unstable) tasksUnstable++;
    taskCostUnits.push({
      numerator: rows.reduce((sum, r) => sum + r.cost_usd, 0),
      denominator: rows.filter((r) => r.verified).length,
    });
  }

  const completedTrials = trials.filter((t) => t.status === "completed").length;
  const unsuccessfulTrials = trials.length - completedTrials;
  const verifiedTrials = trials.filter((t) => t.verified);
  const totalCost = trials.reduce((sum, t) => sum + t.cost_usd, 0);
  const totalTokens = trials.reduce(
    (sum, t) => sum + t.input_tokens + t.output_tokens,
    0,
  );
  const verifiedWalls = verifiedTrials
    .map((t) => t.wall_ms)
    .sort((a, b) => a - b);

  const failures: Partial<Record<MarsBenchFailureCategory, number>> = {};
  let approvals = 0;
  let clarifications = 0;
  let manualEdits = 0;
  let escalations = 0;
  let interventionTimeMs = 0;
  let autonomousCompletions = 0;

  for (const t of trials) {
    if (t.failure_category !== "none") {
      failures[t.failure_category] = (failures[t.failure_category] ?? 0) + 1;
    }
    approvals += t.human_interventions.approvals;
    clarifications += t.human_interventions.clarifications;
    manualEdits += t.human_interventions.manual_edits;
    escalations += t.human_interventions.escalations;
    interventionTimeMs += t.human_interventions.intervention_time_ms;
    if (t.verified && totalHumanInterventions(t.human_interventions) === 0) {
      autonomousCompletions++;
    }
  }
  const totalInterventions =
    approvals + clarifications + manualEdits + escalations;

  // Per-repository breakdown
  const repoMap = new Map<string, MarsBenchTrialRecord[]>();
  for (const t of trials) {
    const list = repoMap.get(t.repository_id) ?? [];
    list.push(t);
    repoMap.set(t.repository_id, list);
  }
  const byRepository: RepositoryBreakdown[] = [...repoMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([repoId, repoTrials]) => {
      const repoTasks = groupByTask(repoTrials);
      let repoPassed = 0;
      for (const rows of repoTasks.values()) {
        if (taskPassed(rows).passed) repoPassed++;
      }
      const repoCost = repoTrials.reduce((s, r) => s + r.cost_usd, 0);
      const repoVerifiedTrials = repoTrials.filter((r) => r.verified).length;
      const nTasks = repoTasks.size;
      return {
        repository_id: repoId,
        tasks: nTasks,
        verified_tasks: repoPassed,
        pass_rate: nTasks > 0 ? repoPassed / nTasks : null,
        wilson_95: nTasks > 0 ? wilsonInterval(repoPassed, nTasks) : null,
        total_cost_usd: repoCost,
        cost_per_verified_completion_usd:
          repoVerifiedTrials > 0 ? repoCost / repoVerifiedTrials : null,
      };
    });

  const tasksTotal = byTask.size;
  return {
    experiment_id: experimentId,
    label: config.label,
    agent_kind: config.agent_kind,
    attempted_trials: trials.length,
    completed_trials: completedTrials,
    unsuccessful_trials: unsuccessfulTrials,
    verified_trials: verifiedTrials.length,
    trial_solve_rate:
      trials.length > 0 ? verifiedTrials.length / trials.length : null,
    trial_wilson_95:
      trials.length > 0 && trials.length === tasksTotal
        ? wilsonInterval(verifiedTrials.length, trials.length)
        : null,
    tasks_total: tasksTotal,
    tasks_passed: tasksPassed,
    tasks_unstable: tasksUnstable,
    task_pass_rate: tasksTotal > 0 ? tasksPassed / tasksTotal : null,
    task_wilson_95:
      tasksTotal > 0 ? wilsonInterval(tasksPassed, tasksTotal) : null,
    total_cost_usd: totalCost,
    cost_per_verified_completion: bootstrapRatio(taskCostUnits, {
      seed: `${seed}:${experimentId}:cost`,
    }),
    total_tokens: totalTokens,
    median_verified_wall_ms: median(verifiedWalls),
    p90_verified_wall_ms: nearestRank(verifiedWalls, 0.9),
    human_interventions: {
      total_interventions: totalInterventions,
      mean_per_trial:
        trials.length > 0 ? totalInterventions / trials.length : 0,
      approvals,
      clarifications,
      manual_edits: manualEdits,
      escalations,
      total_intervention_time_ms: interventionTimeMs,
      autonomous_completions: autonomousCompletions,
      autonomous_rate:
        trials.length > 0 ? autonomousCompletions / trials.length : null,
      autonomous_wilson_95:
        trials.length > 0
          ? wilsonInterval(autonomousCompletions, trials.length)
          : null,
    },
    failures,
    by_repository: byRepository,
  };
}

export function computePairedComparisons(
  trialsByExperiment: ReadonlyMap<
    MarsBenchExperimentId,
    readonly MarsBenchTrialRecord[]
  >,
  summaries: ReadonlyMap<MarsBenchExperimentId, ExperimentSummary>,
  customPairs?: ReadonlyArray<{
    candidate: MarsBenchExperimentId;
    baseline: MarsBenchExperimentId;
    hypothesis: string;
  }>,
): ExperimentComparison[] {
  const pairs = (customPairs ?? MARS_BENCH_DEFAULT_COMPARISONS).filter(
    ({ candidate, baseline }) =>
      trialsByExperiment.has(candidate) && trialsByExperiment.has(baseline),
  );

  const raw = pairs.map(({ candidate, baseline, hypothesis }) => {
    const candTasks = groupByTask(trialsByExperiment.get(candidate) ?? []);
    const baseTasks = groupByTask(trialsByExperiment.get(baseline) ?? []);
    const commonIds = [...candTasks.keys()]
      .filter((id) => baseTasks.has(id))
      .sort();

    let wins = 0;
    let losses = 0;
    let ties = 0;
    for (const id of commonIds) {
      const cPass = taskPassed(candTasks.get(id) ?? []).passed;
      const bPass = taskPassed(baseTasks.get(id) ?? []).passed;
      if (cPass && !bPass) wins++;
      else if (!cPass && bPass) losses++;
      else ties++;
    }
    const n = commonIds.length;
    const candSummary = summaries.get(candidate);
    const baseSummary = summaries.get(baseline);
    const candCost = candSummary?.cost_per_verified_completion.estimate ?? null;
    const baseCost = baseSummary?.cost_per_verified_completion.estimate ?? null;

    return {
      candidate,
      baseline,
      hypothesis,
      paired_tasks: n,
      wins,
      losses,
      ties,
      lift: n > 0 ? (wins - losses) / n : null,
      lift_ci_95: pairedDiffCi95(wins, losses, n),
      sign_test_p_two_sided:
        n > 0 ? exactSignTest(wins, losses).p_two_sided : null,
      holm_adjusted_p: null as number | null,
      cost_per_verified_delta_usd:
        candCost !== null && baseCost !== null ? candCost - baseCost : null,
      mean_intervention_delta:
        (candSummary?.human_interventions.mean_per_trial ?? 0) -
        (baseSummary?.human_interventions.mean_per_trial ?? 0),
    };
  });

  const validIndices: number[] = [];
  const pValues: number[] = [];
  raw.forEach((row, idx) => {
    if (row.sign_test_p_two_sided !== null) {
      validIndices.push(idx);
      pValues.push(row.sign_test_p_two_sided);
    }
  });
  const adjusted = holmAdjust(pValues);
  validIndices.forEach((idx, pos) => {
    const row = raw[idx];
    if (row) row.holm_adjusted_p = adjusted[pos] ?? null;
  });

  return raw;
}
