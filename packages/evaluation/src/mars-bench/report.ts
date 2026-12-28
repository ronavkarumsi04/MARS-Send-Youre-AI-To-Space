import type { MarsBenchReport } from "./runner";

const pct = (value: number | null) =>
  value === null ? "—" : `${(100 * value).toFixed(1)}%`;
const usd = (value: number | null) =>
  value === null ? "—" : `$${value.toFixed(4)}`;
const num = (value: number | null, digits = 3) =>
  value === null ? "—" : value.toFixed(digits);
const ciPct = (range: { lower: number; upper: number } | null) =>
  range ? `[${pct(range.lower)}, ${pct(range.upper)}]` : "—";
const ciUsd = (range: { low: number | null; high: number | null }) =>
  range.low !== null && range.high !== null
    ? `[${usd(range.low)}, ${usd(range.high)}]`
    : "—";

export function renderMarsBenchReport(report: MarsBenchReport): string {
  const summaries = Object.values(report.experiments);
  const lines: string[] = [
    `# MARS Bench Report — ${report.benchmark_id}`,
    ...(report.simulated
      ? [
          "",
          "**SIMULATED — zero real model calls. Pipeline verification only; not real quality, cost, or latency evidence.**",
        ]
      : []),
    "",
    `- **Manifest SHA-256**: \`${report.manifest_sha256}\``,
    `- **Report SHA-256**: \`${report.report_sha256}\``,
    `- **Job Seed**: \`${report.job_seed}\``,
    `- **Split**: \`${report.split}\` (unseen tasks; contamination guard: ${report.contamination.clean ? "CLEAN" : "FAILED"})`,
    `- **Multi-repository**: ${report.multi_repo ? "yes" : "no"} (${report.repositories.map((r) => `${r.id}@${r.commit.slice(0, 8)}`).join(", ")})`,
    `- **Matched Model**: \`${report.model.model_id}\` (provider: \`${report.model.provider_id}\`, temperature: ${report.model.temperature}, max_output_tokens: ${report.model.max_output_tokens})`,
    `- **Matched Budget / Task**: $${report.budget_per_task.max_usd} USD, ${report.budget_per_task.max_tokens} tokens, ${report.budget_per_task.max_duration_ms} ms (total cap: $${report.max_total_usd}, repeats: ${report.repeats})`,
    "",
    "## Experiment Results (A–I)",
    "",
    "| Exp | Configuration | Passed / Tasks | Task Pass Rate (Wilson 95% CI) | Cost / Verified Completion (Bootstrap 95% CI) | Autonomous Rate | Mean Human Interventions | Unsuccessful Trials |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...summaries.map(
      (s) =>
        `| ${s.experiment_id} | ${s.label} | ${s.tasks_passed} / ${s.tasks_total} | ${pct(s.task_pass_rate)} ${ciPct(s.task_wilson_95)} | ${usd(s.cost_per_verified_completion.estimate)} ${ciUsd(s.cost_per_verified_completion)} | ${pct(s.human_interventions.autonomous_rate)} | ${num(s.human_interventions.mean_per_trial, 2)} | ${s.unsuccessful_trials} |`,
    ),
    "",
    "## Multi-Repository Breakdown",
    "",
    "| Exp | Repository | Passed / Tasks | Pass Rate (Wilson 95% CI) | Cost / Verified Completion |",
    "| --- | --- | ---: | ---: | ---: |",
    ...summaries.flatMap((s) =>
      s.by_repository.map(
        (r) =>
          `| ${s.experiment_id} | ${r.repository_id} | ${r.verified_tasks} / ${r.tasks} | ${pct(r.pass_rate)} ${ciPct(r.wilson_95)} | ${usd(r.cost_per_verified_completion_usd)} |`,
      ),
    ),
  ];

  if (report.comparisons.length > 0) {
    lines.push(
      "",
      "## Subsystem Ablation & Paired Comparisons",
      "",
      "| Comparison | Hypothesis | Pairs | W / L / T | Lift (95% CI) | Sign-Test p | Holm p | Cost/Verified Delta | Intervention Delta |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...report.comparisons.map(
        (c) =>
          `| ${c.candidate} vs ${c.baseline} | ${c.hypothesis} | ${c.paired_tasks} | ${c.wins} / ${c.losses} / ${c.ties} | ${pct(c.lift)} ${ciPct(c.lift_ci_95)} | ${num(c.sign_test_p_two_sided, 4)} | ${num(c.holm_adjusted_p, 4)} | ${usd(c.cost_per_verified_delta_usd)} | ${num(c.mean_intervention_delta, 2)} |`,
      ),
    );
  }

  lines.push(
    "",
    "## Failure & Unsuccessful Experiment Accounting",
    "",
    `Total unsuccessful or unverified trial records preserved: ${report.unsuccessful_experiments.length}.`,
    "",
    "| Exp | Failure Breakdown | Approvals | Clarifications | Manual Edits | Escalations |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...summaries.map((s) => {
      const failureStr =
        Object.entries(s.failures)
          .map(([k, v]) => `${k}: ${v}`)
          .join(", ") || "—";
      const h = s.human_interventions;
      return `| ${s.experiment_id} | ${failureStr} | ${h.approvals} | ${h.clarifications} | ${h.manual_edits} | ${h.escalations} |`;
    }),
    "",
  );

  return lines.join("\n");
}
