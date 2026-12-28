import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyFailureCause, FailureLearningStore } from "./failure-learning";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

const input = {
  taskId: "task",
  sessionId: "session",
  projectId: "project",
  workspaceId: "workspace",
  instruction: "Fix the TypeScript types",
  transcript: [{ role: "assistant", content: "Edited widget" }],
  files: ["src/widget.ts"],
  errorMessage: "TS2322: type is not assignable at line 12",
  toolCalls: [{ tool: "shell", command: "bun run typecheck" }],
};
const query = { ...input, query: "typecheck widget" };

async function fixture() {
  const rootDir = await mkdtemp(join(tmpdir(), "mars-failures-"));
  roots.push(rootDir);
  let now = 100;
  const options = {
    rootDir: join(rootDir, "private"),
    now: () => now,
    candidateTtlMs: 10,
    activeTtlMs: 100,
  };
  return {
    options,
    store: new FailureLearningStore(options),
    advance: (delta: number) => {
      now += delta;
    },
  };
}

test("failures are separate from transient telemetry and only recurring mistakes retrieve", async () => {
  const { store, options } = await fixture();
  expect(await store.retrieveRelevant(query)).toEqual([]);
  expect(classifyFailureCause({ ...input, errorCode: "429" })).toMatchObject({
    category: "infrastructure",
    cause: "rate_limit",
    transient: true,
  });
  expect(
    classifyFailureCause({ ...input, errorCode: "deadline_exceeded" }).category,
  ).toBe("environment");
  expect(classifyFailureCause({ ...input, errorMessage: "" }).category).toBe(
    "unknown",
  );
  await store.recordFailure({
    ...input,
    errorCode: "429",
    transcript: ["Authorization: Bearer secret-canary-value"],
  });
  expect(await store.listRecommendations()).toEqual([]);
  await Promise.all([
    store.recordFailure(input),
    store.recordFailure({
      ...input,
      taskId: "another",
      errorMessage: input.errorMessage.replace("12", "42"),
    }),
  ]);
  const reopened = new FailureLearningStore(options);
  expect(await reopened.retrieveRelevant(query)).toMatchObject([
    { status: "active", occurrences: 2, cause: { cause: "type_error" } },
  ]);
  for (const wrong of [
    { projectId: "another" },
    { workspaceId: "another" },
    { files: ["different.ts"] },
  ])
    expect(await reopened.retrieveRelevant({ ...query, ...wrong })).toEqual([]);
  const path = join(options.rootDir, "failures.json");
  expect(await readFile(path, "utf8")).not.toContain("secret-canary-value");
  if (process.platform !== "win32") {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(options.rootDir)).mode & 0o777).toBe(0o700);
  }
});

test("matching verified repair activates a candidate, and repeat failures suppress it", async () => {
  const { store, advance } = await fixture();
  const result = await store.recordFailure(input);
  expect(await store.listRecommendations()).toMatchObject([
    { status: "candidate" },
  ]);
  expect(await store.retrieveRelevant(query)).toEqual([]);
  const repair = {
    ...input,
    repairStrategy: "Narrow unknown before assignment",
    signature: result.signature,
  };
  expect(await store.recordRepair({ ...repair, sessionId: "other" })).toEqual(
    [],
  );
  expect(await store.recordRepair({ ...repair, signature: "other" })).toEqual(
    [],
  );
  const [active] = await store.recordRepair(repair);
  if (!active) throw new Error("Repair did not activate a recommendation");
  expect(active).toMatchObject({
    status: "active",
    recommendedStrategy: repair.repairStrategy,
    occurrences: 1,
  });
  expect(await store.recordRepair(repair)).toEqual([]);
  await store.evaluateStrategy(active.id, {
    taskId: "first",
    avoidedRepeatFailure: false,
  });
  await store.evaluateStrategy(active.id, {
    taskId: "first",
    avoidedRepeatFailure: false,
  });
  expect(
    await store.evaluateStrategy(active.id, {
      taskId: "second",
      avoidedRepeatFailure: false,
    }),
  ).toMatchObject({
    status: "suppressed",
    appliedCount: 2,
    repeatFailureCount: 2,
  });
  expect(await store.retrieveRelevant(query)).toEqual([]);
  await store.recordFailure({ ...input, workspaceId: "new" });
  advance(11);
  expect(await store.listRecommendations()).toMatchObject([
    { status: "suppressed" },
    { status: "expired" },
  ]);
  expect(
    await store.evaluateStrategy("missing", { avoidedRepeatFailure: true }),
  ).toBeUndefined();
});

test("failure persistence surfaces a corrupt file instead of replacing it", async () => {
  const { store, options } = await fixture();
  await store.recordFailure(input);
  const path = join(options.rootDir, "failures.json");
  await writeFile(path, "{");
  await expect(store.recordFailure(input)).rejects.toThrow();
  expect(await readFile(path, "utf8")).toBe("{");
});
