import { expect, test } from "bun:test";
import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import {
  detectSyncConflicts,
  exportKnowledgeBundle,
  importKnowledgeBundle,
  KnowledgeBundleSchema,
  type KnowledgeExportInput,
  type KnowledgeLocalState,
  PORTABILITY_BUNDLE_VERSION,
  planModelSwitch,
  resolveSyncConflicts,
  validateKnowledgeBundle,
} from "./index";

const from = { provider: "p1", model_id: "old", model_version: "1" };
const to = { provider: "p2", model_id: "new", model_version: "2" };
const date = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";
const scope = {
  org_id: "org",
  team_id: "team",
  project_id: "project",
  user_id: "owner",
};
const meta = { revision: 1, updated_at: date };
const empty: KnowledgeLocalState = {
  memories: [],
  preferences: [],
  skills: [],
  model_strategies: [],
};
const fixture: KnowledgeExportInput = {
  exported_at: date,
  source_model: from,
  source_scope: scope,
  memories: [
    { ...meta, id: "p", scope: "project", content: "Use bun for scripts" },
    { ...meta, id: "t", scope: "team", content: "Use code review" },
    {
      ...meta,
      id: "o",
      scope: "org",
      content: "Shared organization terminology",
    },
  ],
  preferences: [
    {
      ...meta,
      id: "approved",
      scope: "personal",
      approved: true,
      key: "output",
      value: { z: "short", a: true },
    },
    {
      ...meta,
      id: "inferred",
      scope: "personal",
      approved: false,
      key: "branch",
      value: "feature",
    },
    {
      ...meta,
      id: "project-pref",
      scope: "project",
      approved: true,
      key: "test",
      value: "bun",
    },
  ],
  skills: [
    {
      ...meta,
      id: "verified",
      scope: "project",
      name: "Verified",
      content: "Run lint",
      version_hash: "v1",
      verified_models: [to],
    },
    {
      ...meta,
      id: "recheck",
      scope: "project",
      name: "Recheck",
      content: "Use checks",
      version_hash: "v2",
      verified_models: [from],
    },
    {
      ...meta,
      id: "untested",
      scope: "project",
      name: "Untested",
      content: "Build project",
      version_hash: "v1",
    },
    {
      ...meta,
      id: "bound",
      scope: "project",
      name: "Bound",
      content: "Edit code",
      version_hash: "v1",
      model_bindings: [from],
    },
  ],
  model_strategies: [
    {
      ...meta,
      ...from,
      id: "old-strategy",
      parameters: { second: 2, first: 1 },
    },
    {
      ...meta,
      ...to,
      id: "new-strategy",
      parameters: {},
      context_strategy_id: "compact",
    },
  ],
};

test("exports a strict versioned bundle and deterministic canonical digests", () => {
  const bundle = exportKnowledgeBundle(fixture);
  expect(bundle.bundle_version).toBe(PORTABILITY_BUNDLE_VERSION);
  const { checksum, ...payload } = bundle;
  expect(checksum).toBe(
    sha256(canonicalJson(payload, { undefinedMembers: "omit" })),
  );
  const reordered = exportKnowledgeBundle({
    ...fixture,
    memories: [...fixture.memories].reverse(),
    model_strategies: fixture.model_strategies.map((item) =>
      item.id === "old-strategy"
        ? { ...item, parameters: { first: 1, second: 2 } }
        : item,
    ),
  });
  expect(reordered.checksum).toBe(checksum);
  expect(KnowledgeBundleSchema.safeParse(bundle).success).toBe(true);
  expect(
    validateKnowledgeBundle(JSON.parse(JSON.stringify(bundle)), { scope })
      .valid,
  ).toBe(true);
  expect(
    validateKnowledgeBundle(exportKnowledgeBundle({ ...fixture, ...empty }), {
      scope,
    }).valid,
  ).toBe(true);
});

test("rejects unsupported schemas, tampering and duplicate records before applying an import", () => {
  const bundle = exportKnowledgeBundle(fixture);
  expect(
    validateKnowledgeBundle({ ...bundle, bundle_version: 2 }, { scope }).issues,
  ).toEqual([{ code: "unsupported_version" }]);
  expect(
    validateKnowledgeBundle({ ...bundle, schema_version: 2 }, { scope }).issues,
  ).toEqual([{ code: "unsupported_version" }]);
  expect(
    validateKnowledgeBundle({ ...bundle, unknown: true }, { scope }).issues,
  ).toEqual([{ code: "invalid_schema" }]);
  expect(
    validateKnowledgeBundle({ ...bundle, checksum: "0".repeat(64) }, { scope })
      .issues,
  ).toEqual([{ code: "checksum_mismatch" }]);
  expect(() =>
    exportKnowledgeBundle({
      ...fixture,
      memories: [...fixture.memories, ...fixture.memories],
    }),
  ).toThrow("invalid_schema");
  const { checksum: _, ...payload } = bundle;
  const mod = {
    ...payload,
    memories: payload.memories.map((item) => ({
      ...item,
      content: "tampered",
    })),
  };
  expect(
    importKnowledgeBundle(
      {
        ...mod,
        checksum: sha256(canonicalJson(mod, { undefinedMembers: "omit" })),
      },
      empty,
      {
        target: { scope, model: to },
        policy: "take_imported",
      },
    ).status,
  ).toBe("rejected");
  expect(
    importKnowledgeBundle(null, empty, {
      target: { scope, model: to },
      policy: "keep_local",
    }),
  ).toEqual({
    status: "rejected",
    issues: [{ code: "invalid_schema" }],
  });
});

test("enforces project, team and organization boundaries and preserves approved personal preferences for their owner", () => {
  const bundle = exportKnowledgeBundle(fixture);
  const importTo = (target: typeof scope) =>
    importKnowledgeBundle(bundle, empty, {
      target: { scope: target, model: to },
      policy: "take_imported",
    });
  const otherProject = importTo({ ...scope, project_id: "elsewhere" });
  expect(otherProject.status).toBe("imported");
  if (otherProject.status !== "imported") throw new Error("expected import");
  expect(otherProject.state.memories.map(({ id }) => id)).toEqual(["o", "t"]);
  expect(otherProject.state.preferences.map(({ id }) => id)).toEqual([
    "approved",
  ]);
  expect(otherProject.state.skills).toEqual([]);
  expect(otherProject.state.model_strategies).toEqual([]);
  expect(otherProject.issues).toContainEqual({
    code: "scope_mismatch",
    kind: "preferences",
    id: "project-pref",
  });
  const otherTeam = importTo({ ...scope, team_id: "elsewhere" });
  expect(
    otherTeam.status === "imported" &&
      otherTeam.state.memories.map(({ id }) => id),
  ).toEqual(["o"]);
  const otherOrg = importTo({
    ...scope,
    org_id: "elsewhere",
    user_id: "other-user",
  });
  expect(otherOrg.status === "imported" && otherOrg.state.memories).toEqual([]);
  expect(otherOrg.status === "imported" && otherOrg.state.preferences).toEqual(
    [],
  );
  expect(() =>
    exportKnowledgeBundle({
      ...fixture,
      memories: [
        {
          ...meta,
          id: "foreign",
          content: "foreign",
          scope: "project",
          project_id: "other",
        },
      ],
    }),
  ).toThrow("scope_mismatch");
});

test("parks incompatible strategies and classifies skills for a model switch without losing facts", () => {
  const bundle = exportKnowledgeBundle(fixture);
  expect(validateKnowledgeBundle(bundle, { scope, model: to }).issues).toEqual([
    {
      code: "incompatible_strategy",
      kind: "model_strategies",
      id: "old-strategy",
    },
  ]);
  const switched = planModelSwitch({
    ...bundle,
    from_model: from,
    to_model: to,
  });
  expect(switched.memories).toEqual(bundle.memories);
  expect(switched.preferences.map(({ id }) => id)).toEqual([
    "approved",
    "project-pref",
  ]);
  expect(switched.active_strategies.map(({ id }) => id)).toEqual([
    "new-strategy",
  ]);
  expect(switched.parked_strategies.map(({ id }) => id)).toEqual([
    "old-strategy",
  ]);
  expect(switched.classified_skills.map(({ status }) => status)).toEqual([
    "incompatible_strategy",
    "needs_reevaluation",
    "portable_untested",
    "verified_for_target",
  ]);
  expect(switched.reevaluation_queue).toEqual([
    {
      skill_id: "recheck",
      version_hash: "v2",
      target_model: to,
      reason: "needs_reevaluation",
    },
    {
      skill_id: "untested",
      version_hash: "v1",
      target_model: to,
      reason: "portable_untested",
    },
  ]);
  expect(
    planModelSwitch({
      ...bundle,
      from_model: from,
      to_model: { ...to, model_version: "3" },
    }).active_strategies,
  ).toEqual([]);
  expect(
    planModelSwitch({ ...empty, from_model: from, to_model: to })
      .reevaluation_queue,
  ).toEqual([]);
});

test("detects stale, divergent, tombstoned and scope-conflicting items and honours per-item overrides", () => {
  const bundle = exportKnowledgeBundle(fixture);
  const local = exportKnowledgeBundle({
    ...fixture,
    memories: [
      {
        ...meta,
        revision: 2,
        updated_at: later,
        id: "p",
        scope: "project",
        content: "Local edit",
      },
      { ...meta, id: "o", scope: "team", content: "Local team fact" },
    ],
    preferences: [
      {
        ...meta,
        id: "approved",
        scope: "personal",
        approved: true,
        key: "output",
        value: { z: "local", n: 1 },
      },
    ],
  });
  const state = {
    ...local,
    deleted: [{ kind: "memories", id: "t", revision: 2, updated_at: later }],
  } satisfies KnowledgeLocalState;
  const conflicts = detectSyncConflicts(bundle, state);
  expect(conflicts.map(({ id, reasons }) => [id, reasons])).toEqual([
    ["o", ["scope_mismatch", "content_divergence"]],
    ["p", ["stale_revision", "content_divergence"]],
    ["t", ["deleted_locally", "stale_revision"]],
    ["approved", ["content_divergence"]],
  ]);
  expect(
    resolveSyncConflicts(conflicts, "newest_wins").every(
      ({ action }) => action === "keep_local",
    ),
  ).toBe(true);
  const result = importKnowledgeBundle(bundle, state, {
    target: { scope, model: to },
    policy: "merge_preferences",
    overrides: [{ kind: "memories", id: "t", policy: "take_imported" }],
  });
  if (result.status !== "imported") throw new Error("expected import");
  expect(result.state.memories.map(({ id, content }) => [id, content])).toEqual(
    [
      ["o", "Local team fact"],
      ["p", "Local edit"],
      ["t", "Use code review"],
    ],
  );
  expect(result.state.deleted).toEqual([]);
  expect(
    result.state.preferences.find(({ id }) => id === "approved"),
  ).toMatchObject({
    value: { z: "local", a: true, n: 1 },
    revision: 2,
    approved: true,
  });
  expect(result.model_switch.active_strategies.map(({ id }) => id)).toEqual([
    "new-strategy",
  ]);
  expect(result.model_switch.parked_strategies.map(({ id }) => id)).toEqual([
    "old-strategy",
  ]);
  expect(
    importKnowledgeBundle(bundle, bundle, {
      target: { scope, model: to },
      policy: "keep_local",
    }),
  ).toMatchObject({ conflicts: [] });
});
