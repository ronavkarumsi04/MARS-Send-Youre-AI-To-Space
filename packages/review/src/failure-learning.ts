import { createHash, randomUUID } from "node:crypto";
import { redactData } from "@mars/contracts";
import { LearningStore } from "./learning-store";

interface FailureScope {
  projectId: string;
  workspaceId?: string;
  files?: readonly string[];
}

export interface FailedTrajectory extends FailureScope {
  sessionId: string;
  taskId: string;
  instruction: string;
  transcript: unknown;
  errorMessage?: string;
  errorCode?: string;
  exitCode?: number;
  toolCalls?: readonly { tool: string; command?: string; error?: string }[];
  occurredAt?: number;
}

export interface FailureCause {
  category: "model_mistake" | "infrastructure" | "environment" | "unknown";
  cause: string;
  transient: boolean;
  confidence: number;
  reason: string;
}

const causes = [
  ["infrastructure", "rate_limit", /rate.limit|too many requests|^429$/i],
  [
    "infrastructure",
    "network_timeout",
    /(?:network|connection|request).{0,20}tim(?:ed? ?out|eout)|etimedout|econnreset|econnrefused|^timeout$/i,
  ],
  [
    "infrastructure",
    "provider_outage",
    /provider_error|sdk_error|service unavailable|^50[234]$/i,
  ],
  [
    "infrastructure",
    "sandbox_unavailable",
    /sandbox.*(?:unavailable|offline)|candidate revision could not be acquired|^unavailable$|^internal$/i,
  ],
  [
    "environment",
    "environment_unavailable",
    /budget_exhausted|deadline_exceeded|approval required|permission denied|check unavailable|command not found|enoent|inconclusive/i,
  ],
  ["model_mistake", "type_error", /type.?error|\bts\d{4}\b|not assignable/i],
  ["model_mistake", "syntax_error", /syntax.?error|unexpected token/i],
  [
    "model_mistake",
    "invalid_edit",
    /invalid.edit|patch (?:failed|does not apply)|could not apply patch|required file (?:content mismatch|missing)|tool call written as text/i,
  ],
  ["model_mistake", "tool_loop", /tool.loop|repeated tool calls/i],
  [
    "model_mistake",
    "test_failure",
    /test.failure|assertionerror|tests? fail|\bfailed\b.*\btests?\b/i,
  ],
  ["model_mistake", "command_failure", /command.failure|non.zero exit/i],
] as const;

export function classifyFailureCause(
  trajectory: FailedTrajectory,
): FailureCause {
  const diagnostics = [
    trajectory.errorMessage,
    trajectory.errorCode,
    ...(trajectory.toolCalls ?? []).map((call) => call.error),
  ].filter((part): part is string => Boolean(part));
  for (const [category, cause, pattern] of causes) {
    if (!diagnostics.some((part) => pattern.test(part))) continue;
    return {
      category,
      cause,
      transient: category !== "model_mistake",
      confidence: category === "model_mistake" ? 0.8 : 0.9,
      reason: `Failure diagnostics matched ${cause}.`,
    };
  }
  if (trajectory.exitCode && trajectory.toolCalls?.some((call) => call.command))
    return {
      category: "model_mistake",
      cause: trajectory.toolCalls.some((call) => call.tool === "host_test")
        ? "test_failure"
        : "command_failure",
      transient: false,
      confidence: 0.6,
      reason: "A recorded command exited unsuccessfully.",
    };
  return {
    category: "unknown",
    cause: "unknown",
    transient: false,
    confidence: 0,
    reason: "No recognized failure diagnostics.",
  };
}

function normalize(value: string) {
  return value
    .toLowerCase()
    .replace(/\b\d+\b/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractUnsuccessfulApproach(trajectory: FailedTrajectory) {
  const safe = redactData(trajectory);
  const cause = classifyFailureCause(safe);
  const calls = safe.toolCalls ?? [];
  const failingCalls = calls.filter((call) => call.error || call.command);
  const tools = [
    ...new Set(
      (failingCalls.length ? failingCalls : calls).map(({ tool, command }) =>
        [tool, command?.slice(0, 180)].filter(Boolean).join(": "),
      ),
    ),
  ]
    .sort()
    .slice(0, 8);
  const files = [...new Set(safe.files ?? [])].sort().slice(0, 16);
  const diagnostic =
    safe.errorMessage ||
    safe.toolCalls?.find((call) => call.error)?.error ||
    safe.errorCode ||
    cause.cause;
  const signature = createHash("sha256")
    .update(
      JSON.stringify([
        cause.cause,
        tools.map(normalize),
        normalize(diagnostic.slice(0, 240)),
      ]),
    )
    .digest("hex");
  const approach = [
    tools.length
      ? `Tools: ${tools.join("; ")}`
      : safe.instruction.slice(0, 180),
    `Failure: ${diagnostic.slice(0, 240)}`,
    ...(files.length ? [`Files: ${files.join(", ")}`] : []),
  ]
    .join(" — ")
    .slice(0, 800);
  return { signature, approach };
}

export interface FailureRepair extends FailureScope {
  taskId: string;
  sessionId: string;
  signature?: string;
  repairStrategy: string;
  resolvedAt?: number;
}

export interface FailureRecommendation extends FailureScope {
  id: string;
  signature: string;
  cause: FailureCause;
  avoidApproach: string;
  recommendedStrategy: string;
  occurrences: number;
  status: "candidate" | "active" | "suppressed" | "expired";
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  appliedCount: number;
  successCount: number;
  repeatFailureCount: number;
  effectiveness: number;
}

interface FailureRecord {
  trajectory: FailedTrajectory & { occurredAt: number };
  cause: FailureCause;
  signature: string;
  approach: string;
  recommendationId?: string;
  repair?: FailureRepair;
}

interface Outcome {
  avoidedRepeatFailure: boolean;
  taskId?: string;
  recordedAt?: number;
}

const day = 86_400_000;

function sameScope(a: FailureScope, b: FailureScope) {
  return a.projectId === b.projectId && a.workspaceId === b.workspaceId;
}

function current(rec: FailureRecommendation, now: number) {
  return rec.expiresAt <= now ? { ...rec, status: "expired" as const } : rec;
}

function tokens(text: string) {
  return new Set(text.toLowerCase().match(/[\w.-]{3,}/g) ?? []);
}

export class FailureLearningStore {
  private readonly store;
  private readonly now;
  private readonly candidateTtl;
  private readonly activeTtl;
  private readonly minOccurrences;

  constructor(options: {
    rootDir: string;
    now?: () => number;
    candidateTtlMs?: number;
    activeTtlMs?: number;
    minOccurrences?: number;
  }) {
    this.now = options.now ?? Date.now;
    this.candidateTtl = options.candidateTtlMs ?? 7 * day;
    this.activeTtl = options.activeTtlMs ?? 90 * day;
    this.minOccurrences = Math.max(2, options.minOccurrences ?? 2);
    this.store = new LearningStore(options.rootDir, "failures.json", () => ({
      failures: [] as FailureRecord[],
      recommendations: [] as FailureRecommendation[],
      evaluated: [] as { recommendationId: string; taskId: string }[],
    }));
  }

  recordFailure(input: FailedTrajectory) {
    const trajectory = redactData({
      ...input,
      occurredAt: input.occurredAt ?? this.now(),
    });
    const cause = classifyFailureCause(trajectory);
    const failure = {
      trajectory,
      cause,
      ...extractUnsuccessfulApproach(trajectory),
    };
    return this.store.update((state) => {
      const record: FailureRecord = failure;
      state.failures.push(record);
      if (cause.category !== "model_mistake" || cause.transient) return record;
      const { projectId, workspaceId, occurredAt: at } = trajectory;
      const files = [...new Set(trajectory.files ?? [])].sort();
      let rec = state.recommendations.find(
        (candidate) =>
          sameScope(candidate, trajectory) &&
          candidate.signature === record.signature &&
          JSON.stringify(candidate.files) === JSON.stringify(files) &&
          candidate.expiresAt > at,
      );
      if (!rec) {
        rec = {
          id: randomUUID(),
          signature: record.signature,
          cause,
          projectId,
          ...(workspaceId === undefined ? {} : { workspaceId }),
          files,
          avoidApproach: record.approach,
          recommendedStrategy: `Investigate the ${cause.cause.replaceAll("_", " ")} before trying a different approach; verify the change with the failing check.`,
          occurrences: 0,
          status: "candidate",
          createdAt: at,
          updatedAt: at,
          expiresAt: at + this.candidateTtl,
          appliedCount: 0,
          successCount: 0,
          repeatFailureCount: 0,
          effectiveness: 0,
        };
        state.recommendations.push(rec);
      }
      record.recommendationId = rec.id;
      rec.occurrences++;
      rec.updatedAt = Math.max(at, rec.updatedAt);
      if (
        rec.status !== "suppressed" &&
        rec.occurrences >= this.minOccurrences
      ) {
        rec.status = "active";
        rec.expiresAt = rec.updatedAt + this.activeTtl;
      }
      return record;
    });
  }

  recordRepair(input: FailureRepair) {
    const repair = redactData({
      ...input,
      resolvedAt: input.resolvedAt ?? this.now(),
    });
    if (!repair.repairStrategy.trim()) return Promise.resolve([]);
    return this.store.update((state) => {
      const updated = new Set<FailureRecommendation>();
      for (const failure of state.failures) {
        const { trajectory } = failure;
        if (
          failure.repair ||
          !sameScope(trajectory, repair) ||
          trajectory.taskId !== repair.taskId ||
          trajectory.sessionId !== repair.sessionId ||
          trajectory.occurredAt > repair.resolvedAt ||
          (repair.signature !== undefined &&
            failure.signature !== repair.signature)
        )
          continue;
        failure.repair = repair;
        const rec = state.recommendations.find(
          ({ id }) => id === failure.recommendationId,
        );
        if (
          !rec ||
          rec.status === "suppressed" ||
          rec.expiresAt <= repair.resolvedAt
        )
          continue;
        rec.status = "active";
        rec.recommendedStrategy = repair.repairStrategy.slice(0, 800);
        rec.updatedAt = Math.max(rec.updatedAt, repair.resolvedAt);
        rec.expiresAt = rec.updatedAt + this.activeTtl;
        updated.add(rec);
      }
      return [...updated];
    });
  }

  async listRecommendations() {
    const { recommendations } = await this.store.read();
    return recommendations.map((rec) => current(rec, this.now()));
  }

  evaluateStrategy(recommendationId: string, outcome: Outcome) {
    return this.store.update((state) => {
      const rec = state.recommendations.find(
        ({ id }) => id === recommendationId,
      );
      if (!rec) return undefined;
      const at = outcome.recordedAt ?? this.now();
      if (rec.status !== "active" || rec.expiresAt <= at)
        return current(rec, at);
      if (outcome.taskId) {
        const taskId = redactData(outcome.taskId);
        if (
          state.evaluated.some(
            (entry) =>
              entry.recommendationId === rec.id && entry.taskId === taskId,
          )
        )
          return rec;
        state.evaluated.push({ recommendationId: rec.id, taskId });
      }
      rec.appliedCount++;
      if (outcome.avoidedRepeatFailure) rec.successCount++;
      else rec.repeatFailureCount++;
      rec.effectiveness = rec.successCount / rec.appliedCount;
      rec.updatedAt = Math.max(rec.updatedAt, at);
      if (rec.repeatFailureCount >= 2 && rec.effectiveness < 0.5)
        rec.status = "suppressed";
      return rec;
    });
  }

  async retrieveRelevant(
    input: FailureScope & { query: string; limit?: number },
  ) {
    const target = redactData(input);
    const query = tokens(target.query);
    const fileSet = new Set(target.files);
    const now = this.now();
    return (await this.listRecommendations())
      .filter(
        (rec) =>
          rec.status === "active" &&
          rec.projectId === target.projectId &&
          (rec.workspaceId === undefined ||
            rec.workspaceId === target.workspaceId),
      )
      .flatMap((rec) => {
        const files = (rec.files ?? []).filter(
          (path) => fileSet.has(path) || query.has(path.toLowerCase()),
        ).length;
        if (fileSet.size && rec.files?.length && !files) return [];
        const terms = [
          ...tokens(`${rec.avoidApproach} ${rec.cause.cause}`),
        ].filter((token) => query.has(token)).length;
        if (!files && !terms) return [];
        const score =
          files * 4 +
          terms +
          rec.effectiveness +
          1 / (1 + Math.max(0, now - rec.updatedAt) / day);
        return [{ rec, score }];
      })
      .sort((a, b) => b.score - a.score || a.rec.id.localeCompare(b.rec.id))
      .slice(0, Math.max(0, target.limit ?? 5))
      .map(({ rec }) => rec);
  }
}
