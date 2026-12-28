import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExperimentScheduler,
  type ExperimentSelection,
} from "./experiment-scheduler";
import { SkillOutcomeLedger } from "./outcomes";
import { SkillStore } from "./store";

const DAY = 86_400_000;
const config = {
  idle_threshold_ms: 0,
  min_trials: 1,
  spending_limits: { daily_usd: 1, weekly_usd: 1.5 },
};
const selection = (task_id: string, paid = false): ExperimentSelection => ({
  tasks: [{ task_id, workspace_source: ".", prompt: "Verify a change" }],
  evidence_task_ids: ["used"],
  paid,
  max_cost_usd: paid ? 1 : 0,
});
async function fixture(
  body: (
    root: string,
    store: SkillStore,
    ledger: SkillOutcomeLedger,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "mars-scheduler-test-"));
  const ledger = new SkillOutcomeLedger(join(root, "ledger.sqlite"));
  try {
    await body(root, new SkillStore(join(root, "skills")), ledger);
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
}
const submit = (store: SkillStore, name: string) =>
  store.submitProposal({
    source: "test",
    rationale: "improve example",
    ops: [
      {
        name,
        op: "create",
        content: `---\nname: ${name}\ndescription: Example\n---\nDo the exercise.\n`,
      },
    ],
  });

test("holds proposals with insufficient unseen evidence and deduplicates when more tasks arrive", () =>
  fixture(async (_root, store, ledger) => {
    const proposal = await submit(store, "one");
    const blocked = await submit(store, "two");
    const scheduler = new ExperimentScheduler(config);
    expect(
      await scheduler.enqueueEligibleProposals(store, ledger, () =>
        selection("used"),
      ),
    ).toEqual([]);
    expect(
      (await scheduler.listExperiments()).map((entry) => entry.status),
    ).toEqual(["insufficient-evidence", "insufficient-evidence"]);
    const select = (entry: { id: string }) =>
      selection(entry.id === proposal.id ? "unseen" : "used");
    const enqueued = await scheduler.enqueueEligibleProposals(
      store,
      ledger,
      select,
    );
    expect(enqueued.map((entry) => entry.proposal_id)).toEqual([proposal.id]);
    const [finished] = await scheduler.tick(async () => ({ cost_usd: 0 }));
    expect(finished?.status).toBe("completed");
    expect(
      await scheduler.enqueueEligibleProposals(store, ledger, select),
    ).toEqual([]);
    expect(
      (await scheduler.listExperiments()).find(
        (entry) => entry.proposal_id === blocked.id,
      )?.status,
    ).toBe("insufficient-evidence");
  }));

test("requires idle time, paid opt-in and capacity within both rolling spend windows", () =>
  fixture(async (_root, store, ledger) => {
    const first = await submit(store, "one");
    await submit(store, "two");
    let time = DAY;
    const now = () => time;
    const select = (entry: { id: string }) => ({
      ...selection(entry.id, true),
      usefulness_weight: entry.id === first.id ? 1 : 0,
    });
    const disabled = new ExperimentScheduler({ ...config, now });
    await disabled.enqueueEligibleProposals(store, ledger, select);
    expect(await disabled.tick(async () => ({ cost_usd: 1 }))).toEqual([]);
    const scheduler = new ExperimentScheduler({
      ...config,
      now,
      idle_threshold_ms: 100,
      paid_inference_opted_in: true,
      max_concurrent_jobs: 2,
    });
    await scheduler.enqueueEligibleProposals(store, ledger, select);
    expect(await scheduler.tick(async () => ({ cost_usd: 1 }))).toEqual([]);
    time += 100;
    expect(
      (await scheduler.tick(async () => ({ cost_usd: 0.75 }))).map(
        (job) => job.proposal_id,
      ),
    ).toEqual([first.id]);
    expect(await scheduler.getSpendSummary()).toEqual({
      daily_usd: 0.75,
      weekly_usd: 0.75,
      reserved_usd: 0,
    });
    time += DAY;
    expect(await scheduler.tick(async () => ({ cost_usd: 0.5 }))).toEqual([]);
    time += 6 * DAY;
    expect(await scheduler.tick(async () => ({ cost_usd: 0.5 }))).toHaveLength(
      1,
    );
  }));

test("persists running jobs, resumes interrupted state and pauses for foreground activity", () =>
  fixture(async (root, store, ledger) => {
    await submit(store, "one");
    const state = join(root, "state.json");
    const scheduler = new ExperimentScheduler({ ...config, state_path: state });
    await scheduler.enqueueEligibleProposals(store, ledger, () =>
      selection("task"),
    );
    const started = Promise.withResolvers<void>();
    const pending = scheduler.tick(async ({ signal }) => {
      started.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { cost_usd: 0, status: "cancelled" };
    });
    await started.promise;
    expect(await scheduler.tick(async () => ({ cost_usd: 0 }))).toEqual([]);
    const restart = join(root, "restart.json");
    await copyFile(state, restart);
    const reopened = new ExperimentScheduler({
      ...config,
      state_path: restart,
    });
    expect(await reopened.resumeInterrupted()).toBe(1);
    const [job] = await reopened.prioritize();
    expect(job?.status).toBe("queued");
    if (!job) throw new Error("Missing recovered job.");
    expect(await reopened.cancelExperiment(job.id)).toBe(true);
    await scheduler.recordForegroundActivity();
    expect((await pending)[0]?.status).toBe("queued");
    expect(
      (
        await scheduler.tick(async () => {
          throw new Error("provider failed");
        })
      )[0],
    ).toMatchObject({
      status: "failed",
      error: "provider failed",
    });
  }));
