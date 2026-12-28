import { expect, test } from "bun:test";
import { runRetrievalBenchmark } from "./index";

test("hybrid benchmark improves paraphrase recall and rank without hurting exact terms or scope isolation", async () => {
  const { bm25, semantic, hybrid } = await runRetrievalBenchmark();
  expect(hybrid.byCategory.paraphrase.recallAt3).toBeGreaterThan(
    bm25.byCategory.paraphrase.recallAt3,
  );
  expect(hybrid.byCategory.paraphrase.mrr).toBeGreaterThan(
    bm25.byCategory.paraphrase.mrr,
  );
  expect(hybrid.byCategory.keyword.recallAt1).toBeGreaterThanOrEqual(
    bm25.byCategory.keyword.recallAt1,
  );
  expect(hybrid.byCategory.keyword.mrr).toBeGreaterThanOrEqual(
    bm25.byCategory.keyword.mrr,
  );
  expect(hybrid.byCategory.deduplication.duplicateRate).toBeLessThan(
    bm25.byCategory.deduplication.duplicateRate,
  );
  expect(hybrid.byCategory["recency-confidence"].ndcgAt5).toBe(1);
  expect(hybrid.byCategory.budget.recallAt1).toBe(1);
  for (const result of [bm25, semantic, hybrid]) {
    expect(result.crossProjectLeakageRate).toBe(0);
    expect(result.byCategory.isolation.recallAt1).toBe(1);
    expect(result.avgLatencyMs).toBeGreaterThanOrEqual(0);
  }
});
