import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOfflineMarsBenchExecutor,
  MARS_BENCH_EXPERIMENT_IDS,
  MARS_BENCH_EXPERIMENTS,
  MARS_BENCH_MANIFEST_SCHEMA,
  MarsBenchError,
  type MarsBenchManifestInput,
  renderMarsBenchReport,
  runMarsBench,
  validateMarsBenchManifest,
} from "./mars-bench";
import { EvalTaskRepository } from "./task-manager";

const REPO_TS = {
  id: "repo-ts",
  url: "https://github.com/example/repo-ts.git",
  commit: "1111111111111111111111111111111111111111",
  language: "typescript",
};
const REPO_PY = {
  id: "repo-py",
  url: "https://github.com/example/repo-py.git",
  commit: "2222222222222222222222222222222222222222",
  language: "python",
};

function buildMultiRepoManifest(
  overrides: Partial<MarsBenchManifestInput> = {},
): MarsBenchManifestInput {
  const store = EvalTaskRepository.create("mars-bench-test");
  const specs = [
    {
      id: "ts-1",
      repo: REPO_TS,
      request: "Fix TypeScript JWT token refresh race condition.",
      paths: ["src/auth/token.ts"],
    },
    {
      id: "ts-2",
      repo: REPO_TS,
      request: "Fix Zod query parameter array coercion in search handler.",
      paths: ["src/routes/search.ts"],
    },
    {
      id: "py-1",
      repo: REPO_PY,
      request: "Fix FastAPI webhook retry backoff jitter calculation.",
      paths: ["worker/webhooks.py"],
    },
    {
      id: "py-2",
      repo: REPO_PY,
      request: "Fix SQLite WAL checkpoint contention in batch metrics flusher.",
      paths: ["worker/db/sqlite.py", "worker/metrics/flush.py"],
    },
  ];
  for (const s of specs) {
    store.registerTask({
      task_id: s.id,
      split: "validation",
      status: "approved",
      approved_by: "test",
      repository: {
        id: s.repo.id,
        url: s.repo.url,
        snapshot: { commit: s.repo.commit },
      },
      request: s.request,
      target_paths: s.paths,
      expected_outcome: {
        verification_commands: ["test"],
        required_tests: ["test"],
        acceptance_criteria: ["Passes verification."],
        forbidden_paths: [],
      },
    });
  }
  const tasks = store.list({ split: "validation", status: "approved" });
  return {
    schema: MARS_BENCH_MANIFEST_SCHEMA,
    benchmark_id: "oval-ablation-test",
    created_at: "2026-12-28T20:00:00.000Z",
    seed: "seed-42",
    repeats: 1,
    split: "validation",
    repositories: [REPO_TS, REPO_PY],
    experiments: [...MARS_BENCH_EXPERIMENT_IDS],
    model: {
      model_id: "test/matched-model",
      provider_id: "offline",
      temperature: 0,
      max_output_tokens: 4096,
      request_timeout_ms: 30_000,
    },
    budget_per_task: {
      max_tokens: 100_000,
      max_usd: 1,
      max_duration_ms: 60_000,
    },
    max_total_usd: 100,
    tasks,
    ...overrides,
  };
}

describe("MARS Bench infrastructure", () => {
  test("defines all 9 canonical experiments A-I with accurate OVAL subsystem flags", () => {
    expect(MARS_BENCH_EXPERIMENT_IDS).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
      "F",
      "G",
      "H",
      "I",
    ]);
    expect(MARS_BENCH_EXPERIMENTS.A.agent_kind).toBe("baseline");
    expect(MARS_BENCH_EXPERIMENTS.B.subsystems.persistent_memory).toBe(false);
    expect(MARS_BENCH_EXPERIMENTS.C.subsystems.persistent_memory).toBe(true);
    expect(MARS_BENCH_EXPERIMENTS.D.subsystems.preference_learning).toBe(true);
    expect(MARS_BENCH_EXPERIMENTS.E.subsystems.learned_skills).toBe(true);
    expect(MARS_BENCH_EXPERIMENTS.E.subsystems.evaluated_skills).toBe(false);
    expect(MARS_BENCH_EXPERIMENTS.F.subsystems.evaluated_skills).toBe(true);
    expect(MARS_BENCH_EXPERIMENTS.G.subsystems.adaptive_routing).toBe(true);
    expect(
      Object.values(MARS_BENCH_EXPERIMENTS.H.subsystems).every(Boolean),
    ).toBe(true);
    expect(MARS_BENCH_EXPERIMENTS.I.agent_kind).toBe("competing");
  });

  test("enforces multi-repo coverage, contamination guards, and matched budget caps", () => {
    // Contamination via training lineage fails closed
    const contaminated = buildMultiRepoManifest({
      contamination_guards: {
        excluded_task_ids: [],
        excluded_request_sha256s: [],
        excluded_commits: [],
        training_lineage: {
          task_ids: ["ts-1"],
        },
      },
    });
    expect(() => validateMarsBenchManifest(contaminated)).toThrow(
      MarsBenchError,
    );

    // Budget cap violation fails closed
    const overBudget = buildMultiRepoManifest({
      max_total_usd: 1,
    });
    expect(() => validateMarsBenchManifest(overBudget)).toThrow(MarsBenchError);

    // Single-repo fails closed when requireMultiRepo is true (default)
    const base = buildMultiRepoManifest();
    const singleRepo: MarsBenchManifestInput = {
      ...base,
      repositories: [REPO_TS],
      tasks: base.tasks.filter((t) => t.repository.id === REPO_TS.id),
    };
    expect(() => validateMarsBenchManifest(singleRepo)).toThrow(MarsBenchError);
    expect(
      validateMarsBenchManifest(singleRepo, { requireMultiRepo: false })
        .contamination.clean,
    ).toBe(true);
  });

  test("runs all experiments A-I, records failures & human interventions, computes CIs and Holm p-values, and publishes reproducible artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-bench-run-"));
    try {
      const fixedClock = () => new Date("2026-12-28T20:30:00.000Z");
      const manifest = buildMultiRepoManifest();

      // Wrap offline executor to also inject one thrown infra exception to verify failure recording
      const baseExec = createOfflineMarsBenchExecutor("repro-seed");
      const report1 = await runMarsBench({
        manifest,
        mode: "offline",
        outDir: join(dir, "run1"),
        clock: fixedClock,
        executor: async (ctx) => {
          if (ctx.experiment.id === "A" && ctx.task.task_id === "ts-1") {
            throw new Error("Simulated container startup crash");
          }
          return baseExec(ctx);
        },
      });

      const report2 = await runMarsBench({
        manifest,
        mode: "offline",
        outDir: join(dir, "run2"),
        clock: fixedClock,
        executor: async (ctx) => {
          if (ctx.experiment.id === "A" && ctx.task.task_id === "ts-1") {
            throw new Error("Simulated container startup crash");
          }
          return baseExec(ctx);
        },
      });

      // Exact reproducibility
      expect(report1.manifest_sha256).toBe(report2.manifest_sha256);
      expect(report1.job_seed).toBe(report2.job_seed);
      expect(report1.report_sha256).toBe(report2.report_sha256);

      // All 9 experiments executed across 4 tasks = 36 trials
      expect(report1.trials).toHaveLength(36);
      expect(report1.multi_repo).toBe(true);
      expect(report1.contamination.clean).toBe(true);

      // Thrown exception preserved in unsuccessful_experiments and experiment A failure counts
      const crashed = report1.unsuccessful_experiments.find(
        (u) => u.experiment_id === "A" && u.task_id === "ts-1",
      );
      expect(crashed).toBeDefined();
      expect(crashed?.failure_category).toBe("infra");
      expect(crashed?.error_message).toContain("container startup crash");

      // CIs, cost per verified completion, multi-repo breakdown, human interventions, and Holm comparisons
      const expH = report1.experiments.H;
      expect(expH?.task_wilson_95).not.toBeNull();
      expect(expH?.by_repository).toHaveLength(2);
      expect(expH?.cost_per_verified_completion.method).toBe(
        "task-bootstrap-percentile",
      );
      expect(expH?.human_interventions.mean_per_trial).toBeGreaterThanOrEqual(
        0,
      );
      expect(report1.comparisons.length).toBeGreaterThanOrEqual(8);
      for (const comp of report1.comparisons) {
        expect(comp.holm_adjusted_p).not.toBeNull();
        expect(comp.lift_ci_95).not.toBeNull();
      }

      // Artifacts written to disk
      const md = await readFile(join(dir, "run1", "report.md"), "utf8");
      expect(md).toContain("MARS Bench Report");
      expect(md).toContain(report1.report_sha256);
      expect(md).toContain("Complete OVAL system");
      expect(md).toContain("Multi-Repository Breakdown");
      expect(md).toContain("Subsystem Ablation & Paired Comparisons");
      expect(renderMarsBenchReport(report1)).toBe(md);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
