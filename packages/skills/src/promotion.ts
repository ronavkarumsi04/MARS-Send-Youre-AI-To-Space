import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  GATE_POLICY,
  meetsGatePolicy,
  type SkillGateOptions,
  type SkillGateResult,
} from "./gate";
import { acceptWithGate, describeGate } from "./gated-accept";
import type { SkillOutcomeLedger } from "./outcomes";
import { isQuarantined, type SkillOutcomeStats } from "./selection";
import {
  type MutationOptions,
  type Proposal,
  SkillError,
  type SkillStore,
} from "./store";

const risks = ["low", "medium", "high"] as const;
export type PromotionRiskLevel = (typeof risks)[number];
export interface AcceptanceRecommendation {
  proposal_id: string;
  decision: "recommend_accept" | "recommend_reject" | "needs_more_evidence";
  explanation: string;
  evidence: Pick<
    SkillGateResult,
    | "trials"
    | "wins"
    | "losses"
    | "ties"
    | "baseline_rate"
    | "candidate_rate"
    | "p_value"
    | "cost_ratio"
    | "reasons"
  > & { digest: string | null };
  risk_level: PromotionRiskLevel;
}
export interface AcceptanceRecommendationOptions {
  risk_level?: PromotionRiskLevel;
}

export function generateAcceptanceRecommendation(
  proposal: Proposal,
  gateResult: SkillGateResult | null | undefined,
  options: AcceptanceRecommendationOptions = {},
): AcceptanceRecommendation {
  if (gateResult && gateResult.proposal_id !== proposal.id)
    throw new Error("Gate verdict belongs to another proposal.");
  const intrinsic: PromotionRiskLevel = proposal.ops.some(
    (op) => op.op !== "create" && op.op !== "update",
  )
    ? "high"
    : proposal.ops.length === 1
      ? "low"
      : "medium";
  const risk_level =
    risks[
      Math.max(
        risks.indexOf(intrinsic),
        risks.indexOf(options.risk_level ?? "low"),
      )
    ] ?? "high";
  const evidence: AcceptanceRecommendation["evidence"] = {
    trials: gateResult?.trials ?? 0,
    wins: gateResult?.wins ?? 0,
    losses: gateResult?.losses ?? 0,
    ties: gateResult?.ties ?? 0,
    baseline_rate: gateResult?.baseline_rate ?? 0,
    candidate_rate: gateResult?.candidate_rate ?? 0,
    p_value: gateResult?.p_value ?? 1,
    cost_ratio: gateResult?.cost_ratio ?? 1,
    digest: gateResult?.digest ?? null,
    reasons: [...(gateResult?.reasons ?? [])],
  };
  const result = { proposal_id: proposal.id, evidence, risk_level };
  if (!gateResult)
    return {
      ...result,
      decision: "needs_more_evidence",
      explanation: "No held-out gate verdict has been recorded.",
    };
  const measured = `${evidence.trials} held-out trials: ${evidence.wins} wins, ${evidence.losses} losses, ${evidence.ties} ties; p=${evidence.p_value.toPrecision(3)}, cost ratio=${evidence.cost_ratio.toPrecision(3)}.`;
  if (meetsGatePolicy(gateResult))
    return {
      ...result,
      decision: "recommend_accept",
      explanation: `Passed the held-out skill gate. ${measured}`,
    };
  const incomplete =
    gateResult.passed ||
    evidence.reasons.some((reason) =>
      [
        "evidence-missing",
        "evidence-overlap",
        "duplicate-trial",
        "invalid-trial",
        "too-few-trials",
      ].includes(reason),
    );
  return {
    ...result,
    decision: incomplete ? "needs_more_evidence" : "recommend_reject",
    explanation: `Did not meet the skill gate policy (${evidence.reasons.join(", ") || "verdict used looser thresholds"}). ${measured}`,
  };
}

export interface PromotionAuditEntry {
  action:
    | "promotion-check"
    | "promotion-attempt"
    | "promoted"
    | "promotion-failed"
    | "monitor-check"
    | "withheld"
    | "rolled-back"
    | "archived"
    | "rollback-failed";
  recorded_at: number;
  actor: string;
  reason: string;
  proposal_id?: string;
  skill?: string;
  scope_key?: string;
  gate_digest?: string;
  revision?: string;
  version_id?: string;
  stats?: SkillOutcomeStats;
  recommendation?: AcceptanceRecommendation;
}
export interface PromotionAuditLog {
  append(entry: PromotionAuditEntry): Promise<void>;
  list(): Promise<PromotionAuditEntry[]>;
}

export function createMemoryPromotionAuditLog(): PromotionAuditLog {
  const entries: PromotionAuditEntry[] = [];
  return {
    async append(entry) {
      entries.push(structuredClone(entry));
    },
    async list() {
      return structuredClone(entries);
    },
  };
}

export function createJsonlPromotionAuditLog(
  filePath: string,
): PromotionAuditLog {
  let tail: Promise<void> = Promise.resolve();
  return {
    append(entry) {
      const line = JSON.stringify(entry, (_, value) =>
        value === Infinity ? "Infinity" : value,
      );
      const run = tail.then(async () => {
        await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
        await appendFile(filePath, `${line}\n`, { mode: 0o600 });
      });
      tail = run.catch(() => {});
      return run;
    },
    async list() {
      await tail;
      try {
        return (await readFile(filePath, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line, (key, value) =>
                key === "cost_ratio" && value === "Infinity" ? Infinity : value,
              ) as PromotionAuditEntry,
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

export interface PromotionPolicy {
  auto_promote?: boolean;
  max_risk_level?: PromotionRiskLevel;
  gate_options?: SkillGateOptions;
}
export interface PromotionOptions
  extends MutationOptions,
    AcceptanceRecommendationOptions {
  audit_log: PromotionAuditLog;
  now?: () => number;
}

export async function evaluatePromotion(
  store: SkillStore,
  ledger: SkillOutcomeLedger,
  proposalId: string,
  policy: PromotionPolicy,
  options: PromotionOptions,
) {
  const snapshot = await store.catalogSnapshot();
  const proposal = (await store.listProposals()).find(
    (entry) => entry.id === proposalId,
  );
  if (!proposal || proposal.status !== "pending")
    throw new SkillError("not-pending", "Proposal is not pending");
  const gate = ledger.gates(proposal.id).at(-1);
  const pinned = proposal.ops.some((op) =>
    snapshot.skills.some((skill) => skill.name === op.name && skill.pinned),
  );
  const recommendation = generateAcceptanceRecommendation(
    proposal,
    gate,
    pinned ? { risk_level: "high" } : options,
  );
  const audit = (
    action: PromotionAuditEntry["action"],
    reason: string,
    revision?: string,
  ) =>
    options.audit_log.append({
      action,
      reason,
      recorded_at: (options.now ?? Date.now)(),
      actor: options.actor,
      proposal_id: proposalId,
      recommendation,
      ...(gate ? { gate_digest: gate.digest } : {}),
      ...(revision === undefined ? {} : { revision }),
    });
  await audit(
    "promotion-check",
    `${recommendation.explanation} Gate: ${describeGate(proposal, ledger)}.`,
  );
  const thresholds = { ...GATE_POLICY, ...policy.gate_options };
  if (
    policy.auto_promote !== true ||
    recommendation.risk_level !== "low" ||
    risks.indexOf(recommendation.risk_level) >
      risks.indexOf(policy.max_risk_level ?? "low") ||
    !gate ||
    !meetsGatePolicy(gate) ||
    !meetsGatePolicy(gate, thresholds)
  )
    return { status: "awaiting_manual_approval" as const, recommendation };
  await audit(
    "promotion-attempt",
    "Automatic promotion enabled for a low-risk skill with a passing gate.",
  );
  let revision: string;
  try {
    ({ revision } = await acceptWithGate(store, ledger, proposalId, {
      actor: options.actor,
      source: options.source,
      expectedRevision: options.expectedRevision ?? snapshot.revision,
      ...(options.reviewId === undefined ? {} : { reviewId: options.reviewId }),
      expectedGateDigest: gate.digest,
    }));
  } catch (error) {
    await audit(
      "promotion-failed",
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  await audit("promoted", "Accepted with the held-out skill gate.", revision);
  return { status: "promoted" as const, recommendation, revision };
}

export interface SkillMonitoringConfig {
  scope_key: string;
  min_post_promotion_loads?: number;
  max_regression_drop?: number;
}
export interface SkillMonitoringOptions extends MutationOptions {
  audit_log: PromotionAuditLog;
  now?: () => number;
}

export async function monitorAndRollbackSkills(
  store: SkillStore,
  ledger: SkillOutcomeLedger,
  config: SkillMonitoringConfig,
  options: SkillMonitoringOptions,
) {
  const minLoads = z
    .number()
    .int()
    .positive()
    .parse(config.min_post_promotion_loads ?? 10);
  const maxDrop = z
    .number()
    .min(0)
    .max(1)
    .parse(config.max_regression_drop ?? 0.15);
  const { skills, revision } = await store.catalogSnapshot();
  let expectedRevision = options.expectedRevision ?? revision;
  const changes: Array<{
    skill: string;
    action: "rolled-back" | "archived";
    revision: string;
    version_id?: string;
  }> = [];
  for (const skill of skills) {
    if (skill.status !== "active") continue;
    const entry = {
      skill: skill.name,
      scope_key: config.scope_key,
      actor: options.actor,
    };
    const audit = (
      action: PromotionAuditEntry["action"],
      reason: string,
      extra: Partial<PromotionAuditEntry> = {},
    ) =>
      options.audit_log.append({
        ...entry,
        action,
        reason,
        recorded_at: (options.now ?? Date.now)(),
        ...extra,
      });
    if (skill.pinned) {
      await audit("monitor-check", "Pinned skill; automatic rollback skipped.");
      continue;
    }
    const versions = await store.listVersions(skill.name);
    const previous = versions.find(
      (version) => version.skill.content !== skill.content,
    );
    const activation = versions.find((version) =>
      ["update", "restoreVersion", "restore"].includes(version.op),
    );
    const stats = ledger
      .stats(config.scope_key, {
        name: skill.name,
        sha256: createHash("sha256").update(skill.content).digest("hex"),
        since: activation ? Date.parse(activation.ts) : skill.createdAt,
      })
      .get(skill.name);
    const quarantined = isQuarantined(stats);
    const regressed =
      stats &&
      stats.loads >= minLoads &&
      stats.baseline_loads > 0 &&
      stats.baseline_rate - stats.verified / stats.loads > maxDrop;
    const reason = quarantined
      ? "Current skill version meets the quarantine threshold."
      : regressed
        ? "Current skill version exceeds the allowed pass-rate drop."
        : "No actionable regression.";
    await audit("monitor-check", reason, stats ? { stats } : {});
    if (!quarantined && !regressed) continue;
    const mutation = {
      actor: options.actor,
      source: options.source,
      expectedRevision,
      ...(options.reviewId === undefined ? {} : { reviewId: options.reviewId }),
    };
    await audit("withheld", reason, stats ? { stats } : {});
    try {
      expectedRevision = previous
        ? await store.restoreVersion(skill.name, previous.id, mutation)
        : await store.archive(skill.name, mutation);
    } catch (error) {
      await audit(
        "rollback-failed",
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
    const action = previous ? "rolled-back" : "archived";
    const change = {
      skill: skill.name,
      action,
      revision: expectedRevision,
      ...(previous ? { version_id: previous.id } : {}),
    } as const;
    await audit(action, reason, change);
    changes.push(change);
  }
  return changes;
}
