import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillOutcomeLedger } from "./outcomes";
import {
  createDirectoryWorkspaceProvider,
  createJsonCheckpointStore,
  type PairedTrialDependencies,
  type PairedTrialExperimentSpec,
  runPairedTrialExperiment,
} from "./paired-trials";

const usage = {
  cost_usd: 0.1,
  input_tokens: 1,
  output_tokens: 1,
  duration_ms: 1,
};
const spec = (workspace_source: string): PairedTrialExperimentSpec => ({
  proposal_id: "proposal",
  candidate_skill: { name: "example", content: "candidate" },
  evidence_task_ids: ["excluded"],
  tasks: ["held-out", "excluded"].map((task_id) => ({
    task_id,
    workspace_source,
    prompt: "Implement the task",
  })),
  model_config: { provider: "local", model: "fixture" },
  budget: { max_tokens: 20, max_usd: 0.5, max_duration_ms: 10_000 },
  seed: "fixture",
});

test("runs isolated arms with independently verified changes and persists only held-out evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-paired-test-"));
  const source = join(root, "source");
  const workspaces = join(root, "workspaces");
  const ledger = new SkillOutcomeLedger(join(root, "ledger.sqlite"));
  try {
    await mkdir(source);
    await writeFile(join(source, "file.txt"), "original");
    await symlink("file.txt", join(source, "alias.txt"));
    const experiment = spec(source);
    const order: string[] = [];
    const deps: PairedTrialDependencies = {
      workspace_provider: createDirectoryWorkspaceProvider(workspaces),
      checkpoint: createJsonCheckpointStore(join(root, "checkpoint.json")),
      ledger,
      async executor({
        arm,
        candidate_skill,
        workspace_dir,
        budget,
        model_config,
      }) {
        order.push(arm);
        expect(candidate_skill).toEqual(
          arm === "candidate" ? experiment.candidate_skill : undefined,
        );
        expect(budget).toEqual(experiment.budget);
        expect(model_config).toEqual(experiment.model_config);
        expect(await readFile(join(workspace_dir, "file.txt"), "utf8")).toBe(
          "original",
        );
        await writeFile(join(workspace_dir, "alias.txt"), arm);
        return usage;
      },
      verifier: {
        async verify({ workspace_dir }) {
          return {
            verified:
              (await readFile(join(workspace_dir, "file.txt"), "utf8")) ===
              "candidate",
          };
        },
      },
    };
    const run = await runPairedTrialExperiment(experiment, deps);
    expect(run.trials).toEqual([
      {
        task_id: "held-out",
        baseline: { verified: false, cost_usd: 0.1 },
        candidate: { verified: true, cost_usd: 0.1 },
      },
    ]);
    expect(run.records[0]?.order).toBe(
      order[0] === "baseline" ? "baseline_first" : "candidate_first",
    );
    expect(await readdir(workspaces)).toEqual([]);
    expect(await readFile(join(source, "file.txt"), "utf8")).toBe("original");
    expect(ledger.trials("proposal", "example")).toHaveLength(1);
    expect(ledger.gates("proposal")).toEqual([run.gate]);
    expect(await runPairedTrialExperiment(experiment, deps)).toEqual({
      ...run,
      incurred_cost_usd: 0,
    });
    expect(order).toHaveLength(2);
    const uncheckpointed = await runPairedTrialExperiment(experiment, {
      executor: deps.executor,
      verifier: deps.verifier,
    });
    expect(uncheckpointed.records[0]?.order).toBe(run.records[0]?.order);
    await expect(
      runPairedTrialExperiment({ ...experiment, seed: "another" }, deps),
    ).rejects.toThrow("Checkpoint does not match");
    await symlink(join(root, "checkpoint.json"), join(source, "external"));
    const rejected = await runPairedTrialExperiment(experiment, {
      executor: deps.executor,
      verifier: deps.verifier,
      workspace_provider: createDirectoryWorkspaceProvider(workspaces),
    });
    expect(rejected.records[0]).toMatchObject({ status: "inconclusive" });
    expect(rejected.trials).toEqual([]);
    expect(await readdir(workspaces)).toEqual([]);
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("retries with a clean workspace and remaining budget; failures do not become verification evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-paired-retries-"));
  const source = join(root, "source");
  const workspaces = join(root, "workspaces");
  await mkdir(source);
  try {
    let attempts = 0;
    const run = await runPairedTrialExperiment(
      { ...spec(source), randomize_order: false },
      {
        workspace_provider: createDirectoryWorkspaceProvider(workspaces),
        async executor({ arm, budget, workspace_dir }) {
          if (arm === "candidate") return { ...usage, input_tokens: 21 };
          attempts++;
          if (attempts === 1) {
            await writeFile(join(workspace_dir, "partial"), "");
            return {
              ...usage,
              error: { kind: "rate_limit", retryable: true, message: "429" },
            };
          }
          expect(await readdir(workspace_dir)).toEqual([]);
          expect(budget.max_usd).toBe(0.4);
          expect(budget.max_tokens).toBe(18);
          return usage;
        },
        verifier: {
          async verify() {
            throw new Error("Unavailable verifier");
          },
        },
      },
    );
    expect(run.trials).toEqual([]);
    expect(run.records[0]).toMatchObject({
      status: "inconclusive",
      baseline: { attempts: 2, error: { message: "Unavailable verifier" } },
      candidate: {
        attempts: 1,
        error: { message: "Arm exceeded its token or spending budget." },
      },
    });
    expect(await readdir(workspaces)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkpoints a cancelled arm and can resume; empty evidence runs no arms", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-paired-cancel-"));
  const source = join(root, "source");
  const workspaces = join(root, "workspaces");
  await mkdir(source);
  try {
    const controller = new AbortController();
    const checkpoint = createJsonCheckpointStore(join(root, "progress.json"));
    const experiment = { ...spec(source), randomize_order: false };
    const shared = {
      workspace_provider: createDirectoryWorkspaceProvider(workspaces),
      checkpoint,
      verifier: {
        async verify() {
          return { verified: true };
        },
      },
    };
    const cancelled = await runPairedTrialExperiment(experiment, {
      ...shared,
      signal: controller.signal,
      async executor() {
        controller.abort();
        return usage;
      },
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.records[0]?.candidate.attempts).toBe(0);
    expect((await checkpoint.load())?.records).toEqual(cancelled.records);
    expect(await readdir(workspaces)).toEqual([]);
    const resumed = await runPairedTrialExperiment(experiment, {
      ...shared,
      async executor() {
        return usage;
      },
    });
    expect(resumed.trials).toHaveLength(1);
    expect(resumed.cost_usd).toBeCloseTo(0.3);
    expect(resumed.incurred_cost_usd).toBeCloseTo(0.2);
    const empty = await runPairedTrialExperiment(
      { ...experiment, tasks: [] },
      {
        verifier: shared.verifier,
        async executor() {
          throw new Error("unexpected arm");
        },
      },
    );
    expect(empty.records).toEqual([]);
    expect(empty.gate.reasons).toContain("too-few-trials");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
