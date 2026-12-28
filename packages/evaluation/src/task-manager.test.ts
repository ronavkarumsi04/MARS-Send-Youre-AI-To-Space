import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  categorizeTask,
  detectDuplicates,
  EvalTaskRepository,
  EvalTaskRepositoryError,
  estimateTaskComplexity,
  matchEvaluationTasksForSkill,
} from "./task-manager";

const COMMIT_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMMIT_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const COMMIT_C = "cccccccccccccccccccccccccccccccccccccccc";
const COMMIT_D = "dddddddddddddddddddddddddddddddddddddddd";

function makeOutcome(cmd = "bun test") {
  return {
    verification_commands: [cmd],
    required_tests: [cmd],
    acceptance_criteria: ["Verification command exits with status 0."],
    forbidden_paths: ["tests/oracle.ts"],
  };
}

describe("evaluation task manager", () => {
  test("categorizes tasks by language, framework and problem type and estimates complexity", () => {
    const cat = categorizeTask({
      request:
        "Fix XSS escaping vulnerability in the React and Zod form renderer and add regression tests.",
      target_paths: [
        "apps/web/src/forms/render.tsx",
        "packages/schema/src/validate.ts",
        "apps/web/src/forms/render.test.tsx",
      ],
    });
    expect(cat.language).toBe("typescript");
    expect(cat.frameworks).toContain("react");
    expect(cat.frameworks).toContain("zod");
    expect(cat.problem_type).toBe("security");

    const light = estimateTaskComplexity({
      request: "Fix typo in error message.",
      target_paths: ["src/errors.ts"],
    });
    const heavy = estimateTaskComplexity({
      request:
        "Migrate the concurrent transaction lock manager across storage and billing modules, upgrade package.json dependencies, and add atomic race condition regression tests covering multi-process recovery and rollback semantics.",
      target_paths: [
        "packages/storage/src/locks.ts",
        "packages/billing/src/ledger.ts",
        "packages/storage/src/recovery.ts",
        "packages/storage/src/locks.test.ts",
        "package.json",
      ],
      categorization: cat,
      estimated_diff_lines: 260,
    });
    expect(light.level).toBe("light");
    expect(heavy.level).toBe("heavy");
    expect(heavy.score).toBeGreaterThan(light.score);
    expect(heavy.signals.cross_module).toBe(true);
    expect(heavy.signals.requires_new_tests).toBe(true);
    expect(heavy.signals.dependency_changes).toBe(true);
  });

  test("versions task definitions and repository snapshots and persists to disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-eval-task-repo-"));
    try {
      const storePath = join(dir, "tasks.json");
      let tick = 0;
      const clock = () => new Date(Date.UTC(2026, 11, 1, 0, 0, ++tick));
      const repo = await EvalTaskRepository.open(storePath, { clock });

      const created = repo.registerTask({
        task_id: "ts-retry-jitter",
        split: "validation",
        repository: {
          id: "mars-core",
          url: "https://github.com/example/mars-core.git",
          snapshot: { commit: COMMIT_A, ref: "main" },
        },
        request:
          "Fix exponential backoff jitter in the Bun HTTP retry client so timeouts stay bounded.",
        target_paths: ["packages/net/src/retry.ts"],
        expected_outcome: makeOutcome(
          "bun test packages/net/src/retry.test.ts",
        ),
      });
      expect(created.version).toBe(1);
      expect(created.status).toBe("pending");

      const approved = repo.approveTask("ts-retry-jitter", "ronav");
      expect(approved.status).toBe("approved");
      expect(approved.provenance.approved_by).toBe("ronav");

      const updated = repo.updateTask("ts-retry-jitter", {
        repository: {
          id: "mars-core",
          url: "https://github.com/example/mars-core.git",
          snapshot: {
            commit: COMMIT_B,
            parent_commit: COMMIT_A,
            ref: "main",
          },
        },
        target_paths: [
          "packages/net/src/retry.ts",
          "packages/net/src/retry.test.ts",
        ],
        reason:
          "Advance pinned repository snapshot and include regression test path",
      });
      expect(updated.version).toBe(2);
      expect(updated.definition_sha256).not.toBe(created.definition_sha256);
      expect(updated.repository.snapshot.commit).toBe(COMMIT_B);

      const versions = repo.getVersions("ts-retry-jitter");
      expect(versions).toHaveLength(2);
      expect(versions[0]?.snapshot_commit).toBe(COMMIT_A);
      expect(versions[1]?.snapshot_commit).toBe(COMMIT_B);

      const digestBefore = repo.sha256();
      await repo.save();

      const reloaded = await EvalTaskRepository.open(storePath);
      expect(reloaded.sha256()).toBe(digestBefore);
      expect(reloaded.get("ts-retry-jitter")?.version).toBe(2);
      expect(reloaded.getVersions("ts-retry-jitter")).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("detects exact and near-duplicate tasks and enforces split isolation", () => {
    const repo = EvalTaskRepository.create("dedup-test");
    repo.registerTask({
      task_id: "task-1",
      split: "development",
      status: "approved",
      repository: {
        id: "repo-alpha",
        url: "https://github.com/example/alpha.git",
        snapshot: { commit: COMMIT_A },
      },
      request:
        "Fix SQLite WAL checkpoint starvation when concurrent workers flush metrics batches.",
      target_paths: ["src/db/wal.ts", "src/metrics/flush.ts"],
      expected_outcome: makeOutcome(),
    });

    // Exact normalized request duplicate
    expect(() =>
      repo.registerTask({
        task_id: "task-2",
        split: "validation",
        status: "approved",
        repository: {
          id: "repo-alpha",
          url: "https://github.com/example/alpha.git",
          snapshot: { commit: COMMIT_B },
        },
        request:
          "  fix sqlite wal checkpoint starvation when concurrent workers flush metrics batches. ",
        target_paths: ["src/other.ts"],
        expected_outcome: makeOutcome(),
      }),
    ).toThrow(EvalTaskRepositoryError);

    // Exact snapshot + paths duplicate
    expect(() =>
      repo.registerTask({
        task_id: "task-3",
        split: "validation",
        status: "approved",
        repository: {
          id: "repo-alpha",
          url: "https://github.com/example/alpha.git",
          snapshot: { commit: COMMIT_A },
        },
        request: "Completely different prompt wording on the same snapshot.",
        target_paths: ["src/metrics/flush.ts", "src/db/wal.ts"],
        expected_outcome: makeOutcome(),
      }),
    ).toThrow(EvalTaskRepositoryError);

    // Near-duplicate detection
    const nearHits = detectDuplicates(
      {
        task_id: "task-near",
        request:
          "Fix SQLite WAL checkpoint starvation when concurrent workers flush metrics batch.",
        repository_id: "repo-alpha",
        snapshot_commit: COMMIT_C,
        target_paths: ["src/db/wal.ts", "src/metrics/flush.ts"],
      },
      repo.list(),
    );
    expect(nearHits.some((h) => h.kind === "near_duplicate")).toBe(true);

    // Register clean tasks in separate splits and export HeldOutSplit
    repo.registerTask({
      task_id: "task-val-1",
      split: "validation",
      status: "approved",
      repository: {
        id: "repo-beta",
        url: "https://github.com/example/beta.git",
        snapshot: { commit: COMMIT_C },
      },
      request:
        "Add pagination cursor validation to the GraphQL orders resolver.",
      target_paths: ["src/graphql/orders.ts"],
      expected_outcome: makeOutcome(),
    });
    repo.registerTask({
      task_id: "task-final-1",
      split: "final",
      status: "approved",
      repository: {
        id: "repo-gamma",
        url: "https://github.com/example/gamma.git",
        snapshot: { commit: COMMIT_D },
      },
      request:
        "Optimize Python FastAPI batch embedding serialization throughput.",
      target_paths: ["api/embeddings.py"],
      expected_outcome: makeOutcome("pytest"),
    });

    expect(repo.summary()).toEqual({
      development: 1,
      validation: 1,
      final: 1,
      total: 3,
      approved: 3,
      pending: 0,
      archived: 0,
    });
    expect(repo.validateSplitIsolation().clean).toBe(true);

    const { heldOutSplit, guard } = repo.exportHeldOutSplit("final");
    expect(heldOutSplit.tasks).toHaveLength(1);
    expect(guard.findLeakage({ task_ids: ["task-final-1"] })).toHaveLength(1);
  });

  test("matches candidate skills to unseen approved tasks while excluding originating evidence", () => {
    const repo = EvalTaskRepository.create("skill-match-repo");

    const add = (
      id: string,
      split: "development" | "validation" | "final",
      status: "approved" | "pending",
      commit: string,
      request: string,
      paths: string[],
    ) =>
      repo.registerTask({
        task_id: id,
        split,
        status,
        repository: {
          id: "ts-app",
          url: "https://github.com/example/ts-app.git",
          snapshot: { commit },
        },
        request,
        target_paths: paths,
        expected_outcome: makeOutcome(),
      });

    // Originating evidence task (must be excluded by task_id)
    add(
      "evidence-ts-1",
      "validation",
      "approved",
      COMMIT_A,
      "Fix Zod schema parsing for nullable date strings in TypeScript Express routes.",
      ["src/routes/dates.ts"],
    );
    // Unseen task with near-duplicate request of evidence (must be excluded by matcher even if forced into store)
    repo.registerTask(
      {
        task_id: "near-evidence-ts-2",
        split: "validation",
        status: "approved",
        repository: {
          id: "ts-app",
          url: "https://github.com/example/ts-app.git",
          snapshot: { commit: COMMIT_B },
        },
        request:
          "Fix Zod schema parsing for nullable date string in TypeScript Express route.",
        target_paths: ["src/routes/dates-v2.ts"],
        expected_outcome: makeOutcome(),
      },
      { allowNearDuplicate: true },
    );
    // Unapproved task (must be excluded)
    add(
      "pending-ts-3",
      "validation",
      "pending",
      COMMIT_C,
      "Fix Zod payload validation in TypeScript Express middleware.",
      ["src/middleware/validate.ts"],
    );
    // Development split task (must be excluded from validation selection)
    add(
      "dev-ts-4",
      "development",
      "approved",
      COMMIT_D,
      "Fix Zod query coercion in TypeScript Express controller.",
      ["src/controllers/query.ts"],
    );
    // Unseen relevant TypeScript/Zod/Express tasks (should be selected and ranked high!)
    add(
      "unseen-ts-zod-1",
      "validation",
      "approved",
      "1111111111111111111111111111111111111111",
      "Fix Zod union discriminator error handling in the TypeScript Express webhook endpoint.",
      ["src/routes/webhooks.ts", "src/routes/webhooks.test.ts"],
    );
    add(
      "unseen-ts-zod-2",
      "validation",
      "approved",
      "2222222222222222222222222222222222222222",
      "Fix strict Zod object stripping unknown headers in the TypeScript Express auth router.",
      ["src/auth/router.ts", "src/auth/router.test.ts"],
    );
    // Unrelated Python task (should score below min_relevance or rank far lower)
    add(
      "unseen-py-unrelated",
      "validation",
      "approved",
      "3333333333333333333333333333333333333333",
      "Refactor Perl YAML scalar indentation helper.",
      ["lib/YAML/Tiny.pm"],
    );

    const skillMd = [
      "---",
      "name: zod-express-validation",
      "description: Fix Zod request validation and schema coercion bugs in TypeScript Express APIs",
      "---",
      "",
      "When fixing Zod validation bugs in TypeScript Express routes, preserve strict schema parsing and add regression tests.",
    ].join("\n");

    const selection = matchEvaluationTasksForSkill(
      repo.list(),
      {
        skill_name: "zod-express-validation",
        content: skillMd,
        evidence_task_ids: ["evidence-ts-1"],
        evidence_requests: [
          "Fix Zod schema parsing for nullable date strings in TypeScript Express routes.",
        ],
      },
      {
        splits: ["validation"],
        min_tasks: 2,
        max_tasks: 10,
      },
    );

    expect(selection.sufficient).toBe(true);
    expect(selection.selected.map((s) => s.task.task_id).sort()).toEqual([
      "unseen-ts-zod-1",
      "unseen-ts-zod-2",
    ]);

    const excludedByReason = new Map(
      selection.excluded.map((e) => [e.task_id, e.reason]),
    );
    expect(excludedByReason.get("evidence-ts-1")).toBe("evidence_task_id");
    expect(excludedByReason.get("near-evidence-ts-2")).toBe(
      "near_duplicate_of_evidence",
    );
    expect(excludedByReason.get("pending-ts-3")).toBe("not_approved");
    expect(excludedByReason.get("dev-ts-4")).toBe("wrong_split");
    expect(excludedByReason.get("unseen-py-unrelated")).toBe(
      "below_min_relevance",
    );

    // Deterministic selection digest
    const repeat = matchEvaluationTasksForSkill(
      repo.list(),
      {
        skill_name: "zod-express-validation",
        content: skillMd,
        evidence_task_ids: ["evidence-ts-1"],
        evidence_requests: [
          "Fix Zod schema parsing for nullable date strings in TypeScript Express routes.",
        ],
      },
      {
        splits: ["validation"],
        min_tasks: 2,
        max_tasks: 10,
      },
    );
    expect(repeat.selection_sha256).toBe(selection.selection_sha256);
  });
});
