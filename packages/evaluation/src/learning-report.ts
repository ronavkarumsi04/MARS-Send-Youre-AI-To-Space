import type { LearningReport } from "./learning-benchmark";

const pct = (value: number | null) =>
  value === null ? "—" : `${(100 * value).toFixed(1)}%`;
const value = (n: number | null) =>
  n === null ? "—" : String(Number(n.toPrecision(5)));
const ci = (range: { lower: number; upper: number } | null) =>
  range ? `[${pct(range.lower)}, ${pct(range.upper)}]` : "—";

export function renderLearningReport(report: LearningReport): string {
  const { paired, power } = report;
  return [
    "# MARS Bench: OVAL-1 learning report",
    "",
    "Baseline vs. specialist learning benchmark.",
    ...(report.simulated
      ? [
          "",
          "**SIMULATED — zero real model calls. Not quality, cost, or latency evidence.**",
        ]
      : []),
    ...(report.vendor_provenance
      ? [
          "",
          "**STOCK CHECKPOINT COMPARISON — model release dates precede the fixes, but vendor training lineage and remote weights are not attested. Not evidence of MARS training or route promotion.**",
        ]
      : []),
    "",
    `Suite: \`${report.suite.split_id}\` (\`${report.suite.sha256}\`). Run seed: \`${report.job_seed}\`.`,
    "",
    `Planning target: ${power.minimum_complete_pairs} complete task pairs (80% power at a 16 percentage point lift under the assumed paired sign-test model). Planned tasks: ${report.suite.tasks.length}. Repeats per task: ${report.policy.repeats}. Complete pairs: ${paired.pairs}. **${paired.underpowered ? "Underpowered: exploratory only." : "Meets planned complete-pair count."}**`,
    "",
    "A task passes on a strict majority of verified repeats. Mixed results are unstable. A terminal provider failure excludes the task for that arm and the pair from paired and routing analysis. Repeats never increase the independent task count.",
    "",
    "| Arm | Passed / complete tasks | Task pass rate (Wilson 95% CI) | Unstable tasks |",
    "| --- | ---: | ---: | ---: |",
    ...Object.entries(report.arms).map(
      ([arm, { tasks }]) =>
        `| ${arm} | ${tasks.passed} / ${tasks.complete} | ${pct(tasks.pass_rate)} ${ci(tasks.wilson_95)} | ${tasks.unstable} |`,
    ),
    "",
    "| Arm | Verified / eligible attempts | Solve rate | Total metered USD | Metered USD / verified solve | Total ms | Median / p90 ms to verified patch |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(report.arms).map(
      ([arm, stats]) =>
        `| ${arm} | ${stats.solved} / ${stats.eligible} | ${pct(stats.solve_rate)} | ${value(stats.metered_cost_usd)} | ${value(stats.metered_cost_per_verified_solve_usd)} | ${value(stats.total_wall_ms)} | ${value(stats.median_time_to_verified_patch_ms)} / ${value(stats.p90_time_to_verified_patch_ms)} |`,
    ),
    "",
    `Paired difference (specialist − baseline): ${pct(paired.difference)} (approx. 95% CI ${ci(paired.ci_95)}, exact sign-test p = ${value(paired.sign_test_p_two_sided)}); ${paired.wins} wins, ${paired.losses} losses, ${paired.ties} ties; ${paired.excluded_provider_pairs} pairs excluded for provider failures.`,
    "",
    "## Failure and provider accounting",
    "",
    "An eligible trial is solved if the final tree verifies, even if the runtime fails or pauses afterward. The task table shows those runtime outcomes beside the verified patch.",
    "",
    "The solve-rate denominator excludes terminal provider failures. Transient HTTP errors (including recovered retries) are counted separately in JSON. Total time and metered cost include successful and unsuccessful attempts. Costs use runtime token counts (which may include estimates), excluding charges missing from the ledger and hosting costs. Median and p90 cover inference through the exact-tree check for solves only.",
    "",
    "| Arm | Attempts | Timeout | Rate limit | Server | Other provider | Other failures |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ...Object.entries(report.arms).map(
      ([arm, stats]) =>
        `| ${arm} | ${stats.attempted} | ${stats.provider_errors.timeout} | ${stats.provider_errors.rate_limit} | ${stats.provider_errors.server_error} | ${stats.provider_errors.other_provider} | ${
          Object.entries(stats.failures)
            .map(([category, count]) => `${category}: ${count}`)
            .join(", ") || "—"
        } |`,
    ),
    "",
    "| Task | Baseline | Specialist |",
    "| --- | --- | --- |",
    ...report.tasks.map(({ task_id, repeat, outcomes }) => {
      const outcome = (result: typeof outcomes.baseline) => {
        if (result.solved)
          return result.status === "completed"
            ? "verified"
            : `verified (${result.failure ?? result.status})`;
        return result.provider_failure
          ? `provider: ${result.provider_failure}`
          : (result.category ?? "unsolved");
      };
      const label =
        report.policy.repeats > 1
          ? `${task_id} (repeat ${repeat + 1})`
          : task_id;
      return `| ${label} | ${outcome(outcomes.baseline)} | ${outcome(outcomes.specialist)} |`;
    }),
    "",
    "## Routing recommendations (not production routing decisions)",
    "",
    "| Route (domain:role:complexity) | Complete pairs | Paired lift (95% CI) | Exact sign-test p (two-sided) | Recommendation | Reason |",
    "| --- | ---: | ---: | ---: | --- | --- |",
    ...report.routing.map(
      (row) =>
        `| ${row.route} | ${row.pairs} | ${pct(row.difference)} ${ci(row.ci_95)} | ${row.sign_test_p_two_sided ?? "—"} | ${row.recommendation} | ${row.reason} |`,
    ),
    "",
    "Untested routes stay on base. Review recommendations are exploratory by route and do not substitute for the registry's promotion gates.",
    "",
  ].join("\n");
}
