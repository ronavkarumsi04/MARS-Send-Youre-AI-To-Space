import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import {
  createHeldOutGuard,
  HELD_OUT_SPLIT_SCHEMA,
  requestSha256,
  type TrainingLineageView,
} from "@mars/datasets";
import { GATE_POLICY, parseFrontmatter } from "@mars/skills";
import { inferFrameworks, inferLanguage, inferProblemType } from "./classify";
import {
  DEFAULT_NEAR_DUPLICATE_THRESHOLD,
  textSimilarity,
  tokenizeForSimilarity,
} from "./dedup";
import type {
  EvalComplexityLevel,
  EvalProblemType,
  EvalTaskDefinition,
  EvalTaskSplit,
} from "./schemas";

export interface CandidateSkillProfile {
  skill_name: string;
  skill_version_hash?: string;
  proposal_id?: string;
  /** Raw SKILL.md markdown content (frontmatter + procedural instructions). */
  content: string;
  /** Task IDs used to generate, refine, or demonstrate this skill (always excluded). */
  evidence_task_ids: readonly string[];
  /** Originating task request texts (always excluded by hash and near-duplicate check). */
  evidence_requests?: readonly string[];
  /** Precomputed normalized request SHA-256 hashes of originating tasks (always excluded). */
  evidence_request_sha256s?: readonly string[];
  /** Originating repository commit SHAs (always excluded). */
  evidence_commits?: readonly string[];
  /** Optional explicit overrides/hints; otherwise inferred from SKILL.md content. */
  languages?: readonly string[];
  frameworks?: readonly string[];
  problem_types?: readonly EvalProblemType[];
  tags?: readonly string[];
  repository_ids?: readonly string[];
}

export interface ExtractedSkillSignals {
  name: string;
  description: string;
  languages: string[];
  frameworks: string[];
  problem_types: EvalProblemType[];
  tags: string[];
  keywords: Set<string>;
}

export type TaskExclusionReason =
  | "not_approved"
  | "wrong_split"
  | "evidence_task_id"
  | "evidence_request"
  | "evidence_commit"
  | "near_duplicate_of_evidence"
  | "lineage_leak"
  | "below_min_relevance";

export interface ExcludedEvalTask {
  task_id: string;
  reason: TaskExclusionReason;
  detail: string;
}

export interface MatchedEvalTask {
  task: EvalTaskDefinition;
  score: number;
  reasons: string[];
}

export interface SkillTaskMatchOptions {
  /** Splits eligible for matching. Defaults to `["validation"]` (never development). */
  splits?: readonly EvalTaskSplit[];
  /** Minimum number of tasks required for a powered/sufficient evaluation (default: GATE_POLICY.min_trials = 10). */
  min_tasks?: number;
  /** Maximum number of tasks to return (default: 20). */
  max_tasks?: number;
  /** Minimum relevance score in [0, 1] required to include a task (default: 0.15). */
  min_relevance_score?: number;
  /** Near-duplicate threshold against originating evidence requests (default: 0.72). */
  evidence_near_duplicate_threshold?: number;
  /** Optional training lineage to guard against held-out leakage. */
  training_lineage?: TrainingLineageView;
  /** Prefer balanced complexity coverage (light/medium/heavy) when selecting up to max_tasks. */
  stratify_complexity?: boolean;
}

export interface SkillEvaluationSelection {
  skill_name: string;
  skill_version_hash: string;
  proposal_id?: string;
  splits: EvalTaskSplit[];
  extracted_signals: Omit<ExtractedSkillSignals, "keywords"> & {
    keyword_count: number;
  };
  selected: MatchedEvalTask[];
  excluded: ExcludedEvalTask[];
  sufficient: boolean;
  min_tasks: number;
  selection_sha256: string;
}

const KNOWN_LANGUAGES = [
  "typescript",
  "javascript",
  "python",
  "rust",
  "go",
  "java",
  "kotlin",
  "ruby",
  "php",
  "c",
  "cpp",
  "csharp",
  "swift",
  "perl",
  "shell",
  "sql",
];

function extractLanguagesFromText(text: string): string[] {
  const lower = text.toLowerCase();
  const found = new Set<string>();
  for (const lang of KNOWN_LANGUAGES) {
    const escaped = lang.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(lower)) found.add(lang);
  }
  const inferred = inferLanguage([], text);
  if (inferred !== "unknown") found.add(inferred);
  return [...found].sort();
}

export function extractSkillSignals(
  skill: CandidateSkillProfile,
): ExtractedSkillSignals {
  const frontmatter = parseFrontmatter(skill.content);
  const name = frontmatter?.name?.trim() || skill.skill_name;
  const description = frontmatter?.description?.trim() || "";
  const corpus = `${name}\n${description}\n${skill.content}`;

  const languages = [
    ...new Set([
      ...(skill.languages ?? []).map((l) => l.toLowerCase()),
      ...extractLanguagesFromText(corpus),
    ]),
  ].sort();

  const frameworks = [
    ...new Set([
      ...(skill.frameworks ?? []).map((f) => f.toLowerCase()),
      ...inferFrameworks(corpus, []),
    ]),
  ].sort();

  const inferredProblem = inferProblemType(corpus);
  const problem_types = [
    ...new Set([
      ...(skill.problem_types ?? []),
      ...(inferredProblem !== "other" ? [inferredProblem] : []),
    ]),
  ].sort() as EvalProblemType[];

  const frontmatterTags = frontmatter?.tags
    ? frontmatter.tags
        .split(",")
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    : [];
  const tags = [
    ...new Set([
      ...(skill.tags ?? []).map((t) => t.toLowerCase()),
      ...frontmatterTags,
    ]),
  ].sort();

  const keywords = new Set(tokenizeForSimilarity(corpus));
  return {
    name,
    description,
    languages,
    frameworks,
    problem_types,
    tags,
    keywords,
  };
}

function scoreTaskRelevance(
  task: EvalTaskDefinition,
  signals: ExtractedSkillSignals,
  preferredRepos: ReadonlySet<string>,
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  // 1. Language match (0.30)
  if (signals.languages.length > 0) {
    if (signals.languages.includes(task.categorization.language)) {
      score += 0.3;
      reasons.push(`language:${task.categorization.language}`);
    }
  } else {
    // Language-agnostic skill gets modest baseline compatibility
    score += 0.1;
  }

  // 2. Framework overlap (0.25)
  if (
    signals.frameworks.length > 0 &&
    task.categorization.frameworks.length > 0
  ) {
    const overlap = task.categorization.frameworks.filter((f) =>
      signals.frameworks.includes(f),
    );
    if (overlap.length > 0) {
      const ratio =
        overlap.length /
        Math.max(
          1,
          Math.min(
            signals.frameworks.length,
            task.categorization.frameworks.length,
          ),
        );
      score += 0.25 * Math.min(1, ratio);
      reasons.push(`frameworks:${overlap.join(",")}`);
    }
  }

  // 3. Problem type match (0.15)
  if (signals.problem_types.includes(task.categorization.problem_type)) {
    score += 0.15;
    reasons.push(`problem_type:${task.categorization.problem_type}`);
  }

  // 4. Tag overlap (0.10)
  if (signals.tags.length > 0 && task.categorization.tags.length > 0) {
    const overlap = task.categorization.tags.filter((t) =>
      signals.tags.includes(t),
    );
    if (overlap.length > 0) {
      score +=
        0.1 *
        Math.min(
          1,
          overlap.length /
            Math.max(
              1,
              Math.min(signals.tags.length, task.categorization.tags.length),
            ),
        );
      reasons.push(`tags:${overlap.join(",")}`);
    }
  }

  // 5. Lexical/keyword overlap between skill instructions and task request/paths (0.15)
  const taskTokens = new Set(
    tokenizeForSimilarity(`${task.request} ${task.target_paths.join(" ")}`),
  );
  if (taskTokens.size > 0 && signals.keywords.size > 0) {
    let overlapCount = 0;
    for (const tok of taskTokens) {
      if (signals.keywords.has(tok)) overlapCount++;
    }
    const coverage = overlapCount / Math.min(taskTokens.size, 25);
    if (overlapCount > 0) {
      score += 0.15 * Math.min(1, coverage);
      reasons.push(`keywords:${overlapCount}`);
    }
  }

  // 6. Preferred repository bonus (0.05)
  if (preferredRepos.size > 0 && preferredRepos.has(task.repository.id)) {
    score += 0.05;
    reasons.push(`repository:${task.repository.id}`);
  }

  return { score: Number(Math.min(1, score).toFixed(4)), reasons };
}

function selectWithStratification(
  ranked: MatchedEvalTask[],
  maxTasks: number,
): MatchedEvalTask[] {
  if (ranked.length <= maxTasks) return ranked;
  const buckets: Record<EvalComplexityLevel, MatchedEvalTask[]> = {
    light: [],
    medium: [],
    heavy: [],
  };
  for (const item of ranked) {
    buckets[item.task.complexity.level].push(item);
  }
  const chosen: MatchedEvalTask[] = [];
  const levels: EvalComplexityLevel[] = ["medium", "light", "heavy"];
  let progress = true;
  while (chosen.length < maxTasks && progress) {
    progress = false;
    for (const level of levels) {
      const next = buckets[level].shift();
      if (next && chosen.length < maxTasks) {
        chosen.push(next);
        progress = true;
      }
    }
  }
  return chosen.sort(
    (a, b) => b.score - a.score || a.task.task_id.localeCompare(b.task.task_id),
  );
}

/**
 * Automatically identify suitable unseen approved evaluation tasks for a candidate skill,
 * strictly excluding tasks used to generate the skill and any near-duplicates or lineage leaks.
 */
export function matchEvaluationTasksForSkill(
  tasks: readonly EvalTaskDefinition[],
  skill: CandidateSkillProfile,
  options: SkillTaskMatchOptions = {},
): SkillEvaluationSelection {
  const splits: EvalTaskSplit[] = [...(options.splits ?? ["validation"])];
  const allowedSplits = new Set<EvalTaskSplit>(splits);
  const minTasks = options.min_tasks ?? GATE_POLICY.min_trials;
  const maxTasks = options.max_tasks ?? Math.max(20, minTasks);
  const minRelevance = options.min_relevance_score ?? 0.15;
  const evidenceThreshold =
    options.evidence_near_duplicate_threshold ??
    DEFAULT_NEAR_DUPLICATE_THRESHOLD;

  const signals = extractSkillSignals(skill);
  const preferredRepos = new Set(skill.repository_ids ?? []);
  const evidenceIds = new Set(
    skill.evidence_task_ids.map((id) => id.trim()).filter(Boolean),
  );
  const evidenceRequestTexts = [...(skill.evidence_requests ?? [])].filter(
    (r) => r.trim().length > 0,
  );
  const evidenceRequestHashes = new Set<string>([
    ...(skill.evidence_request_sha256s ?? []),
    ...evidenceRequestTexts.map((req) => requestSha256(req)),
  ]);
  const evidenceCommits = new Set(skill.evidence_commits ?? []);

  // Optional held-out lineage guard across all candidate tasks
  const lineageLeaks = new Map<string, string>();
  if (options.training_lineage && tasks.length > 0) {
    const guard = createHeldOutGuard({
      schema: HELD_OUT_SPLIT_SCHEMA,
      split_id: `skill-match:${skill.skill_name.replace(/[^a-z0-9._:-]/gi, "-").toLowerCase()}`,
      tasks: tasks.map((task) => ({
        task_id: task.task_id,
        domain: `code/${task.categorization.language.replace(/[^a-z0-9._-]/g, "-") || "other"}`,
        role: "worker",
        complexity: task.complexity.level,
        request: task.request,
      })),
    });
    for (const leak of guard.findLeakage(options.training_lineage)) {
      lineageLeaks.set(leak.task_id, leak.reason);
    }
  }

  const excluded: ExcludedEvalTask[] = [];
  const scored: MatchedEvalTask[] = [];

  for (const task of [...tasks].sort((a, b) =>
    a.task_id.localeCompare(b.task_id),
  )) {
    if (task.status !== "approved") {
      excluded.push({
        task_id: task.task_id,
        reason: "not_approved",
        detail: `Task status is '${task.status}', expected 'approved'.`,
      });
      continue;
    }
    if (!allowedSplits.has(task.split)) {
      excluded.push({
        task_id: task.task_id,
        reason: "wrong_split",
        detail: `Task split '${task.split}' is not in allowed splits [${splits.join(", ")}].`,
      });
      continue;
    }
    if (evidenceIds.has(task.task_id)) {
      excluded.push({
        task_id: task.task_id,
        reason: "evidence_task_id",
        detail: "Task was used to generate the candidate skill.",
      });
      continue;
    }
    if (evidenceRequestHashes.has(task.request_sha256)) {
      excluded.push({
        task_id: task.task_id,
        reason: "evidence_request",
        detail:
          "Normalized task request matches an originating skill evidence task.",
      });
      continue;
    }
    if (evidenceCommits.has(task.repository.snapshot.commit)) {
      excluded.push({
        task_id: task.task_id,
        reason: "evidence_commit",
        detail:
          "Task repository snapshot commit matches an originating skill evidence commit.",
      });
      continue;
    }
    const nearEvidence = evidenceRequestTexts
      .map((req) => textSimilarity(task.request, req))
      .find((sim) => sim >= evidenceThreshold);
    if (nearEvidence !== undefined) {
      excluded.push({
        task_id: task.task_id,
        reason: "near_duplicate_of_evidence",
        detail: `Task request is a near-duplicate of an originating skill evidence request (similarity ${(nearEvidence * 100).toFixed(1)}%).`,
      });
      continue;
    }
    const leakReason = lineageLeaks.get(task.task_id);
    if (leakReason) {
      excluded.push({
        task_id: task.task_id,
        reason: "lineage_leak",
        detail: `Excluded by held-out guard (${leakReason}).`,
      });
      continue;
    }

    const { score, reasons } = scoreTaskRelevance(
      task,
      signals,
      preferredRepos,
    );
    if (score < minRelevance) {
      excluded.push({
        task_id: task.task_id,
        reason: "below_min_relevance",
        detail: `Relevance score ${score} is below threshold ${minRelevance}.`,
      });
      continue;
    }
    scored.push({ task, score, reasons });
  }

  scored.sort(
    (a, b) => b.score - a.score || a.task.task_id.localeCompare(b.task.task_id),
  );
  const selected = options.stratify_complexity
    ? selectWithStratification(scored, maxTasks)
    : scored.slice(0, maxTasks);

  const skillVersionHash = skill.skill_version_hash ?? sha256(skill.content);
  const selection_sha256 = sha256(
    canonicalJson({
      skill_name: skill.skill_name,
      skill_version_hash: skillVersionHash,
      splits,
      selected: selected.map((s) => [
        s.task.task_id,
        s.task.version,
        s.task.definition_sha256,
        s.score,
      ]),
      excluded: excluded.map((e) => [e.task_id, e.reason]),
    }),
  );

  return {
    skill_name: skill.skill_name,
    skill_version_hash: skillVersionHash,
    ...(skill.proposal_id ? { proposal_id: skill.proposal_id } : {}),
    splits,
    extracted_signals: {
      name: signals.name,
      description: signals.description,
      languages: signals.languages,
      frameworks: signals.frameworks,
      problem_types: signals.problem_types,
      tags: signals.tags,
      keyword_count: signals.keywords.size,
    },
    selected,
    excluded,
    sufficient: selected.length >= minTasks,
    min_tasks: minTasks,
    selection_sha256,
  };
}
