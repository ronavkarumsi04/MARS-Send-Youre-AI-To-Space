import type { RequestContext, SkillRecord } from "@mars/contracts";
import {
  acceptWithGate,
  decidingGate,
  describeGate,
  gateRequired,
  helpfulness,
  isQuarantined,
  meetsGatePolicy,
  type Proposal,
  reviewIdFromSource,
  SkillError,
  type SkillGateResult,
  type SkillOutcomeFilter,
  type SkillOutcomeLedger,
  type SkillStore,
  skillVersionStats,
} from "@mars/skills";
import type {
  SkillProposalAcceptParams,
  SkillProposalListParams,
  SkillProposalRejectParams,
  SkillProposalView,
  SkillReviewUndoParams,
  SkillReviewUndoResult,
  SkillView,
} from "./protocol";
import { WorkbenchError } from "./server";

/** Operator surface over the host's skill store and outcome ledger (the same files `mars skills` uses). */
export interface WorkbenchSkillOperator {
  store: SkillStore;
  ledger: SkillOutcomeLedger;
}

const finiteOrNull = (value: number) => (Number.isFinite(value) ? value : null);

function gateView(result: SkillGateResult) {
  const p = finiteOrNull(result.p_value);
  return {
    passed: result.passed,
    meets_policy: meetsGatePolicy(result),
    reasons: result.reasons,
    trials: result.trials,
    wins: result.wins,
    losses: result.losses,
    ties: result.ties,
    p_value: p === null ? null : Math.min(1, Math.max(0, p)),
    cost_ratio: finiteOrNull(result.cost_ratio),
    digest: result.digest,
  };
}

function proposalView(
  proposal: Proposal,
  ledger: SkillOutcomeLedger,
): SkillProposalView {
  const latest = ledger.gates(proposal.id).at(-1);
  const required = gateRequired(proposal.ops);
  return {
    proposal_id: proposal.id,
    source: proposal.source,
    review_id: reviewIdFromSource(proposal.source) ?? null,
    rationale: proposal.rationale,
    status: proposal.status,
    ...(proposal.reason === undefined ? {} : { reason: proposal.reason }),
    operations: proposal.ops.map((op) => ({
      op: op.op,
      name: op.name,
      ...("content" in op ? { content: op.content } : {}),
      ...("pinned" in op ? { pinned: op.pinned } : {}),
      ...("versionId" in op ? { version_id: op.versionId } : {}),
    })),
    gate: {
      required,
      cleared: !required || decidingGate(ledger, proposal.id) !== null,
      summary: describeGate(proposal, ledger),
      latest: latest ? gateView(latest) : null,
    },
  };
}

function translate(error: unknown): never {
  if (!(error instanceof SkillError)) throw error;
  switch (error.code) {
    case "not-found":
      throw new WorkbenchError("not_found");
    case "invalid":
    case "invalid-content":
    case "empty":
    case "frontmatter":
    case "threat":
    case "unsafe-path":
      throw new WorkbenchError("invalid_request");
    case "corrupt":
    case "invalid-state":
      throw new WorkbenchError("internal_error");
    default:
      // not-pending, stale-revision, gate-required, pinned, conflict, ...
      throw new WorkbenchError("conflict");
  }
}

export function skillOperatorApi(
  operator: () => WorkbenchSkillOperator,
  mutation: (
    context: RequestContext,
    actor?: string,
  ) => { actor: string; source: string },
  repository: readonly SkillRecord[] = [],
  listOperator: () => WorkbenchSkillOperator | undefined = operator,
  outcomeFilter?: SkillOutcomeFilter,
) {
  const find = async (id: string) => {
    const { store, ledger } = operator();
    const proposal = (await store.listProposals()).find((p) => p.id === id);
    if (!proposal) throw new WorkbenchError("not_found");
    return proposalView(proposal, ledger);
  };
  return {
    async skills(_context: RequestContext): Promise<SkillView[]> {
      const source = listOperator();
      if (!source && !repository.length)
        throw new WorkbenchError("unavailable");
      const stats = source?.ledger.stats(outcomeFilter);
      const learned = (await source?.store.list()) ?? [];
      const names = new Set(learned.map((skill) => skill.name));
      return [
        ...learned,
        ...repository.filter((skill) => !names.has(skill.name)),
      ]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((skill) => {
          const version = skillVersionStats(stats, skill);
          const s = version?.independent ?? version;
          return {
            name: skill.name,
            status: skill.status,
            pinned: skill.pinned,
            content: skill.content,
            use_count: skill.useCount,
            last_activity: skill.lastActivity,
            outcomes: s
              ? {
                  loads: s.loads,
                  verified: s.verified,
                  baseline_rate: Math.min(1, Math.max(0, s.baseline_rate)),
                  baseline_loads: s.baseline_loads,
                  helpfulness: helpfulness(version),
                  quarantined: isQuarantined(version),
                }
              : null,
          };
        });
    },
    async skillProposals(
      _context: RequestContext,
      params: SkillProposalListParams,
    ): Promise<SkillProposalView[]> {
      const { store, ledger } = operator();
      return (await store.listProposals())
        .filter(
          (p) => params.status === undefined || p.status === params.status,
        )
        .map((p) => proposalView(p, ledger));
    },
    async acceptSkillProposal(
      context: RequestContext,
      params: SkillProposalAcceptParams,
    ): Promise<SkillProposalView> {
      const { store, ledger } = operator();
      await acceptWithGate(
        store,
        ledger,
        params.proposal_id,
        mutation(context, params.resolved_by),
        params.without_gate_reason === undefined
          ? undefined
          : { reason: params.without_gate_reason },
      ).catch(translate);
      return find(params.proposal_id);
    },
    async rejectSkillProposal(
      context: RequestContext,
      params: SkillProposalRejectParams,
    ): Promise<SkillProposalView> {
      const { store } = operator();
      await store
        .reject(
          params.proposal_id,
          params.reason,
          mutation(context, params.resolved_by),
        )
        .catch(translate);
      return find(params.proposal_id);
    },
    async undoSkillReview(
      context: RequestContext,
      params: SkillReviewUndoParams,
    ): Promise<SkillReviewUndoResult> {
      const { store } = operator();
      const changes = await store
        .undoReview(params.review_id, mutation(context, params.resolved_by))
        .catch(translate);
      return { undone: changes.length };
    },
  };
}
