import type { MemoryEntry } from "@mars/contracts";
import { z } from "zod";
import { cosineSimilarity } from "./embeddings";

export type RetrievalMode = "hybrid" | "semantic" | "bm25";

export interface RetrievalScores {
  bm25: number;
  semantic: number;
  confidence: number;
  recency: number;
}

export interface RetrievalOptions {
  limit?: number;
  maxChars?: number;
  maxTokens?: number;
  dedupeThreshold?: number;
  minScore?: number;
  includeProfile?: boolean;
  mode?: RetrievalMode;
  weights?: Partial<RetrievalScores>;
  recencyHalfLifeDays?: number;
  now?: Date;
}

export interface RetrievalHit {
  entry: MemoryEntry;
  score: number;
  scores: RetrievalScores;
  matchedBy: ("bm25" | "semantic")[];
}

export interface RetrievalResult {
  hits: RetrievalHit[];
  totalCandidates: number;
  deduplicatedCount: number;
  budgetOmittedCount: number;
  usedChars: number;
  estimatedTokens: number;
  mode: RetrievalMode;
}

const nonnegative = z.number().finite().nonnegative();
const count = nonnegative.int().max(Number.MAX_SAFE_INTEGER);
export const retrievalOptionsSchema = z.object({
  limit: count.default(10),
  maxChars: count.optional(),
  maxTokens: count.optional(),
  dedupeThreshold: z.number().min(0).max(1).default(0.88),
  minScore: nonnegative.default(0),
  includeProfile: z.boolean().default(true),
  mode: z.enum(["hybrid", "semantic", "bm25"]).default("hybrid"),
  weights: z
    .object({
      bm25: nonnegative.optional(),
      semantic: nonnegative.optional(),
      confidence: nonnegative.optional(),
      recency: nonnegative.optional(),
    })
    .default({}),
  recencyHalfLifeDays: z.number().finite().positive().default(30),
  now: z.date().optional(),
});

interface RetrievalCandidate {
  entry: MemoryEntry;
  bm25?: number;
  vector?: Float32Array | undefined;
}

const MATCH_SIMILARITY = 0.2;
const DAY_MS = 86_400_000;
const encoder = new TextEncoder();

export function rankRetrieval(
  candidates: RetrievalCandidate[],
  query: Float32Array | undefined,
  options: z.output<typeof retrievalOptionsSchema>,
  now: Date,
): RetrievalResult {
  const { mode, limit, weights, minScore } = options;
  const ranked = candidates
    .flatMap(({ entry, bm25 = 0, vector }) => {
      const cosine = query && vector ? cosineSimilarity(query, vector) : 0;
      const semantic = cosine >= MATCH_SIMILARITY ? cosine : 0;
      const matchedBy: RetrievalHit["matchedBy"] = [];
      if (bm25 > 0) matchedBy.push("bm25");
      if (semantic > 0) matchedBy.push("semantic");
      if (!matchedBy.length) return [];
      const confidence =
        (entry.verified_at ? 0.6 : 0) +
        (0.4 * Math.min(new Set(entry.source_event_ids).size, 4)) / 4;
      const latest = Math.max(
        Date.parse(entry.observed_at),
        entry.verified_at ? Date.parse(entry.verified_at) : -Infinity,
      );
      const ageDays = Math.max(0, now.getTime() - latest) / DAY_MS;
      const recency = 2 ** (-ageDays / options.recencyHalfLifeDays);
      const score =
        bm25 * (weights.bm25 ?? (mode === "bm25" ? 1 : 0.35)) +
        semantic * (weights.semantic ?? (mode === "semantic" ? 1 : 0.55)) +
        confidence * (weights.confidence ?? (mode === "hybrid" ? 0.07 : 0)) +
        recency * (weights.recency ?? (mode === "hybrid" ? 0.03 : 0));
      return score < minScore
        ? []
        : [
            {
              hit: {
                entry,
                score,
                scores: { bm25, semantic, confidence, recency },
                matchedBy,
              },
              vector,
            },
          ];
    })
    .sort(
      (a, b) =>
        b.hit.score - a.hit.score ||
        (a.hit.entry.entry_id < b.hit.entry.entry_id ? -1 : 1),
    );
  const result: RetrievalResult = {
    hits: [],
    totalCandidates: ranked.length,
    deduplicatedCount: 0,
    budgetOmittedCount: 0,
    usedChars: 0,
    estimatedTokens: 0,
    mode,
  };
  const seen: { fact: string; vector?: Float32Array }[] = [];
  for (const { hit, vector } of ranked) {
    if (result.hits.length >= limit) break;
    if (
      seen.some(
        (other) =>
          other.fact === hit.entry.fact ||
          (vector &&
            other.vector &&
            cosineSimilarity(vector, other.vector) >= options.dedupeThreshold),
      )
    ) {
      result.deduplicatedCount++;
      continue;
    }
    const text = result.hits.length ? `\n§\n${hit.entry.fact}` : hit.entry.fact;
    const chars = [...text].length;
    // A conservative token estimate for byte-level tokenizers; no model tokenizer is required.
    const estimatedTokens = encoder.encode(text).length;
    if (
      result.usedChars + chars > (options.maxChars ?? Infinity) ||
      result.estimatedTokens + estimatedTokens > (options.maxTokens ?? Infinity)
    ) {
      result.budgetOmittedCount++;
      continue;
    }
    seen.push({ fact: hit.entry.fact, ...(vector ? { vector } : {}) });
    result.hits.push(hit);
    result.usedChars += chars;
    result.estimatedTokens += estimatedTokens;
  }
  return result;
}
