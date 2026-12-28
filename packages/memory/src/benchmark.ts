import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryEntry, RequestContext } from "@mars/contracts";
import {
  createNeuralEmbeddingProvider,
  type EmbeddingProvider,
} from "./embeddings";
import { heldOutRetrievalCases } from "./held-out-retrieval";
import { createMemoryStore } from "./index";
import type {
  RetrievalMode,
  RetrievalOptions,
  RetrievalResult,
} from "./retrieval";

const now = new Date("2026-04-01T00:00:00Z");
const context = (
  project_id = "api",
  workspace_id?: string,
): RequestContext => ({
  schema_version: 1,
  request_id: "retrieval-benchmark",
  scope: {
    owner_id: "benchmark",
    project_id,
    ...(workspace_id ? { workspace_id } : {}),
  },
});
const main = context();
const foreign = context("website");
const overlay = context("api", "experimental");
const memory = (
  entry_id: string,
  fact: string,
  ctx = main,
  verified = false,
): MemoryEntry => ({
  entry_id,
  fact,
  scope: ctx.scope,
  target: "project",
  revision: 0,
  source_event_ids: verified ? ["a", "b", "c", "d"] : ["a"],
  observed_at: verified ? "2026-03-30T00:00:00Z" : "2026-01-01T00:00:00Z",
  verified_at: verified ? "2026-04-01T00:00:00Z" : null,
  supersedes: null,
  deleted: false,
});

const corpus = [
  memory("pg", "PgBouncer enforces a socket cap for PostgreSQL."),
  memory("auth", "JWT bearer credentials expire after fifteen minutes."),
  memory("build", "Webpack compiles TypeScript artifacts before delivery."),
  memory("test", "Vitest fixtures cover payment assertions."),
  memory("style", "Biome normalizes whitespace throughout the monorepo."),
  memory("ship", "Production rollout requires an approved release pipeline."),
  memory("cache", "Redis memoizes expensive lookup responses."),
  memory("retry-old", "Use exponential backoff during transient S3 errors."),
  memory(
    "retry-new",
    "Use bounded retries with jitter during transient S3 errors.",
    main,
    true,
  ),
  memory(
    "pagination",
    "Cursor pagination defaults to a page size of fifty rows.",
  ),
  memory(
    "duplicate-a",
    "Cursor pagination uses opaque continuation tokens for all activity feed requests.",
  ),
  memory(
    "duplicate-b",
    "Cursor pagination uses opaque continuation tokens for all activity feed requests by default.",
  ),
  memory(
    "budget-long",
    "Aurora exports require archived records to include a migration audit trail and full billing metadata.",
  ),
  memory("budget-small", "Aurora exports use CSV."),
  memory(
    "foreign",
    "PgBouncer PostgreSQL socket cap and client ceiling override.",
    foreign,
  ),
  memory(
    "overlay",
    "PgBouncer PostgreSQL socket cap and client ceiling override.",
    overlay,
  ),
];

export type RetrievalBenchmarkCategory =
  | "paraphrase"
  | "keyword"
  | "isolation"
  | "deduplication"
  | "recency-confidence"
  | "budget";
interface BenchmarkCase {
  category: RetrievalBenchmarkCategory;
  query: string;
  relevant: Record<string, number>;
  options?: RetrievalOptions;
}
const cases: BenchmarkCase[] = [
  {
    category: "paraphrase",
    query: "How does the relational store limit max clients?",
    relevant: { pg: 2 },
  },
  {
    category: "paraphrase",
    query: "When do sign in sessions stop working?",
    relevant: { auth: 2 },
  },
  {
    category: "paraphrase",
    query: "What emits JavaScript in the bundle step?",
    relevant: { build: 2 },
  },
  {
    category: "paraphrase",
    query: "Which regression suite checks behavior?",
    relevant: { test: 2 },
  },
  {
    category: "paraphrase",
    query: "What handles repository code style and indentation?",
    relevant: { style: 2 },
  },
  {
    category: "paraphrase",
    query: "How do we deploy and ship to production?",
    relevant: { ship: 2 },
  },
  {
    category: "paraphrase",
    query: "How do we avoid recomputing results with a warm hit?",
    relevant: { cache: 2 },
  },
  { category: "keyword", query: "PgBouncer PostgreSQL", relevant: { pg: 2 } },
  { category: "keyword", query: "Vitest", relevant: { test: 2 } },
  { category: "keyword", query: "Biome monorepo", relevant: { style: 2 } },
  { category: "keyword", query: "Redis", relevant: { cache: 2 } },
  {
    category: "isolation",
    query: "PgBouncer PostgreSQL client ceiling override",
    relevant: { pg: 2 },
  },
  {
    category: "deduplication",
    query: "Cursor pagination opaque continuation activity feed",
    relevant: { "duplicate-a": 2, "duplicate-b": 2, pagination: 1 },
  },
  {
    category: "recency-confidence",
    query: "transient S3 errors",
    relevant: { "retry-new": 2, "retry-old": 1 },
  },
  {
    category: "budget",
    query: "Aurora exports",
    relevant: { "budget-small": 2 },
    options: { maxChars: 25, maxTokens: 25 },
  },
];

export interface RetrievalBenchmarkMetrics {
  recallAt1: number;
  recallAt3: number;
  recallAt5: number;
  mrr: number;
  ndcgAt5: number;
  crossProjectLeakageRate: number;
  duplicateRate: number;
  avgLatencyMs: number;
}

export interface RetrievalBenchmarkOptions {
  embedder?: EmbeddingProvider;
}

export type RetrievalBenchmarkResult = Record<
  RetrievalMode,
  RetrievalBenchmarkMetrics & {
    byCategory: Record<RetrievalBenchmarkCategory, RetrievalBenchmarkMetrics>;
  }
>;

export async function runHeldOutRetrievalBenchmark({
  embedder = createNeuralEmbeddingProvider(),
}: RetrievalBenchmarkOptions = {}): Promise<
  Record<"bm25" | "hybrid", RetrievalBenchmarkMetrics>
> {
  const rootDir = mkdtempSync(join(tmpdir(), "mars-held-out-retrieval-"));
  try {
    const store = createMemoryStore({
      rootDir,
      now: () => now,
      embedder,
      budgets: { project: 10_000 },
    });
    try {
      await store.batch(
        main,
        0,
        heldOutRetrievalCases.map(([id, fact]) => ({
          operation: "add",
          entry: memory(id, fact),
        })),
      );
      await store.syncEmbeddings(main);
      const evaluate = async (mode: RetrievalMode) => {
        const rows: RetrievalBenchmarkMetrics[] = [];
        for (const [id, , query] of heldOutRetrievalCases) {
          const start = performance.now();
          const result = await store.retrieve(main, query, { mode, limit: 5 });
          rows.push(
            score(
              { category: "paraphrase", query, relevant: { [id]: 2 } },
              result,
              performance.now() - start,
            ),
          );
        }
        return average(rows);
      };
      return { bm25: await evaluate("bm25"), hybrid: await evaluate("hybrid") };
    } finally {
      await store.close();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

function score(
  testCase: BenchmarkCase,
  result: RetrievalResult,
  latency: number,
): RetrievalBenchmarkMetrics {
  const ids = result.hits.map((hit) => hit.entry.entry_id);
  const group = (id: string) =>
    id === "duplicate-a" || id === "duplicate-b" ? "activity-feed" : id;
  const grades = new Map(
    Object.entries(testCase.relevant).map(([id, grade]) => [group(id), grade]),
  );
  const seen = new Set<string>();
  const rankedGrades = ids.slice(0, 5).map((id) => {
    const key = group(id);
    if (seen.has(key)) return 0;
    seen.add(key);
    return grades.get(key) ?? 0;
  });
  const recall = (limit: number) =>
    rankedGrades.slice(0, limit).filter(Boolean).length / grades.size;
  const dcg = (values: number[]) =>
    values.reduce(
      (sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2),
      0,
    );
  const first = rankedGrades.findIndex(Boolean);
  return {
    recallAt1: recall(1),
    recallAt3: recall(3),
    recallAt5: recall(5),
    mrr: first < 0 ? 0 : 1 / (first + 1),
    ndcgAt5:
      dcg(rankedGrades) /
      dcg([...grades.values()].sort((a, b) => b - a).slice(0, 5)),
    crossProjectLeakageRate: Number(
      result.hits.some(
        ({ entry }) =>
          entry.scope.project_id !== main.scope.project_id ||
          entry.scope.workspace_id !== undefined ||
          entry.scope.owner_id !== main.scope.owner_id,
      ),
    ),
    duplicateRate: ids.length
      ? (ids.length - new Set(ids.map(group)).size) / ids.length
      : 0,
    avgLatencyMs: latency,
  };
}

function average(rows: RetrievalBenchmarkMetrics[]): RetrievalBenchmarkMetrics {
  const avg = (key: keyof RetrievalBenchmarkMetrics) =>
    rows.reduce((sum, row) => sum + row[key], 0) / rows.length;
  return {
    recallAt1: avg("recallAt1"),
    recallAt3: avg("recallAt3"),
    recallAt5: avg("recallAt5"),
    mrr: avg("mrr"),
    ndcgAt5: avg("ndcgAt5"),
    crossProjectLeakageRate: avg("crossProjectLeakageRate"),
    duplicateRate: avg("duplicateRate"),
    avgLatencyMs: avg("avgLatencyMs"),
  };
}

export async function runRetrievalBenchmark(
  options: RetrievalBenchmarkOptions = {},
): Promise<RetrievalBenchmarkResult> {
  const rootDir = mkdtempSync(join(tmpdir(), "mars-retrieval-benchmark-"));
  try {
    const store = createMemoryStore({
      rootDir,
      now: () => now,
      ...(options.embedder ? { embedder: options.embedder } : {}),
    });
    try {
      for (const ctx of [main, foreign, overlay]) {
        const batch = corpus.filter((entry) => entry.scope === ctx.scope);
        await store.batch(
          ctx,
          (await store.snapshot(ctx)).revision,
          batch.map((entry) => ({ operation: "add", entry })),
        );
      }
      await store.syncEmbeddings(main);
      const evaluate = async (
        mode: RetrievalMode,
      ): Promise<RetrievalBenchmarkResult[RetrievalMode]> => {
        const rows: {
          category: RetrievalBenchmarkCategory;
          metrics: RetrievalBenchmarkMetrics;
        }[] = [];
        for (const testCase of cases) {
          const start = performance.now();
          const result = await store.retrieve(main, testCase.query, {
            limit: 5,
            mode,
            ...testCase.options,
          });
          rows.push({
            category: testCase.category,
            metrics: score(testCase, result, performance.now() - start),
          });
        }
        const category = (key: RetrievalBenchmarkCategory) =>
          average(
            rows
              .filter((row) => row.category === key)
              .map((row) => row.metrics),
          );
        return {
          ...average(rows.map((row) => row.metrics)),
          byCategory: {
            paraphrase: category("paraphrase"),
            keyword: category("keyword"),
            isolation: category("isolation"),
            deduplication: category("deduplication"),
            "recency-confidence": category("recency-confidence"),
            budget: category("budget"),
          },
        };
      };
      return {
        bm25: await evaluate("bm25"),
        semantic: await evaluate("semantic"),
        hybrid: await evaluate("hybrid"),
      };
    } finally {
      await store.close();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}
