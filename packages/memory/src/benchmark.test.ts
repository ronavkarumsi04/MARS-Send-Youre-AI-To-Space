import { expect, test } from "bun:test";
import {
  createLocalEmbeddingProvider,
  createNeuralEmbeddingProvider,
  runHeldOutRetrievalBenchmark,
  runRetrievalBenchmark,
} from "./index";

test("hybrid subword baseline preserves exact terms, deduplicates and isolates scope", async () => {
  const { bm25, semantic, hybrid } = await runRetrievalBenchmark({
    embedder: createLocalEmbeddingProvider(),
  });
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

test("held-out runner reports ranking metrics for both modes", async () => {
  const result = await runHeldOutRetrievalBenchmark({
    embedder: createLocalEmbeddingProvider(),
  });
  for (const metrics of [result.bm25, result.hybrid]) {
    expect(metrics.recallAt3).toBeGreaterThanOrEqual(metrics.recallAt1);
    expect(metrics.recallAt5).toBeGreaterThanOrEqual(metrics.recallAt3);
    expect(metrics.ndcgAt5).toBeGreaterThan(0);
  }
});

test.skipIf(!process.env.MARS_TEST_NEURAL_EMBEDDINGS)(
  "pinned MiniLM improves held-out paraphrase retrieval over BM25",
  async () => {
    const { bm25, hybrid } = await runHeldOutRetrievalBenchmark({
      embedder: createNeuralEmbeddingProvider({ localFilesOnly: true }),
    });
    expect(hybrid.recallAt3).toBeGreaterThan(bm25.recallAt3);
    expect(hybrid.mrr).toBeGreaterThan(bm25.mrr);
  },
  30_000,
);
