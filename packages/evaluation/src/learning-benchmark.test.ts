import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import { createHeldOutGuard, HELD_OUT_SPLIT_SCHEMA } from "@mars/datasets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent";
import {
  createScriptedEditModel,
  SCRIPTED_PROFILES,
  scriptedModelRegistry,
} from "./edit-benchmark/fake-models";
import { MIN_POWERED_TASKS } from "./edit-benchmark/power";
import { applySimpleEdit } from "./edit-benchmark/simple-edits";
import { EDIT_BENCHMARK_TASK_SCHEMA } from "./edit-benchmark/tasks";
import {
  learningRouteEvidence,
  runLearningBenchmark,
} from "./learning-benchmark";
import { renderLearningReport } from "./learning-report";
import type { LearningSuite } from "./learning-suite";

test("an unnamed fence only edits the single file the model read", async () => {
  const reply = "```ts\nconst value = 1;\n```";
  const writes: string[] = [];
  const tools = {
    read: async () => new TextEncoder().encode("const value = 0;\n"),
    write: async (path: string) => {
      writes.push(path);
    },
  };
  await expect(applySimpleEdit(reply, new Set(), tools)).rejects.toThrow(
    "0 distinct files were read",
  );
  await expect(
    applySimpleEdit(reply, new Set(["a.ts", "b.ts"]), tools),
  ).rejects.toThrow("2 distinct files were read");
  expect(writes).toEqual([]);
  expect(await applySimpleEdit(reply, new Set(["b.ts"]), tools)).toBe(true);
  expect(writes).toEqual(["b.ts"]);
});

test("an unnamed diff never overwrites the one file read", async () => {
  const write = spyOn({ write: async () => {} }, "write");
  const tools = {
    read: async () => new TextEncoder().encode("old\n"),
    write,
  };
  for (const [tag, body] of [
    ["diff", "-old\n+new"],
    ["patch", "-old\n+new"],
    ["", "--- a/a.txt\n+++ b/a.txt\n-old\n+new"],
    ["whole-file", "@@ -1 +1 @@\n-old\n+new"],
    ["text", "*** Begin Patch\n*** Delete File: a.txt\n*** End Patch"],
  ] as const) {
    const reply = `\`\`\`${tag}\n${body}\n\`\`\``;
    await expect(
      applySimpleEdit(reply, new Set(["a.txt"]), tools),
    ).rejects.toThrow(
      "Diff and patch fences cannot be used as whole-file edits",
    );
  }
  expect(write).not.toHaveBeenCalled();
});

test("an unnamed diff-tagged SEARCH/REPLACE block edits the one file read", async () => {
  const reply =
    "```diff\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n```";
  const write = spyOn(
    { write: async (_path: string, _bytes: Uint8Array) => {} },
    "write",
  );
  expect(
    await applySimpleEdit(reply, new Set(["a.txt"]), {
      read: async () => new TextEncoder().encode("before\nold\nafter\n"),
      write,
    }),
  ).toBe(true);
  expect(write).toHaveBeenCalledWith(
    "a.txt",
    new TextEncoder().encode("before\nnew\nafter\n"),
  );
});

test("whole-file fences preserve existing EOF and CRLF conventions", async () => {
  const file = "a.txt";
  for (const [before, expected] of [
    ["old", "new\n  text"],
    ["old\n", "new\n  text\n"],
    ["old\r\n", "new\r\n  text\r\n"],
    ["old\r\ntext", "new\r\n  text"],
  ] as const) {
    let written: Uint8Array | undefined;
    expect(
      await applySimpleEdit("```text path=a.txt\nnew\n  text\n```", new Set(), {
        read: async () => new TextEncoder().encode(before),
        write: async (path, bytes) => {
          expect(path).toBe(file);
          written = bytes;
        },
      }),
    ).toBe(true);
    expect(new TextDecoder().decode(written)).toBe(expected);
  }
});

test("a powered, positive sign test recommends review even when the lift interval includes zero", () => {
  const win = {
    baseline: { solved: false, provider_failure: null },
    specialist: { solved: true, provider_failure: null },
  };
  const loss = { baseline: win.specialist, specialist: win.baseline };
  const tie = { baseline: win.baseline, specialist: win.baseline };
  const pairs = [
    ...Array.from({ length: 35 }, () => win),
    ...Array.from({ length: 18 }, () => loss),
    ...Array.from({ length: MIN_POWERED_TASKS - 53 }, () => tie),
  ];
  const positive = learningRouteEvidence("live", pairs);
  expect(positive.pairs).toBe(129);
  expect(positive.sign_test_p_two_sided ?? 1).toBeLessThan(0.05);
  expect(positive.ci_95?.lower ?? 1).toBeLessThanOrEqual(0);
  expect(positive.recommendation).toBe("review_specialist");
  expect(learningRouteEvidence("live", pairs, true)).toMatchObject({
    pairs: 129,
    recommendation: "stay_on_base",
    reason: "vendor_lineage_unverified",
  });
  expect(learningRouteEvidence("live", pairs.slice(1)).reason).toBe(
    "insufficient_complete_pairs",
  );
  const negative = learningRouteEvidence(
    "live",
    pairs.map(({ baseline, specialist }) => ({
      baseline: specialist,
      specialist: baseline,
    })),
  );
  expect(negative.sign_test_p_two_sided).toBe(positive.sign_test_p_two_sided);
  expect(negative.reason).toBe("positive_lift_not_established");
});

function learningFixture(): LearningSuite {
  const heldOutTask = {
    task_id: "correct-count",
    domain: "code/backend",
    complexity: "light",
    request: "Change the exported count in a.ts to 1.",
  } as const;
  const pin = {
    ...heldOutTask,
    parent: "1".repeat(40),
    fix: "2".repeat(40),
    paths: ["a.ts"],
  };
  const manifest: LearningSuite["manifest"] = {
    schema: "mars.learning-suite/v1",
    split_id: "eligibility-test",
    repository: "https://example.test/code",
    tasks: [pin],
  };
  return {
    manifest,
    sha256: sha256(canonicalJson(manifest)),
    guard: createHeldOutGuard({
      schema: HELD_OUT_SPLIT_SCHEMA,
      split_id: manifest.split_id,
      tasks: [{ ...heldOutTask, role: "worker" }],
    }),
    tasks: [
      {
        pin,
        task: {
          schema: EDIT_BENCHMARK_TASK_SCHEMA,
          task_id: pin.task_id,
          category: "multi_site",
          complexity: pin.complexity,
          instruction: pin.request,
          provenance: { origin: "derived", created: "2026-01-01" },
          before: new Map([["a.ts", Buffer.from("export const count = 0;\n")]]),
          after: new Map([["a.ts", Buffer.from("export const count = 1;\n")]]),
        },
      },
    ],
  };
}

test("SDK startup errors and empty replies remain eligible failed learning trials", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-learning-eligibility-"));
  const originalPrompt = AgentSession.prototype.prompt;
  const specialistId = "scripted/specialist";
  const prompt = spyOn(AgentSession.prototype, "prompt").mockImplementation(
    async function (this: AgentSession, ...args) {
      if (this.model?.id !== specialistId)
        return originalPrompt.apply(this, args);
      const stream = this.agent.streamFn;
      this.agent.streamFn = () => {
        throw new Error("SDK stream setup failed");
      };
      try {
        return await originalPrompt.apply(this, args);
      } finally {
        this.agent.streamFn = stream;
      }
    },
  );
  try {
    const suite = learningFixture();
    const baseline = await scriptedModelRegistry(join(root, "baseline"));
    const specialist = await scriptedModelRegistry(
      join(root, "specialist"),
      specialistId,
    );
    const report = await runLearningBenchmark({
      suite,
      outDir: join(root, "out"),
      mode: "offline",
      plan: {
        schema: "mars.learning-plan/v1",
        suite_sha256: suite.sha256,
        seed: "test",
        budget_per_task: {
          max_tokens: 100_000,
          max_usd: 1,
          max_duration_ms: 30_000,
        },
        max_total_usd: 2,
        arms: {
          baseline: { model: baseline.modelId },
          specialist: {
            model: specialist.modelId,
            lineage_sha256: "0".repeat(64),
          },
        },
      },
      bindings: {
        baseline: {
          ...baseline,
          fetch: async () =>
            new Response(
              'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              { headers: { "content-type": "text/event-stream" } },
            ),
        },
        specialist: {
          ...specialist,
          fetch: async () => {
            throw new Error("Unexpected transport dispatch");
          },
        },
      },
    });
    expect(report.tasks[0]?.outcomes).toMatchObject({
      baseline: {
        status: "failed",
        failure: "no_response",
        provider_failure: null,
        turns: 4,
      },
      specialist: {
        status: "failed",
        failure: "sdk_error",
        provider_failure: null,
        turns: 0,
      },
    });
    for (const arm of Object.values(report.arms))
      expect(arm).toMatchObject({
        eligible: 1,
        solved: 0,
        failures: { runtime: 1 },
      });
    const pairCounts = {
      pairs: 1,
      excluded_provider_pairs: 0,
      ties: 1,
    };
    expect(report.paired).toMatchObject(pairCounts);
    expect(report.routing).toEqual([expect.objectContaining(pairCounts)]);
  } finally {
    prompt.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("repeated learning trials pair seeds, isolate journals and count one task vote", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-learning-repeat-"));
  try {
    const suite = learningFixture();
    const binding = await scriptedModelRegistry(root);
    const plan = {
      schema: "mars.learning-plan/v1",
      suite_sha256: suite.sha256,
      seed: "repeat-test",
      repeats: 2,
      budget_per_task: {
        max_tokens: 100_000,
        max_usd: 1,
        max_duration_ms: 30_000,
      },
      max_total_usd: 4,
      arms: {
        baseline: { model: binding.modelId },
        specialist: { model: binding.modelId, lineage_sha256: "0".repeat(64) },
      },
    };
    const model = (name: string) => {
      const profile = SCRIPTED_PROFILES[name];
      if (!profile) throw new Error("Missing test profile");
      return createScriptedEditModel({
        tasks: suite.tasks.map(({ task }) => task),
        profile,
      });
    };
    const run = async (name: string, options = plan, providerError = false) => {
      const good = model("oracle");
      const bad = model("patch-hostile");
      const specialist = model("oracle");
      const baselineSeeds = new Set<number>();
      const report = await runLearningBenchmark({
        mode: "offline",
        suite,
        plan: options,
        outDir: join(root, name),
        bindings: {
          baseline: {
            ...binding,
            async fetch(url, init) {
              baselineSeeds.add(JSON.parse(String(init?.body)).seed);
              if (baselineSeeds.size > 1) return good.fetch(url, init);
              if (providerError)
                return new Response("fixture", { status: 400 });
              return bad.fetch(url, init);
            },
          },
          specialist: { ...binding, fetch: specialist.fetch },
        },
      });
      const seeds = report.tasks.map((row) => row.seed);
      expect([...baselineSeeds]).toEqual(seeds);
      expect([...new Set(specialist.seeds())]).toEqual(seeds);
      return report;
    };
    for (const repeats of [0, 1.5, 101])
      await expect(run("invalid", { ...plan, repeats })).rejects.toThrow(
        "repeats",
      );
    await expect(run("over", { ...plan, max_total_usd: 3 })).rejects.toThrow(
      "total USD cap",
    );
    await expect(
      run("overflow", {
        ...plan,
        budget_per_task: { ...plan.budget_per_task, max_usd: Number.MAX_VALUE },
      }),
    ).rejects.toThrow("total USD cap");
    // Six attempts at 3000.05 round up to 18000.300000000003.
    const exact = await run("exact", {
      ...plan,
      repeats: 3,
      budget_per_task: { ...plan.budget_per_task, max_usd: 3000.05 },
      max_total_usd: 18000.3,
    });
    expect(exact.arms.baseline.tasks).toMatchObject({ passed: 1, unstable: 1 });
    expect(exact.paired).toMatchObject({ pairs: 1, ties: 1 });
    const first = await run("first");
    expect(await run("second")).toEqual(first);
    expect(first.policy.repeats).toBe(2);
    expect(first.tasks.map((row) => row.repeat).sort()).toEqual([0, 1]);
    expect(first.arms.baseline).toMatchObject({
      attempted: 2,
      eligible: 2,
      solved: 1,
      solve_rate: 0.5,
      wilson_95: null,
      tasks: { complete: 1, passed: 0, unstable: 1, pass_rate: 0 },
    });
    expect(first.arms.specialist.tasks).toMatchObject({
      complete: 1,
      passed: 1,
      unstable: 0,
    });
    expect(first.paired).toMatchObject({
      pairs: 1,
      wins: 1,
      underpowered: true,
    });
    expect(first.routing[0]).toMatchObject({
      pairs: 1,
      wins: 1,
      reason: "simulated",
    });
    const attempts = first.tasks.map((row) => row.outcomes.baseline);
    expect(first.arms.baseline.metered_cost_usd).toBe(
      attempts.reduce((sum, a) => sum + a.cost_usd, 0),
    );
    expect(first.arms.baseline.total_wall_ms).toBe(
      attempts.reduce((sum, a) => sum + a.turns * 100, 0),
    );
    const journals = new Set<string>();
    for (const { outcomes, repeat } of first.tasks) {
      for (const { transcript } of Object.values(outcomes)) {
        if (!transcript) throw new Error("Missing journal");
        expect(basename(transcript)).toBe(`${repeat}.jsonl`);
        expect(await Bun.file(join(root, "first", transcript)).exists()).toBe(
          true,
        );
        journals.add(transcript);
      }
    }
    expect(journals.size).toBe(4);
    expect(renderLearningReport(first)).toStartWith(
      "# MARS Bench: OVAL-1 learning report",
    );
    expect(renderLearningReport(first)).toContain(
      "Planned tasks: 1. Repeats per task: 2.",
    );
    const partial = await run("partial", plan, true);
    expect(partial.arms.baseline).toMatchObject({
      eligible: 1,
      solved: 1,
      tasks: { complete: 0, pass_rate: null },
    });
    expect(partial.paired).toMatchObject({
      pairs: 0,
      excluded_provider_pairs: 1,
    });
    expect(partial.routing[0]?.pairs).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
