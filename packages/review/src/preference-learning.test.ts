import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareGeneratedVsFinalized,
  PreferenceLearningStore,
} from "./preference-learning";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

const scope = { ownerId: "owner", projectId: "project" };

async function fixture() {
  const rootDir = await mkdtemp(join(tmpdir(), "mars-preferences-"));
  roots.push(rootDir);
  return { rootDir, store: new PreferenceLearningStore({ rootDir }) };
}

test("compares only changed conventions and recognizes project-specific test/framework choices", () => {
  const generated =
    'import { test } from "vitest";\nconst ready_flag = true;\n';
  const finalized = "import { test } from 'bun:test'\nconst isReady = true\n";
  expect(compareGeneratedVsFinalized(generated, generated)).toEqual([]);
  const signals = compareGeneratedVsFinalized(generated, finalized, {
    generatedFiles: ["tests/widget.test.ts"],
    finalizedFiles: ["src/widget.test.ts"],
  });
  expect(signals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ dimension: "naming", value: "camelCase" }),
      expect.objectContaining({
        dimension: "coding_pattern",
        value: "single_quotes",
      }),
      expect.objectContaining({
        dimension: "coding_pattern",
        value: "no_semicolons",
      }),
      expect.objectContaining({ scope: "project", value: "bun:test" }),
      expect.objectContaining({ scope: "project", value: "colocated_tests" }),
    ]),
  );
});

test("retains recurring implicit evidence across instances and separates owner and project scopes", async () => {
  const { rootDir, store } = await fixture();
  const feedback = {
    ...scope,
    type: "response_feedback",
    length: "concise",
  } as const;
  expect(await store.retrieveForPrompt(scope)).toEqual([]);
  await store.recordInteraction({ ...feedback, eventId: "first" });
  await store.recordInteraction({ ...feedback, eventId: "first" });
  expect(await store.retrieveForPrompt(scope)).toEqual([]);
  await store.recordInteraction({ ...feedback, eventId: "second" });
  const reopened = new PreferenceLearningStore({ rootDir });
  expect(
    await reopened.retrieveForPrompt({ ...scope, projectId: "different" }),
  ).toMatchObject([
    {
      value: "concise",
      scope: "personal",
      supportingEvidence: 2,
      confidenceLevel: "medium",
    },
  ]);
  expect(
    await reopened.retrieveForPrompt({ ...scope, ownerId: "other" }),
  ).toEqual([]);
  expect(
    await reopened.retrieveForPrompt({ ...scope, includeUnapproved: false }),
  ).toEqual([]);
  const generated = 'import { test } from "vitest";';
  await store.recordInteraction({
    ...scope,
    type: "patch_accepted",
    generated,
  });
  await store.recordInteraction({
    ...scope,
    type: "suggestion_rejected",
    generated,
    reason: "Authorization: Bearer private-canary-string",
  });
  const [runner] = await reopened.listPreferences({
    ...scope,
    dimension: "framework",
  });
  expect(runner).toMatchObject({
    value: "vitest",
    supportingEvidence: 1,
    contradictingEvidence: 1,
    confidenceLevel: "low",
  });
  expect(
    await readFile(join(rootDir, "preferences.json"), "utf8"),
  ).not.toContain("private-canary-string");
});

test("operator edits, approval, conflict resolution, rejection and removal stay scoped", async () => {
  const { store } = await fixture();
  const base = { ...scope, type: "response_feedback" } as const;
  await store.recordInteraction({ ...base, length: "concise" });
  await store.recordInteraction({ ...base, length: "detailed" });
  const [concise, detailed] = await store.listPreferences();
  if (!concise || !detailed) throw new Error("Missing feedback evidence");
  expect(
    (await store.detectConflicts()).map(({ conflictIds }) => conflictIds),
  ).toEqual([[detailed.id], [concise.id]]);
  expect(
    await store.approvePreference(concise.id, { ...scope, ownerId: "other" }),
  ).toBeUndefined();
  await expect(
    store.modifyPreference(detailed.id, { scope: "project" }),
  ).rejects.toThrow();
  await store.modifyPreference(detailed.id, {
    scope: "project",
    projectId: scope.projectId,
  });
  await store.approvePreference(concise.id);
  await store.approvePreference(detailed.id);
  expect(await store.retrieveForPrompt(scope)).toMatchObject([
    { value: "detailed", scope: "project" },
  ]);
  expect(
    await store.retrieveForPrompt({ ...scope, projectId: "other" }),
  ).toMatchObject([{ value: "concise", scope: "personal" }]);
  await store.rejectPreference(detailed.id);
  expect(await store.retrieveForPrompt(scope)).toMatchObject([
    { value: "concise" },
  ]);
  expect(await store.removePreference(concise.id)).toBe(true);
  expect(await store.removePreference(concise.id)).toBe(false);
  expect(await store.retrieveForPrompt(scope)).toEqual([]);
});
