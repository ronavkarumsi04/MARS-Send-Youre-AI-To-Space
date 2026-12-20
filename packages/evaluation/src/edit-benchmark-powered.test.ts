import { expect, test } from "bun:test";
import { editBenchmarkFixture } from "./edit-benchmark/test-support";
import { EDIT_BENCHMARK_SUITE_V2_DIR } from "./index";

const { offlineRun, suite: suiteV2 } = await editBenchmarkFixture(
  EDIT_BENCHMARK_SUITE_V2_DIR,
);

test("on the powered v2 suite the pre-registered verdict is computed whichever way it goes", async () => {
  const fluent = await offlineRun("default-fluent", {
    arms: ["mars:hashline", "omp-stock"],
  });
  expect(fluent.run.report.verdict).toMatchObject({
    candidate: "mars:hashline",
    confirmatory_arm: "mars:hashline",
    exploratory: false,
    suite_tasks: suiteV2.tasks.length,
    met: true,
    significant: true,
  });
  expect(fluent.run.markdown).not.toContain("EXPLORATORY");
}, 240_000);
