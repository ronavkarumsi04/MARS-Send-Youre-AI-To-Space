import { normalizeRequest, requestSha256 } from "@mars/datasets";
import type { EvalTaskDefinition } from "./schemas";

export type DuplicateKind =
  | "exact_id"
  | "exact_request"
  | "exact_snapshot"
  | "near_duplicate";

export interface DuplicateMatch {
  existing_task_id: string;
  kind: DuplicateKind;
  similarity: number;
  reason: string;
}

export interface DuplicateCandidate {
  task_id?: string;
  request: string;
  repository_id: string;
  snapshot_commit: string;
  target_paths: readonly string[];
}

export const DEFAULT_NEAR_DUPLICATE_THRESHOLD = 0.72;

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "with",
  "this",
  "from",
  "into",
  "when",
  "then",
  "should",
  "must",
  "have",
  "will",
  "make",
  "ensure",
]);

function normalizeToken(token: string): string {
  if (
    token.length >= 4 &&
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("us") &&
    !token.endsWith("is")
  ) {
    return token.slice(0, -1);
  }
  return token;
}

export function tokenizeForSimilarity(text: string): string[] {
  return normalizeRequest(text)
    .replace(/[^a-z0-9_./-]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token))
    .map(normalizeToken);
}

function shingles(tokens: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const token of tokens) out.add(`1:${token}`);
  for (let i = 0; i + 1 < tokens.length; i++) {
    out.add(`2:${tokens[i]}_${tokens[i + 1]}`);
  }
  return out;
}

export function jaccardSimilarity(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number {
  if (left.size === 0 && right.size === 0) return 1;
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const item of left) {
    if (right.has(item)) intersection++;
  }
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export function textSimilarity(left: string, right: string): number {
  return jaccardSimilarity(
    shingles(tokenizeForSimilarity(left)),
    shingles(tokenizeForSimilarity(right)),
  );
}

function taskFeatureSet(input: {
  request: string;
  repository_id: string;
  target_paths: readonly string[];
}): Set<string> {
  const features = shingles(tokenizeForSimilarity(input.request));
  for (const path of input.target_paths) {
    features.add(`path:${input.repository_id}:${path.toLowerCase()}`);
  }
  return features;
}

export function detectDuplicates(
  candidate: DuplicateCandidate,
  existing: readonly EvalTaskDefinition[],
  options: { nearDuplicateThreshold?: number; ignoreTaskId?: string } = {},
): DuplicateMatch[] {
  const threshold =
    options.nearDuplicateThreshold ?? DEFAULT_NEAR_DUPLICATE_THRESHOLD;
  const candidateReqSha = requestSha256(candidate.request);
  const candidatePathsKey = [...candidate.target_paths].sort().join("\0");
  const candidateFeatures = taskFeatureSet(candidate);
  const matches: DuplicateMatch[] = [];

  for (const task of existing) {
    if (options.ignoreTaskId && task.task_id === options.ignoreTaskId) continue;

    if (candidate.task_id && task.task_id === candidate.task_id) {
      matches.push({
        existing_task_id: task.task_id,
        kind: "exact_id",
        similarity: 1,
        reason: `Task id '${task.task_id}' already exists.`,
      });
      continue;
    }

    if (task.request_sha256 === candidateReqSha) {
      matches.push({
        existing_task_id: task.task_id,
        kind: "exact_request",
        similarity: 1,
        reason: `Normalized request matches existing task '${task.task_id}'.`,
      });
      continue;
    }

    const existingPathsKey = [...task.target_paths].sort().join("\0");
    if (
      task.repository.id === candidate.repository_id &&
      task.repository.snapshot.commit === candidate.snapshot_commit &&
      existingPathsKey === candidatePathsKey
    ) {
      matches.push({
        existing_task_id: task.task_id,
        kind: "exact_snapshot",
        similarity: 1,
        reason: `Same repository snapshot (${candidate.repository_id}@${candidate.snapshot_commit.slice(0, 8)}) and target paths as '${task.task_id}'.`,
      });
      continue;
    }

    const similarity = jaccardSimilarity(
      candidateFeatures,
      taskFeatureSet({
        request: task.request,
        repository_id: task.repository.id,
        target_paths: task.target_paths,
      }),
    );
    if (similarity >= threshold) {
      matches.push({
        existing_task_id: task.task_id,
        kind: "near_duplicate",
        similarity: Number(similarity.toFixed(4)),
        reason: `Near-duplicate of '${task.task_id}' (similarity ${(similarity * 100).toFixed(1)}% >= ${(threshold * 100).toFixed(1)}%).`,
      });
    }
  }

  return matches.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      a.existing_task_id.localeCompare(b.existing_task_id),
  );
}

export interface RepositoryDuplicatePair {
  left_task_id: string;
  right_task_id: string;
  kind: DuplicateKind;
  similarity: number;
  reason: string;
}

export function findRepositoryDuplicates(
  tasks: readonly EvalTaskDefinition[],
  options: { nearDuplicateThreshold?: number } = {},
): RepositoryDuplicatePair[] {
  const ordered = [...tasks].sort((a, b) => a.task_id.localeCompare(b.task_id));
  const pairs: RepositoryDuplicatePair[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const left = ordered[i] as EvalTaskDefinition;
    const rest = ordered.slice(i + 1);
    const hits = detectDuplicates(
      {
        task_id: left.task_id,
        request: left.request,
        repository_id: left.repository.id,
        snapshot_commit: left.repository.snapshot.commit,
        target_paths: left.target_paths,
      },
      rest,
      options,
    );
    for (const hit of hits) {
      pairs.push({
        left_task_id: left.task_id,
        right_task_id: hit.existing_task_id,
        kind: hit.kind,
        similarity: hit.similarity,
        reason: hit.reason,
      });
    }
  }
  return pairs;
}
