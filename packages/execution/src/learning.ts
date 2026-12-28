import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type Budget, exceedsUsd, type ModelConfig } from "@mars/contracts";
import type { ModelProviderRegistry } from "@mars/providers";
import {
  defaultEditFormat,
  type EditFormat,
  MARS_EDIT_FORMATS,
} from "./edit-format";

export { defaultEditFormat };

/** Outcomes needed before history outweighs the configured default. */
export const MIN_LEARNING_TRIALS = 3;
/** Consecutive failures on comparable work that move routing off a model. */
export const ESCALATE_AFTER_FAILURES = 2;
const ESCALATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Older evidence is ignored, so silently updated model aliases are re-measured. */
export const EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Verified rate a model may trail the best one by and still count as comparable. */
const QUALITY_MARGIN = 0.1;

export type TaskComplexity = "light" | "medium" | "heavy";
export type TaskCategory = "fix" | "test" | "refactor" | "docs" | "build";

export interface TaskProfile {
  complexity: TaskComplexity;
  category: TaskCategory;
}

export function estimateTaskProfile(input: {
  instruction: string;
  acceptanceCriteria?: number;
  checks?: number;
}): TaskProfile {
  const text = input.instruction.toLowerCase();
  const category: TaskCategory =
    /\b(fix|bug|error|crash|fails?|failing|broken|regression)\b/.test(text)
      ? "fix"
      : /\b(refactor|rename|restructure|migrate|clean ?up)\b/.test(text)
        ? "refactor"
        : /\b(tests?|coverage)\b/.test(text)
          ? "test"
          : /\b(docs?|document|readme|comments?)\b/.test(text)
            ? "docs"
            : "build";
  const paths = new Set(text.match(/[\w./-]+\.[a-z]{1,5}\b/g) ?? []).size;
  const score =
    (text.length > 600 ? 1 : 0) +
    (text.length > 2_000 ? 1 : 0) +
    (paths > 2 ? 1 : 0) +
    ((input.acceptanceCriteria ?? 0) + (input.checks ?? 0) > 2 ? 1 : 0) +
    (/\b(architecture|concurrency|security|across|entire|redesign)\b/.test(text)
      ? 1
      : 0);
  return {
    category,
    complexity: score === 0 ? "light" : score < 3 ? "medium" : "heavy",
  };
}

/** Changes when the configured target behind a model id changes. */
export function modelVersion(
  registry: ModelProviderRegistry,
  model: ModelConfig,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        model.providerId,
        registry.getProvider(model.providerId)?.baseUrl ?? null,
        model.model,
        model.capabilities.contextWindow,
        model.maxOutputTokens ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

export interface ToolStats {
  calls: number;
  failures: number;
  /** Repeats that could not have returned anything new. */
  unnecessary: number;
  edit_calls: number;
  edit_failures: number;
}

const EDIT_TOOLS = new Set(["mars_edit", "mars_replace", "mars_apply_patch"]);
const READ_TOOLS = new Set(["mars_read", "mars_grep", "mars_history"]);
const MUTATING_TOOLS = new Set([...EDIT_TOOLS, "mars_write", "mars_execute"]);

export function createToolTracker() {
  const stats: ToolStats = {
    calls: 0,
    failures: 0,
    unnecessary: 0,
    edit_calls: 0,
    edit_failures: 0,
  };
  const pending = new Map<string, string>();
  const reads = new Set<string>();
  const failed = new Set<string>();
  return {
    start(callId: string, name: string, args: unknown): void {
      const key = JSON.stringify([name, args]);
      pending.set(callId, key);
      stats.calls++;
      if (EDIT_TOOLS.has(name)) stats.edit_calls++;
      if (failed.has(key) || reads.has(key)) stats.unnecessary++;
    },
    end(callId: string, name: string, isError: boolean): void {
      const key = pending.get(callId);
      if (key === undefined) return;
      pending.delete(callId);
      if (isError) {
        stats.failures++;
        if (EDIT_TOOLS.has(name)) stats.edit_failures++;
        failed.add(key);
      } else if (MUTATING_TOOLS.has(name)) {
        reads.clear();
        failed.clear();
      } else if (READ_TOOLS.has(name)) reads.add(key);
    },
    snapshot: (): ToolStats => ({ ...stats }),
  };
}

export interface ExecutionRecord extends TaskProfile, ToolStats {
  task_id: string;
  model_id: string;
  model_version: string;
  edit_format: EditFormat;
  /** null until the run either fails or gets a conclusive host verdict. */
  succeeded: boolean | null;
  provider_failure: boolean;
  /** null when the spend could not be priced. */
  cost_usd: number | null;
  tokens: number;
  duration_ms: number;
  recorded_at: number;
}

/**
 * Durable per-task execution evidence. One row per task: a resumed task adds
 * its tool calls and time, and replaces the cumulative spend and outcome.
 */
export class ExecutionLedger {
  private readonly db: Database;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS task_profiles (
      scope_key TEXT NOT NULL, task_id TEXT NOT NULL,
      complexity TEXT NOT NULL, category TEXT NOT NULL,
      PRIMARY KEY (scope_key, task_id))`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS executions (
      scope_key TEXT NOT NULL, task_id TEXT NOT NULL,
      model_id TEXT NOT NULL, model_version TEXT NOT NULL,
      edit_format TEXT NOT NULL, succeeded INTEGER,
      provider_failure INTEGER NOT NULL, cost_usd REAL,
      tokens INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
      calls INTEGER NOT NULL, failures INTEGER NOT NULL,
      unnecessary INTEGER NOT NULL, edit_calls INTEGER NOT NULL,
      edit_failures INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
      PRIMARY KEY (scope_key, task_id))`);
  }

  start(scopeKey: string, taskId: string, profile: TaskProfile): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO task_profiles (scope_key, task_id, complexity, category) VALUES (?, ?, ?, ?)",
      )
      .run(scopeKey, taskId, profile.complexity, profile.category);
  }

  profile(scopeKey: string, taskId: string): TaskProfile | null {
    return this.db
      .query(
        "SELECT complexity, category FROM task_profiles WHERE scope_key = ? AND task_id = ?",
      )
      .get(scopeKey, taskId) as TaskProfile | null;
  }

  /** A task that was never `start`ed has no characteristics and is skipped. */
  record(
    scopeKey: string,
    run: Omit<ExecutionRecord, keyof TaskProfile>,
  ): void {
    this.db
      .query(
        `INSERT INTO executions (scope_key, task_id, model_id, model_version, edit_format,
          succeeded, provider_failure, cost_usd, tokens, duration_ms, calls, failures,
          unnecessary, edit_calls, edit_failures, recorded_at)
        SELECT $scope_key, $task_id, $model_id, $model_version, $edit_format,
          $succeeded, $provider_failure, $cost_usd, $tokens, $duration_ms, $calls, $failures,
          $unnecessary, $edit_calls, $edit_failures, $recorded_at
        WHERE EXISTS (SELECT 1 FROM task_profiles WHERE scope_key = $scope_key AND task_id = $task_id)
        ON CONFLICT(scope_key, task_id) DO UPDATE SET
          model_id = excluded.model_id, model_version = excluded.model_version,
          edit_format = excluded.edit_format, succeeded = excluded.succeeded,
          provider_failure = excluded.provider_failure, cost_usd = excluded.cost_usd,
          tokens = excluded.tokens, recorded_at = excluded.recorded_at,
          duration_ms = duration_ms + excluded.duration_ms,
          calls = calls + excluded.calls, failures = failures + excluded.failures,
          unnecessary = unnecessary + excluded.unnecessary,
          edit_calls = edit_calls + excluded.edit_calls,
          edit_failures = edit_failures + excluded.edit_failures`,
      )
      .run({
        ...run,
        scope_key: scopeKey,
        succeeded: run.succeeded === null ? null : Number(run.succeeded),
        provider_failure: Number(run.provider_failure),
      });
  }

  /** Newest first, within the evidence window. */
  records(scopeKey: string, now = Date.now()): ExecutionRecord[] {
    const rows = this.db
      .query(
        `SELECT * FROM executions JOIN task_profiles USING (scope_key, task_id)
         WHERE scope_key = ? AND recorded_at >= ? ORDER BY recorded_at DESC, executions.rowid DESC`,
      )
      .all(scopeKey, now - EVIDENCE_MAX_AGE_MS) as Array<
      Omit<ExecutionRecord, "succeeded" | "provider_failure"> & {
        succeeded: number | null;
        provider_failure: number;
      }
    >;
    return rows.map((row) => ({
      ...row,
      succeeded: row.succeeded === null ? null : row.succeeded === 1,
      provider_failure: row.provider_failure === 1,
    }));
  }

  close(): void {
    this.db.close();
  }
}

const sum = (rows: readonly ExecutionRecord[], value: keyof ExecutionRecord) =>
  rows.reduce((total, row) => total + Number(row[value] ?? 0), 0);

function performance(rows: readonly ExecutionRecord[]) {
  const scored = rows.filter((row) => row.succeeded !== null);
  const verified = scored.filter((row) => row.succeeded).length;
  const unpriced = scored.some((row) => row.cost_usd === null);
  return {
    trials: scored.length,
    verified,
    success_rate: scored.length ? verified / scored.length : 0,
    cost_per_verified_usd:
      verified && !unpriced ? sum(scored, "cost_usd") / verified : null,
    mean_duration_ms: scored.length
      ? sum(scored, "duration_ms") / scored.length
      : null,
    provider_failure_rate: rows.length
      ? rows.filter((row) => row.provider_failure).length / rows.length
      : 0,
    tool_failure_rate: sum(rows, "calls")
      ? sum(rows, "failures") / sum(rows, "calls")
      : 0,
    edit_failure_rate: sum(rows, "edit_calls")
      ? sum(rows, "edit_failures") / sum(rows, "edit_calls")
      : 0,
    unnecessary_call_rate: sum(rows, "calls")
      ? sum(rows, "unnecessary") / sum(rows, "calls")
      : 0,
  };
}

/** Per model version: measured performance and the kinds of work it is good at. */
export function modelProfiles(records: readonly ExecutionRecord[]) {
  const keys = new Set(
    records.map((row) => JSON.stringify([row.model_id, row.model_version])),
  );
  return [...keys].map((key) => {
    const [model_id, model_version] = JSON.parse(key) as [string, string];
    const rows = records.filter(
      (row) => row.model_id === model_id && row.model_version === model_version,
    );
    const kinds = new Set(
      rows.map((row) => `${row.category}/${row.complexity}`),
    );
    return {
      model_id,
      model_version,
      ...performance(rows),
      strengths: [...kinds].filter((kind) => {
        const stats = performance(
          rows.filter((row) => `${row.category}/${row.complexity}` === kind),
        );
        return stats.trials >= MIN_LEARNING_TRIALS && stats.success_rate >= 0.7;
      }),
    };
  });
}

/** The narrowest comparable slice with enough outcomes, else everything. */
function comparable(
  rows: readonly ExecutionRecord[],
  profile: TaskProfile,
): ExecutionRecord[] {
  const sameComplexity = rows.filter(
    (row) => row.complexity === profile.complexity,
  );
  const sameKind = sameComplexity.filter(
    (row) => row.category === profile.category,
  );
  return (
    [sameKind, sameComplexity].find(
      (slice) => performance(slice).trials >= MIN_LEARNING_TRIALS,
    ) ?? [...rows]
  );
}

export interface EditStrategyDecision {
  format: EditFormat;
  reason:
    | "insufficient_evidence"
    | "learned_effectiveness"
    | "reconsidered_poor_strategy";
}

export function selectEditStrategy(input: {
  records: readonly ExecutionRecord[];
  modelId: string;
  modelVersion: string;
  profile: TaskProfile;
  fallback: EditFormat;
  patchAvailable: boolean;
}): EditStrategyDecision {
  const rows = input.records.filter(
    (row) =>
      row.model_id === input.modelId &&
      row.model_version === input.modelVersion &&
      // An outage says nothing about how well an edit format works.
      !row.provider_failure,
  );
  const formats = [
    input.fallback,
    ...MARS_EDIT_FORMATS.filter((format) => format !== input.fallback),
  ].filter((format) => format !== "apply_patch" || input.patchAvailable);
  const measured = formats.map((format) => ({
    format,
    ...performance(
      comparable(
        rows.filter((row) => row.edit_format === format),
        input.profile,
      ),
    ),
  }));
  const enough = measured.filter((arm) => arm.trials >= MIN_LEARNING_TRIALS);
  const poor = (arm: (typeof measured)[number]) =>
    arm.success_rate < 0.5 || arm.edit_failure_rate > 0.3;
  const rank = (arms: typeof measured) =>
    [...arms].sort(
      (a, b) =>
        b.success_rate - a.success_rate ||
        a.edit_failure_rate - b.edit_failure_rate ||
        a.unnecessary_call_rate - b.unnecessary_call_rate,
    )[0];
  const good = rank(enough.filter((arm) => !poor(arm)));
  if (good) return { format: good.format, reason: "learned_effectiveness" };
  const incumbent = enough.find((arm) => arm.format === input.fallback);
  if (!incumbent)
    return { format: input.fallback, reason: "insufficient_evidence" };
  const next =
    measured.find((arm) => arm.trials < MIN_LEARNING_TRIALS) ?? rank(measured);
  return {
    format: next?.format ?? input.fallback,
    reason: "reconsidered_poor_strategy",
  };
}

export interface ModelRouteDecision {
  model_id: string;
  reason:
    | "insufficient_evidence"
    | "lowest_cost_per_verified_completion"
    | "escalated_after_failures"
    | "best_verified_rate";
}

/**
 * Chooses among the user's default route only. Paid models need both the
 * registry's `allowPaid` policy and `paidConsent`, and must fit the budget.
 * Returns null when nothing is eligible, leaving selection to the caller.
 */
export function routeModel(input: {
  registry: ModelProviderRegistry;
  records: readonly ExecutionRecord[];
  profile: TaskProfile;
  budget: Pick<Budget, "max_usd" | "max_tokens">;
  needsTools: boolean;
  paidConsent?: boolean;
  now?: number;
}): ModelRouteDecision | null {
  const { registry, profile } = input;
  const now = input.now ?? Date.now();
  const candidates = (registry.routes.default ?? []).flatMap((id) => {
    const model = registry.getModel(id);
    if (
      !model ||
      (input.needsTools && !model.capabilities.tools) ||
      registry.unavailableReason(model.providerId) !== undefined
    )
      return [];
    const version = modelVersion(registry, model);
    const rows = input.records.filter(
      (row) => row.model_id === id && row.model_version === version,
    );
    if (!model.pricing.free) {
      const { inputPerMTokUsd, outputPerMTokUsd } = model.pricing;
      if (
        !input.paidConsent ||
        !registry.policy.allowPaid ||
        inputPerMTokUsd === undefined ||
        outputPerMTokUsd === undefined
      )
        return [];
      const tokens = rows.length
        ? sum(rows, "tokens") / rows.length
        : Math.min(input.budget.max_tokens, 32_000);
      const estimate =
        (tokens * Math.max(inputPerMTokUsd, outputPerMTokUsd)) / 1_000_000;
      if (exceedsUsd(estimate, input.budget.max_usd)) return [];
    }
    const recent = rows
      .filter(
        (row) =>
          row.complexity === profile.complexity && row.succeeded !== null,
      )
      .slice(0, ESCALATE_AFTER_FAILURES);
    return [
      {
        id,
        free: model.pricing.free,
        ...performance(comparable(rows, profile)),
        failing:
          recent.length === ESCALATE_AFTER_FAILURES &&
          recent.every((row) => !row.succeeded) &&
          now - (recent[0]?.recorded_at ?? 0) <= ESCALATION_WINDOW_MS,
      },
    ];
  });
  // Untried models are explored free first, in the user's route order.
  candidates.sort((a, b) => Number(b.free) - Number(a.free));
  const healthy = candidates.filter((candidate) => !candidate.failing);
  const pool = healthy.length ? healthy : candidates;
  const escalated = healthy.length < candidates.length && healthy.length > 0;
  const proven = pool.filter((item) => item.trials >= MIN_LEARNING_TRIALS);
  const bestRate = Math.max(0, ...proven.map((item) => item.success_rate));
  const cost = (item: (typeof pool)[number]) =>
    item.cost_per_verified_usd ?? Number.MAX_VALUE;
  const cheapest = proven
    .filter(
      (item) => item.success_rate >= Math.max(0.5, bestRate - QUALITY_MARGIN),
    )
    .sort(
      (a, b) =>
        cost(a) - cost(b) ||
        (a.mean_duration_ms ?? 0) - (b.mean_duration_ms ?? 0),
    )[0];
  const untried = pool.find((item) => item.trials < MIN_LEARNING_TRIALS);
  const chosen =
    cheapest ??
    untried ??
    [...proven].sort((a, b) => b.success_rate - a.success_rate)[0];
  if (!chosen) return null;
  return {
    model_id: chosen.id,
    reason: escalated
      ? "escalated_after_failures"
      : cheapest
        ? "lowest_cost_per_verified_completion"
        : untried
          ? "insufficient_evidence"
          : "best_verified_rate",
  };
}
