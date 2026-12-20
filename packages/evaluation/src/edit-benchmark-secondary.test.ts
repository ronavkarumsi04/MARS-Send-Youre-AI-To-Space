import { expect, test } from "bun:test";
import { editBenchmarkFixture } from "./edit-benchmark/test-support";
import { EDIT_BENCHMARK_SUITE_V2_DIR, MIN_POWERED_TASKS } from "./index";

const { offlineRun } = await editBenchmarkFixture(EDIT_BENCHMARK_SUITE_V2_DIR);

test("without the confirmatory arm the bar is not evaluable and never falls back", async () => {
  const { run } = await offlineRun("patch-fluent", {
    tasks: MIN_POWERED_TASKS,
    arms: ["mars:apply_patch", "omp-stock"],
  });
  expect(run.report.verdict).toMatchObject({
    candidate: null,
    confirmatory_arm: "mars:hashline",
    exploratory: false,
    met: false,
    significant: false,
    summary: "Not evaluable: confirmatory arm mars:hashline not run.",
  });
  expect(run.report.paired).toBeNull();
  // The winning non-default arm is still reported, only as secondary.
  const secondary = run.report.secondary as {
    best_arm: string;
    comparisons: Array<{ arm: string; p_raw: number }>;
  };
  expect(secondary.best_arm).toBe("mars:apply_patch");
  expect(secondary.comparisons[0]?.p_raw).toBeLessThan(0.05);
}, 240_000);
