import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { loadLearningSuite } from "@mars/evaluation";
import { loadModelRegistry } from "@mars/providers";
import { parseArgs } from "./cli-args";
import { CliUsageError } from "./cli-errors";

import { LEARNING_BENCH_USAGE } from "./usage";
export { LEARNING_BENCH_USAGE };

export async function runLearningBench(
  args: string[],
  out: (line: string) => void,
  io: {
    env?: Record<string, string | undefined>;
    fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  },
) {
  const { values } = parseArgs({
    args,
    options: {
      help: { type: "boolean" },
      offline: { type: "boolean" },
      live: { type: "boolean" },
      resume: { type: "boolean" },
      "print-suite-pin": { type: "boolean" },
      out: { type: "string" },
      repo: { type: "string" },
      suite: { type: "string" },
      plan: { type: "string" },
      "training-lineage": { type: "string" },
      "vendor-provenance": { type: "string" },
      seed: { type: "string" },
    },
  });
  if (values.help) {
    out(LEARNING_BENCH_USAGE);
    return;
  }
  if (
    [values.offline, values.live, values["print-suite-pin"]].filter(Boolean)
      .length !== 1
  )
    throw new CliUsageError(
      "mars bench learning requires exactly one of --offline, --live or --print-suite-pin.",
    );
  if (!values.offline && (!values.repo || !values.suite))
    throw new CliUsageError(
      "--live and --print-suite-pin require --repo CHECKOUT and --suite FILE.",
    );
  if (!values.offline && values.seed !== undefined)
    throw new CliUsageError("--seed requires --offline.");
  if (
    values.live &&
    (!values.plan ||
      Boolean(values["training-lineage"]) ===
        Boolean(values["vendor-provenance"]))
  )
    throw new CliUsageError(
      "--live requires --plan and exactly one of --training-lineage or --vendor-provenance.",
    );
  if (
    !values.live &&
    (values.resume ||
      values.plan !== undefined ||
      values["vendor-provenance"] !== undefined ||
      values["training-lineage"] !== undefined)
  )
    throw new CliUsageError(
      "--resume, --plan, --training-lineage and --vendor-provenance require --live.",
    );
  if (!values["print-suite-pin"] && !values.out)
    throw new CliUsageError("--out DIR is required.");

  const {
    LEARNING_FIXTURE_SUITE,
    loadLearningSuite,
    renderLearningReport,
    runLearningBenchmark,
  } = await import("@mars/evaluation");
  let suite: Awaited<ReturnType<typeof loadLearningSuite>>;
  try {
    suite = await loadLearningSuite(
      values.suite ?? LEARNING_FIXTURE_SUITE,
      resolve(values.repo ?? process.cwd()),
    );
  } catch (error) {
    throw new CliUsageError(
      `Could not validate the learning suite: ${error instanceof Error ? error.message : "invalid suite"}`,
      1,
    );
  }
  if (values["print-suite-pin"]) {
    out(suite.sha256);
    return;
  }
  const outDir = resolve(values.out as string);
  const common = { suite, outDir };
  const report = values.live
    ? await runLearningBenchmark({
        ...common,
        mode: "live",
        resume: values.resume === true,
        plan: JSON.parse(await readFile(values.plan as string, "utf8")),
        ...(values["vendor-provenance"]
          ? {
              vendorProvenance: await readFile(
                values["vendor-provenance"],
                "utf8",
              ),
            }
          : {
              lineage: await readFile(
                values["training-lineage"] as string,
                "utf8",
              ),
            }),
        binding: {
          registry: await loadModelRegistry({ env: io.env ?? process.env }),
          fetch: io.fetch ?? globalThis.fetch.bind(globalThis),
          ...(io.env ? { env: io.env } : {}),
        },
      })
    : await runOffline(common, values.seed ?? "mars-learning-offline-v1");
  const reportFile = join(outDir, "report.json");
  const markdownFile = join(outDir, "report.md");
  await Promise.all([
    writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`, {
      mode: 0o600,
    }),
    writeFile(markdownFile, renderLearningReport(report), { mode: 0o600 }),
  ]);
  out(`Wrote ${reportFile} and ${markdownFile}`);
}

async function runOffline(
  common: {
    suite: Awaited<ReturnType<typeof loadLearningSuite>>;
    outDir: string;
  },
  seed: string,
) {
  const {
    createScriptedEditModel,
    SCRIPTED_PROFILES,
    scriptedModelRegistry,
    runLearningBenchmark,
  } = await import("@mars/evaluation");
  const tasks = common.suite.tasks.map(({ task }) => task);
  const baseline = await scriptedModelRegistry(
    join(common.outDir, "fixture-baseline"),
    "scripted/base",
  );
  const specialist = await scriptedModelRegistry(
    join(common.outDir, "fixture-specialist"),
    "scripted/specialist",
  );
  const mock = (id: "patch-hostile" | "oracle") => {
    const profile = SCRIPTED_PROFILES[id];
    if (!profile) throw new Error("Missing learning fixture model.");
    return createScriptedEditModel({ tasks, profile }).fetch;
  };
  return runLearningBenchmark({
    ...common,
    mode: "offline",
    plan: {
      schema: "mars.learning-plan/v1",
      suite_sha256: common.suite.sha256,
      seed,
      budget_per_task: {
        max_tokens: 1_000_000,
        max_usd: 1,
        max_duration_ms: 30_000,
      },
      max_total_usd: 2 * tasks.length,
      arms: {
        baseline: { model: baseline.modelId },
        specialist: {
          model: specialist.modelId,
          lineage_sha256: "0".repeat(64),
        },
      },
    },
    bindings: {
      baseline: { ...baseline, fetch: mock("patch-hostile") },
      specialist: { ...specialist, fetch: mock("oracle") },
    },
  });
}
