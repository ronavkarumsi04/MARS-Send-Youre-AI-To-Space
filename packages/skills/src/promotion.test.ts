import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateSkillGate } from "./gate";
import { SkillOutcomeLedger } from "./outcomes";
import {
  createJsonlPromotionAuditLog,
  createMemoryPromotionAuditLog,
  evaluatePromotion,
  generateAcceptanceRecommendation,
  monitorAndRollbackSkills,
} from "./promotion";
import { SkillStore } from "./store";

const mutation = { actor: "tester", source: "test" };
const content = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: Fixture\n---\n${body}\n`;
const wins = Array.from({ length: 10 }, (_, index) => ({
  task_id: `example-${index}`,
  baseline: { verified: false, cost_usd: 0.1 },
  candidate: { verified: true, cost_usd: 0.1 },
}));
async function fixture(
  body: (
    root: string,
    store: SkillStore,
    ledger: SkillOutcomeLedger,
    advance: () => number,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "mars-promotion-test-"));
  let time = 1_000;
  const ledger = new SkillOutcomeLedger(join(root, "ledger.sqlite"));
  try {
    await body(
      root,
      new SkillStore(join(root, "skills"), { clock: () => time }),
      ledger,
      () => ++time,
    );
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
}
const submit = (store: SkillStore, name: string) =>
  store.submitProposal({
    source: "test",
    rationale: "Improve a method",
    ops: [
      { op: "create", name, content: content(name, "An improved method.") },
    ],
  });
const verdict = (proposal_id: string, passed = true) =>
  evaluateSkillGate({
    proposal_id,
    evidence_task_ids: ["evidence"],
    trials: passed
      ? wins
      : wins.map(({ task_id, baseline }) => ({
          task_id,
          baseline,
          candidate: baseline,
        })),
  });

test("defaults to manual and promotes only when explicitly enabled and within policy", () =>
  fixture(async (root, store, ledger) => {
    const proposal = await submit(store, "one");
    const path = join(root, "audit.jsonl");
    const options = {
      ...mutation,
      audit_log: createJsonlPromotionAuditLog(path),
    };
    expect(
      (await evaluatePromotion(store, ledger, proposal.id, {}, options))
        .recommendation.decision,
    ).toBe("needs_more_evidence");
    const gate = verdict(proposal.id);
    ledger.recordGate(gate, 1);
    expect(
      await evaluatePromotion(store, ledger, proposal.id, {}, options),
    ).toMatchObject({
      status: "awaiting_manual_approval",
      recommendation: {
        decision: "recommend_accept",
        evidence: { wins: 10, digest: gate.digest },
        risk_level: "low",
      },
    });
    expect(await store.get("one")).toBeNull();
    expect(
      (
        await evaluatePromotion(
          store,
          ledger,
          proposal.id,
          { auto_promote: true, gate_options: { min_trials: 12 } },
          options,
        )
      ).status,
    ).toBe("awaiting_manual_approval");
    expect(
      (
        await evaluatePromotion(
          store,
          ledger,
          proposal.id,
          { auto_promote: true },
          { ...options, risk_level: "medium" },
        )
      ).status,
    ).toBe("awaiting_manual_approval");
    expect(
      (
        await evaluatePromotion(
          store,
          ledger,
          proposal.id,
          { auto_promote: true },
          options,
        )
      ).status,
    ).toBe("promoted");
    expect((await store.get("one"))?.status).toBe("active");
    expect(
      (await createJsonlPromotionAuditLog(path).list()).map(
        ({ action }) => action,
      ),
    ).toEqual([
      "promotion-check",
      "promotion-check",
      "promotion-check",
      "promotion-check",
      "promotion-check",
      "promotion-attempt",
      "promoted",
    ]);
  }));

test("does not use an older passing verdict and reports wrong-proposal and missing-proposal errors", () =>
  fixture(async (_root, store, ledger) => {
    const proposal = await submit(store, "one");
    const options = { ...mutation, audit_log: createMemoryPromotionAuditLog() };
    ledger.recordGate(verdict(proposal.id), 1);
    ledger.recordGate(verdict(proposal.id, false), 2);
    expect(
      (
        await evaluatePromotion(
          store,
          ledger,
          proposal.id,
          { auto_promote: true },
          options,
        )
      ).recommendation.decision,
    ).toBe("recommend_reject");
    expect(await store.get("one")).toBeNull();
    expect(() =>
      generateAcceptanceRecommendation(proposal, verdict("other")),
    ).toThrow("another proposal");
    await expect(
      evaluatePromotion(store, ledger, "missing", {}, options),
    ).rejects.toThrow("not pending");
  }));

test("monitors only scoped post-activation outcomes, rolls back or archives, and leaves pinned skills alone", () =>
  fixture(async (_root, store, ledger, advance) => {
    const old = content("rollback", "Original version.");
    const current = content("rollback", "Candidate version.");
    const archive = content("archive", "Archive with no prior version.");
    const pinned = content("pinned", "Manually pinned.");
    await store.create("rollback", old, mutation);
    await store.create("archive", archive, mutation);
    await store.create("pinned", pinned, mutation);
    await store.pin("pinned", true, mutation);
    const options = {
      ...mutation,
      audit_log: createMemoryPromotionAuditLog(),
      now: advance,
    };
    const config = {
      scope_key: "scope",
      min_post_promotion_loads: 3,
      max_regression_drop: 0.2,
    };
    expect(
      await monitorAndRollbackSkills(store, ledger, config, options),
    ).toEqual([]);
    const record = (
      scope_key: string,
      name: string,
      text: string,
      task: string,
      verified: boolean,
    ) =>
      ledger.record({
        scope_key,
        task_id: `${name}-${task}`,
        recorded_at: advance(),
        verified,
        skills:
          name === "baseline"
            ? []
            : [
                {
                  name,
                  sha256: createHash("sha256").update(text).digest("hex"),
                },
              ],
      });
    for (let i = 0; i < 6; i++)
      record("scope", "rollback", old, `old-${i}`, false);
    await store.update("rollback", current, mutation);
    for (let i = 0; i < 4; i++) {
      record("other-scope", "rollback", current, `other-${i}`, false);
      record("scope", "baseline", "", `baseline-${i}`, true);
    }
    expect(
      await monitorAndRollbackSkills(store, ledger, config, options),
    ).toEqual([]);
    for (let i = 0; i < 3; i++) {
      record("scope", "rollback", current, `after-${i}`, false);
      record("scope", "archive", archive, `after-${i}`, false);
      record("scope", "pinned", pinned, `after-${i}`, false);
    }
    const changes = await monitorAndRollbackSkills(
      store,
      ledger,
      config,
      options,
    );
    expect(changes).toHaveLength(2);
    expect(changes).toContainEqual(
      expect.objectContaining({ skill: "rollback", action: "rolled-back" }),
    );
    expect(changes).toContainEqual(
      expect.objectContaining({ skill: "archive", action: "archived" }),
    );
    expect((await store.get("rollback"))?.content).toBe(old);
    expect((await store.get("archive"))?.status).toBe("archived");
    expect((await store.get("pinned"))?.status).toBe("active");
    expect(
      await monitorAndRollbackSkills(store, ledger, config, options),
    ).toEqual([]);
    expect(
      (await options.audit_log.list()).filter(
        ({ action }) => action === "withheld",
      ),
    ).toHaveLength(2);
  }));
