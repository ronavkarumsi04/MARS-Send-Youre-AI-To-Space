import { afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createScriptedEditModel,
  type EditBenchmarkArm,
  loadEditBenchmarkSuite,
  runEditBenchmark,
  SCRIPTED_PROFILES,
  type ScriptedModelProfile,
  scriptedModelRegistry,
} from "./index";

export async function editBenchmarkFixture(directory: string) {
  const roots: string[] = [];
  afterAll(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  });
  const scratch = async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-edit-bench-"));
    roots.push(root);
    return root;
  };
  const suite = await loadEditBenchmarkSuite(directory);
  const budget = { max_tokens: 400_000, max_usd: 1, max_duration_ms: 60_000 };

  async function offlineRun(
    profile: string,
    options: {
      repeats?: number;
      tasks?: number;
      signer?: { key_id: string; secret: Uint8Array };
      arms?: EditBenchmarkArm[];
    } = {},
  ) {
    const root = await scratch();
    const { registry, env, modelId } = await scriptedModelRegistry(root);
    const picked = {
      ...suite,
      tasks: suite.tasks.slice(0, options.tasks ?? suite.tasks.length),
    };
    const model = createScriptedEditModel({
      tasks: suite.tasks,
      profile: SCRIPTED_PROFILES[profile] as ScriptedModelProfile,
    });
    const repeats = options.repeats ?? 1;
    const arms = options.arms ?? ["mars:apply_patch", "omp-stock"];
    const run = await runEditBenchmark({
      suite: picked,
      arms,
      registry,
      env,
      modelId,
      fetch: model.fetch,
      repeats,
      budgetPerTask: budget,
      maxTotalUsd: picked.tasks.length * repeats * arms.length,
      repository: "mars-repo",
      outDir: join(root, "out"),
      simulated: true,
      ...(options.signer ? { signer: options.signer } : {}),
      now: () => new Date("2026-11-14T12:00:00.000Z"),
    });
    return { run, model, root };
  }
  return { scratch, suite, budget, offlineRun };
}
