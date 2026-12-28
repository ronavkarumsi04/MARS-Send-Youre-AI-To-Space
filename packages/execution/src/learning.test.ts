import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProviderRegistry } from "@mars/providers";
import {
  createToolTracker,
  EVIDENCE_MAX_AGE_MS,
  ExecutionLedger,
  type ExecutionRecord,
  estimateTaskProfile,
  modelProfiles,
  modelVersion,
  routeModel,
  selectEditStrategy,
  type TaskProfile,
} from "./learning";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const profile: TaskProfile = { complexity: "light", category: "fix" };
const NOW = 1_800_000_000_000;

function registry(
  options: {
    allowPaid?: boolean;
    model?: string;
    disabled?: boolean;
    paidRate?: number;
  } = {},
) {
  const rate = options.paidRate ?? 1;
  const model = (id: string, providerId: string, free: boolean) => ({
    id,
    providerId,
    model: id === "a" ? (options.model ?? "a-v1") : id,
    capabilities: { tools: true, vision: false, contextWindow: 32_000 },
    pricing: free
      ? { free }
      : { free, inputPerMTokUsd: rate, outputPerMTokUsd: rate },
  });
  return new ModelProviderRegistry(
    "user.json",
    "project.json",
    {
      notices: [],
      ignoredProjectConfig: undefined,
      config: {
        version: 1,
        providers: [
          {
            id: "local",
            kind: "openai-compatible",
            baseUrl: "http://127.0.0.1:1/v1",
          },
          {
            id: "other",
            kind: "openai-compatible",
            baseUrl: "http://127.0.0.1:2/v1",
            ...(options.disabled ? { enabled: false } : {}),
          },
        ],
        models: [
          model("a", "local", true),
          model("b", "other", true),
          model("paid", "local", false),
          model("unrouted", "local", true),
        ],
        routes: { default: ["a", "paid", "b"] },
        policy: { allowPaid: options.allowPaid ?? false },
      },
    },
    {},
    false,
  );
}

function runs(
  count: number,
  model: string,
  extra: Partial<ExecutionRecord> = {},
  source = registry(),
): ExecutionRecord[] {
  const config = source.getModel(model);
  if (!config) throw new Error("Unknown fixture model");
  return Array.from({ length: count }, (_, index) => ({
    ...profile,
    task_id: `${model}-${index}-${Math.random()}`,
    model_id: model,
    model_version: modelVersion(source, config),
    edit_format: "hashline" as const,
    succeeded: true,
    provider_failure: false,
    cost_usd: 0,
    tokens: 1_000,
    duration_ms: 100,
    calls: 4,
    failures: 0,
    unnecessary: 0,
    edit_calls: 2,
    edit_failures: 0,
    recorded_at: NOW,
    ...extra,
  }));
}

const route = (
  records: ExecutionRecord[],
  extra: Partial<Parameters<typeof routeModel>[0]> = {},
) =>
  routeModel({
    registry: registry(),
    records,
    profile,
    budget: { max_usd: 1, max_tokens: 100_000 },
    needsTools: true,
    now: NOW,
    ...extra,
  });

test("task characteristics come from the request and its checks", () => {
  expect(estimateTaskProfile({ instruction: "Fix the crash" })).toEqual(
    profile,
  );
  expect(
    estimateTaskProfile({ instruction: "Update the README docs" }),
  ).toEqual({ complexity: "light", category: "docs" });
  expect(
    estimateTaskProfile({
      instruction:
        "Refactor the architecture across a.ts, b.ts and c.ts to fix nothing else",
      checks: 3,
    }).complexity,
  ).toBe("heavy");
});

test("tool calls that cannot return anything new are counted as unnecessary", () => {
  const tracker = createToolTracker();
  let id = 0;
  const call = (name: string, args: unknown, isError = false) => {
    tracker.start(String(++id), name, args);
    tracker.end(String(id), name, isError);
  };
  call("mars_read", { path: "a" });
  call("mars_read", { path: "a" });
  call("mars_edit", { path: "a" }, true);
  call("mars_edit", { path: "a" }, true);
  call("mars_write", { path: "a" });
  call("mars_read", { path: "a" });
  expect(tracker.snapshot()).toEqual({
    calls: 6,
    failures: 2,
    unnecessary: 2,
    edit_calls: 2,
    edit_failures: 2,
  });
});

test("the ledger persists privately, merges resumed runs and drops stale evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-learning-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state", "executions.sqlite");
  const [first] = runs(1, "a", { succeeded: null });
  if (!first) throw new Error("Missing run");
  const { complexity, category, ...run } = first;
  const ledger = new ExecutionLedger(path);
  ledger.record("scope", run);
  expect(ledger.records("scope", NOW)).toEqual([]);
  ledger.start("scope", run.task_id, { complexity, category });
  ledger.record("scope", run);
  ledger.record("scope", { ...run, succeeded: true, tokens: 3_000 });
  ledger.close();
  expect((await stat(path)).mode & 0o077).toBe(0);

  const reopened = new ExecutionLedger(path);
  cleanup.push(() => reopened.close());
  expect(reopened.profile("scope", run.task_id)).toEqual(profile);
  expect(reopened.records("scope", NOW)).toMatchObject([
    { succeeded: true, tokens: 3_000, calls: 8, duration_ms: 200 },
  ]);
  expect(reopened.records("elsewhere", NOW)).toEqual([]);
  expect(reopened.records("scope", NOW + EVIDENCE_MAX_AGE_MS + 1)).toEqual([]);
});

test("profiles report cost per verified completion, latency, reliability and strengths", () => {
  const [stats] = modelProfiles([
    ...runs(3, "a", { cost_usd: 0.2 }),
    ...runs(1, "a", {
      succeeded: false,
      provider_failure: true,
      cost_usd: 0.2,
      duration_ms: 500,
    }),
  ]);
  expect(stats).toMatchObject({
    model_id: "a",
    trials: 4,
    verified: 3,
    mean_duration_ms: 200,
    provider_failure_rate: 0.25,
    strengths: ["fix/light"],
  });
  expect(stats?.cost_per_verified_usd).toBeCloseTo(0.8 / 3);
});

test("edit strategy follows measured effectiveness per model version and task kind", () => {
  const source = registry();
  const a = source.getModel("a");
  if (!a) throw new Error("Missing model");
  const select = (
    records: ExecutionRecord[],
    extra: Partial<Parameters<typeof selectEditStrategy>[0]> = {},
  ) =>
    selectEditStrategy({
      records,
      modelId: "a",
      modelVersion: modelVersion(source, a),
      profile,
      fallback: "hashline",
      patchAvailable: true,
      ...extra,
    });
  expect(select(runs(2, "a", { succeeded: false }))).toEqual({
    format: "hashline",
    reason: "insufficient_evidence",
  });
  const failing = runs(3, "a", { edit_failures: 2 });
  expect(select(failing)).toEqual({
    format: "replace",
    reason: "reconsidered_poor_strategy",
  });
  for (const format of ["replace", "apply_patch"] as const)
    expect(
      select([...failing, ...runs(3, "a", { edit_format: format })]),
    ).toEqual({ format, reason: "learned_effectiveness" });
  expect(
    select([...failing, ...runs(3, "a", { edit_format: "apply_patch" })], {
      patchAvailable: false,
    }).format,
  ).toBe("replace");
  // Comparable work outweighs the overall record.
  expect(
    select([
      ...runs(3, "a"),
      ...runs(5, "a", { edit_format: "replace", category: "docs" }),
      ...runs(3, "a", { edit_format: "replace", succeeded: false }),
    ]).format,
  ).toBe("hashline");
  expect(select(failing, { modelVersion: "updated" }).reason).toBe(
    "insufficient_evidence",
  );
  expect(
    select(runs(3, "a", { succeeded: false, provider_failure: true })).reason,
  ).toBe("insufficient_evidence");
});

test("routing prefers the cheapest comparable model, then the faster one", () => {
  const source = registry({ allowPaid: true });
  const paid = runs(3, "paid", { cost_usd: 0.05 }, source);
  expect(
    route([...paid, ...runs(3, "b")], { registry: source, paidConsent: true }),
  ).toEqual({
    model_id: "b",
    reason: "lowest_cost_per_verified_completion",
  });
  expect(
    route([
      ...runs(3, "a", { duration_ms: 900 }),
      ...runs(3, "b", { duration_ms: 100 }),
    ])?.model_id,
  ).toBe("b");
  // A cheaper model that verifies noticeably less often is not comparable.
  expect(
    route(
      [
        ...runs(2, "b"),
        ...runs(2, "b", { succeeded: false, recorded_at: 0 }),
        ...paid,
      ],
      { registry: source, paidConsent: true, profile },
    )?.model_id,
  ).toBe("paid");
});

test("paid models need consent, policy and budget", () => {
  const failing = [
    ...runs(2, "a", { succeeded: false }),
    ...runs(2, "b", { succeeded: false }),
  ];
  const allowed = registry({ allowPaid: true });
  for (const extra of [
    {},
    { paidConsent: true },
    { registry: allowed },
    {
      registry: registry({ allowPaid: true, paidRate: 1_000 }),
      paidConsent: true,
    },
  ])
    expect(route(failing, extra)?.model_id).not.toBe("paid");
  expect(route(failing, { registry: allowed, paidConsent: true })).toEqual({
    model_id: "paid",
    reason: "escalated_after_failures",
  });
});

test("escalation expires, restrictions hold and model updates reset the profile", () => {
  const failing = runs(2, "a", { succeeded: false });
  expect(route(failing)).toEqual({
    model_id: "b",
    reason: "escalated_after_failures",
  });
  expect(route(failing, { now: NOW + 8 * 24 * 60 * 60 * 1000 })?.model_id).toBe(
    "a",
  );
  expect(route(failing, { registry: registry({ disabled: true }) })).toEqual({
    model_id: "a",
    reason: "insufficient_evidence",
  });
  expect(route(failing, { registry: registry({ model: "a-v2" }) })).toEqual({
    model_id: "a",
    reason: "insufficient_evidence",
  });
  expect(route(runs(3, "unrouted"))?.model_id).toBe("a");
});
