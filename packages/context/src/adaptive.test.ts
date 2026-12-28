import { describe, expect, test } from "bun:test";
import {
  allocateContextBudget,
  type ContextOutcomeRecord,
  ContextOutcomeRecordSchema,
  compactContext,
  createContextOutcomeTracker,
  evaluateContextStrategies,
  selectTaskContext,
  utf8ByteTokenCounter,
} from "./index";

function run(
  run_id: string,
  overrides: Partial<ContextOutcomeRecord> = {},
): ContextOutcomeRecord {
  return {
    run_id,
    model_id: "test-model",
    provider: "fixture",
    task_category: "bugfix",
    strategy_id: "default",
    succeeded: true,
    verified: true,
    total_tokens: 100,
    memories: [
      { id: "useful", tokens: 15, influenced: true },
      { id: "noise", tokens: 10, influenced: false },
    ],
    files: [
      { path: "src/app.ts", tokens: 25, referenced: false, edited: true },
    ],
    skills: [{ id: "unused-skill", tokens: 5, used: false }],
    graph_nodes: [{ id: "used-node", tokens: 5, referenced: true }],
    ...overrides,
  };
}

describe("adaptive context", () => {
  test("observes usage and reports absent-run lift without inventing a baseline", () => {
    const tracker = createContextOutcomeTracker([
      run("one"),
      run("two"),
      run("three", {
        succeeded: false,
        verified: false,
        memories: [],
      }),
    ]);
    expect(tracker.memoryInfluenceStats()[0]).toMatchObject({
      id: "useful",
      retrieval_count: 2,
      influence_rate: 1,
      average_tokens: 15,
      success_rate_when_present: 1,
      success_rate_when_absent: 0,
      lift: 1,
    });
    expect(tracker.fileRelevanceStats()[0]).toMatchObject({
      edit_rate: 1,
      reference_rate: 0,
      relevance_score: 1,
    });
    expect(tracker.identifyUnnecessaryContext()).toEqual({
      items: [
        {
          lane: "memories",
          id: "noise",
          samples: 2,
          relevance: 0,
          estimated_wasted_tokens: 20,
        },
        {
          lane: "skills",
          id: "unused-skill",
          samples: 3,
          relevance: 0,
          estimated_wasted_tokens: 15,
        },
      ],
      estimated_wasted_tokens: 35,
    });
    expect(
      createContextOutcomeTracker([run("one")]).memoryInfluenceStats()[0]?.lift,
    ).toBeNull();
    expect(createContextOutcomeTracker().records()).toEqual([]);
    expect(
      ContextOutcomeRecordSchema.safeParse(run("bad", { total_tokens: -1 }))
        .success,
    ).toBe(false);
    expect(
      ContextOutcomeRecordSchema.safeParse(
        run("bad", { memories: [...run("a").memories, ...run("a").memories] }),
      ).success,
    ).toBe(false);
  });

  test("moves budget from wasteful to useful lanes, obeys caps, and handles zero budget", () => {
    const input = { total_tokens: 100, task_category: "bugfix" } as const;
    const prior = allocateContextBudget(input);
    const tracker = createContextOutcomeTracker([run("one"), run("two")]);
    const adaptive = allocateContextBudget({ ...input, tracker });
    expect(adaptive.skills).toBeLessThan(prior.skills);
    expect(adaptive.files).toBeGreaterThan(prior.files);
    expect(
      allocateContextBudget({ ...input, tracker, task_category: "docs" }),
    ).toEqual(allocateContextBudget({ ...input, task_category: "docs" }));
    const bounded = allocateContextBudget({
      ...input,
      bounds: { files: { min: 6, max: 7 }, skills: { max: 0 } },
    });
    expect(bounded.files).toBe(7);
    expect(bounded.skills).toBe(0);
    expect(Object.values(bounded).reduce((a, b) => a + b)).toBe(100);
    expect(
      Object.values(allocateContextBudget({ ...input, total_tokens: 0 })),
    ).toEqual([0, 0, 0, 0, 0]);
    expect(() =>
      allocateContextBudget({
        ...input,
        total_tokens: 0,
        bounds: { files: { min: 1 } },
      }),
    ).toThrow(RangeError);
  });

  test("selects matching files and distinguishes duplicate, unnecessary and budget drops", () => {
    const out = selectTaskContext({
      task_category: "bugfix",
      query: "repair parser",
      mentioned_files: ["src/app.ts"],
      total_tokens: 100,
      tracker: createContextOutcomeTracker([run("one"), run("two")]),
      candidates: {
        memories: [
          { id: "noise", text: "historical noise" },
          { id: "useful", text: "parser behavior" },
        ],
        files: [
          { id: "direct", path: "src/app.ts", text: "current parser" },
          { id: "dup", path: "src/app.ts", text: "old parser" },
          { id: "huge", text: "x".repeat(1000), tokens: 1 },
        ],
      },
    });
    expect(out.selected.files.map(({ id }) => id)).toEqual(["direct"]);
    expect(out.selected.memories.map(({ id }) => id)).toEqual(["useful"]);
    expect(out.dropped).toEqual(
      expect.arrayContaining([
        { lane: "files", id: "dup", reason: "duplicate" },
        { lane: "memories", id: "noise", reason: "unnecessary" },
        { lane: "files", id: "huge", reason: "budget" },
      ]),
    );
    expect(out.used_tokens + out.remaining_tokens).toBe(100);
    expect(
      selectTaskContext({
        task_category: "general",
        total_tokens: 5,
        query: "",
        candidates: {},
      }).used_tokens,
    ).toBe(0);
  });

  test("compacts duplicate and optional prose without dropping critical detail", () => {
    const evidence =
      "src/parser.ts\nTypeError: unexpected span\n    at parse (src/parser.ts:3:1)\nfunction parse(input: string)\nMust not normalize";
    const out = compactContext({
      items: [
        { id: "prose", text: "word ".repeat(100) },
        { id: "evidence", text: evidence },
        { id: "copy", text: evidence },
        { id: "pinned", text: "literal", critical: true },
      ],
      max_tokens: Buffer.byteLength(`${evidence}\nliteral`),
      token_counter: utf8ByteTokenCounter,
    });
    expect(out.text).toBe(`${evidence}\nliteral`);
    expect(out.preserved_critical_ids).toEqual(["evidence", "copy", "pinned"]);
    expect(out.dropped_ids).toEqual(["prose"]);
    expect(out.compression_ratio).toBeLessThan(1);
    expect(compactContext({ items: [], max_tokens: 0 }).text).toBe("");
    expect(() =>
      compactContext({
        items: [{ id: "critical", text: "Must retain", critical: true }],
        max_tokens: 0,
      }),
    ).toThrow(RangeError);
  });

  test("recommends token savings only at matching completion quality per model", () => {
    const report = evaluateContextStrategies([
      run("one"),
      run("two", { strategy_id: "compact", total_tokens: 75 }),
      run("three", {
        strategy_id: "tiny",
        total_tokens: 30,
        succeeded: false,
        verified: false,
      }),
      run("four", {
        model_id: "another",
        strategy_id: "tiny",
        total_tokens: 40,
      }),
    ]);
    expect(
      Object.fromEntries(
        report.recommendations.map(({ model_id, strategy_id }) => [
          model_id,
          strategy_id,
        ]),
      ),
    ).toEqual({ "test-model": "compact", another: "tiny" });
    expect(
      report.strategies.find(({ strategy_id }) => strategy_id === "compact"),
    ).toMatchObject({
      avg_tokens: 75,
      verified_rate: 1,
      tokens_per_verified_success: 75,
    });
    expect(evaluateContextStrategies([])).toEqual({
      strategies: [],
      recommendations: [],
    });
    expect(
      evaluateContextStrategies([run("bad", { succeeded: false })])
        .recommendations,
    ).toEqual([]);
  });
});
