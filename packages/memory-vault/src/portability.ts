import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import { z } from "zod";

export const PORTABILITY_BUNDLE_VERSION = 1;
const id = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime({ offset: true });
const modelSchema = z
  .object({
    provider: id,
    model_id: id,
    model_version: id.optional(),
  })
  .strict();
const scopeSchema = z
  .object({
    org_id: id.optional(),
    team_id: id.optional(),
    project_id: id.optional(),
    workspace_id: id.optional(),
    user_id: id.optional(),
  })
  .strict();
const shared = {
  id,
  revision: z.number().int().nonnegative().safe(),
  updated_at: timestamp,
  content_digest: digest,
};
const scoped = {
  scope: z.enum(["personal", "project", "team", "org"]),
  org_id: id.optional(),
  team_id: id.optional(),
  project_id: id.optional(),
};

type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
const json: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(json),
    z.record(json),
  ]),
);
const memorySchema = z
  .object({ ...shared, ...scoped, content: z.string() })
  .strict();
const preferenceSchema = z
  .object({
    ...shared,
    ...scoped,
    scope: z.enum(["personal", "project"]),
    key: id,
    value: json,
    approved: z.boolean(),
  })
  .strict();
const skillSchema = z
  .object({
    ...shared,
    ...scoped,
    name: id,
    version_hash: id,
    content: z.string(),
    model_bindings: z.array(modelSchema).optional(),
    verified_models: z.array(modelSchema).optional(),
  })
  .strict();
const strategySchema = z
  .object({
    ...shared,
    ...modelSchema.shape,
    model_family: id.optional(),
    edit_strategy: id.optional(),
    context_strategy_id: id.optional(),
    prompt_style: id.optional(),
    parameters: z.record(json),
  })
  .strict();
const payloadSchema = z
  .object({
    bundle_version: z.literal(PORTABILITY_BUNDLE_VERSION),
    schema_version: z.literal(1),
    exported_at: timestamp,
    source_model: modelSchema,
    source_scope: scopeSchema,
    memories: z.array(memorySchema),
    preferences: z.array(preferenceSchema),
    skills: z.array(skillSchema),
    model_strategies: z.array(strategySchema),
  })
  .strict();
export const KnowledgeBundleSchema = payloadSchema
  .extend({ checksum: digest })
  .strict();
export type KnowledgeBundle = z.infer<typeof KnowledgeBundleSchema>;
export type PortabilityScope = z.infer<typeof scopeSchema>;
export type PortabilityModel = z.infer<typeof modelSchema>;
export type KnowledgeKind =
  | "memories"
  | "preferences"
  | "skills"
  | "model_strategies";
export type PortableKnowledge = Pick<KnowledgeBundle, KnowledgeKind>;
type KnowledgeItem = PortableKnowledge[KnowledgeKind][number];
type ScopedItem = Extract<KnowledgeItem, { scope: string }>;
type Preference = z.infer<typeof preferenceSchema>;
type Draft<T> = Omit<T, "content_digest"> & { content_digest?: string };

export type KnowledgeExportInput = Pick<
  KnowledgeBundle,
  "source_model" | "source_scope"
> & {
  exported_at?: string;
} & { [K in KnowledgeKind]: readonly Draft<PortableKnowledge[K][number]>[] };

const kinds = [
  "memories",
  "preferences",
  "skills",
  "model_strategies",
] as const;
const canonical = (value: unknown) =>
  canonicalJson(value, { undefinedMembers: "omit" });
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function contentDigest<T extends Draft<KnowledgeItem>>({
  content_digest: _digest,
  updated_at: _time,
  revision: _revision,
  ...content
}: T) {
  return sha256(canonical(content));
}
function prepare<T extends Draft<KnowledgeItem>>(items: readonly T[]) {
  return [...items]
    .sort((a, b) => compare(a.id, b.id))
    .map((item) => ({ ...item, content_digest: contentDigest(item) }));
}

export function exportKnowledgeBundle(
  input: KnowledgeExportInput,
): KnowledgeBundle {
  const bind = <T extends Draft<ScopedItem>>(item: T): T => {
    if (item.scope === "personal") return item;
    const { org_id, team_id, project_id } = input.source_scope;
    return {
      ...item,
      org_id: item.org_id ?? org_id,
      ...(item.scope !== "org" ? { team_id: item.team_id ?? team_id } : {}),
      ...(item.scope === "project"
        ? { project_id: item.project_id ?? project_id }
        : {}),
    };
  };
  const payload = payloadSchema.parse({
    bundle_version: PORTABILITY_BUNDLE_VERSION,
    schema_version: 1,
    exported_at: input.exported_at ?? new Date().toISOString(),
    source_model: input.source_model,
    source_scope: input.source_scope,
    memories: prepare(input.memories.map(bind)),
    preferences: prepare(input.preferences.map(bind)),
    skills: prepare(input.skills.map(bind)),
    model_strategies: prepare(input.model_strategies),
  });
  const bundle = { ...payload, checksum: sha256(canonical(payload)) };
  const validation = validateKnowledgeBundle(bundle, {
    scope: input.source_scope,
  });
  if (!validation.valid)
    throw new Error(`Invalid knowledge export: ${validation.issues[0]?.code}`);
  return bundle;
}

export interface KnowledgeTarget {
  scope: PortabilityScope;
  model?: PortabilityModel;
}
type IssueCode =
  | "unsupported_version"
  | "invalid_schema"
  | "checksum_mismatch"
  | "content_digest_mismatch"
  | "scope_mismatch"
  | "incompatible_strategy";
export interface KnowledgeValidationIssue {
  code: IssueCode;
  kind?: KnowledgeKind;
  id?: string;
}

function matchesModel(binding: PortabilityModel, target: PortabilityModel) {
  return (
    binding.provider === target.provider &&
    binding.model_id === target.model_id &&
    (binding.model_version === undefined ||
      binding.model_version === target.model_version)
  );
}
function sameProject(source: PortabilityScope, target: PortabilityScope) {
  return (
    source.org_id === target.org_id &&
    source.team_id === target.team_id &&
    source.project_id === target.project_id &&
    source.workspace_id === target.workspace_id
  );
}
function matchesScope(
  item: ScopedItem,
  source: PortabilityScope,
  target: PortabilityScope,
) {
  if (item.scope === "personal") {
    if (
      source.user_id !== target.user_id ||
      item.org_id ||
      item.team_id ||
      item.project_id
    )
      return false;
    return (
      sameProject(source, target) ||
      (source.user_id !== undefined &&
        source.org_id === target.org_id &&
        source.team_id === target.team_id &&
        "approved" in item &&
        item.approved)
    );
  }

  const level =
    item.scope === "org"
      ? "org_id"
      : item.scope === "team"
        ? "team_id"
        : "project_id";
  if (
    (item.scope === "org" && item.team_id) ||
    (item.scope !== "project" && item.project_id)
  )
    return false;
  for (const key of ["org_id", "team_id", "project_id"] as const) {
    const value = item[key] ?? source[key];
    if (item[key] !== undefined && item[key] !== source[key]) return false;
    if (value !== target[key] || (key === level && value === undefined))
      return false;
    if (key === level) return true;
  }
  return false;
}

export function validateKnowledgeBundle(
  input: unknown,
  target: KnowledgeTarget,
) {
  const fail = (code: IssueCode) => ({
    valid: false,
    bundle: undefined,
    issues: [{ code }] as KnowledgeValidationIssue[],
  });
  if (
    input &&
    typeof input === "object" &&
    (("bundle_version" in input &&
      input.bundle_version !== PORTABILITY_BUNDLE_VERSION) ||
      ("schema_version" in input && input.schema_version !== 1))
  )
    return fail("unsupported_version");
  let normalized: unknown;
  try {
    normalized = JSON.parse(canonical(input));
  } catch {
    return fail("invalid_schema");
  }
  const parsed = KnowledgeBundleSchema.safeParse(normalized);
  if (!parsed.success) return fail("invalid_schema");
  const { checksum, ...payload } = parsed.data;
  if (checksum !== sha256(canonical(payload))) return fail("checksum_mismatch");
  const issues: KnowledgeValidationIssue[] = [];
  for (const kind of kinds) {
    const ids = new Set<string>();
    const preferenceKeys = new Set<string>();
    for (const item of parsed.data[kind]) {
      const { id } = item;
      if (ids.has(id)) return fail("invalid_schema");
      ids.add(id);
      if ("key" in item) {
        const key = canonical([item.scope, item.key]);
        if (preferenceKeys.has(key)) return fail("invalid_schema");
        preferenceKeys.add(key);
      }
      if (item.content_digest !== contentDigest(item))
        issues.push({ code: "content_digest_mismatch", kind, id });
      if (
        "scope" in item
          ? !matchesScope(item, payload.source_scope, target.scope)
          : !sameProject(payload.source_scope, target.scope)
      )
        issues.push({ code: "scope_mismatch", kind, id });
      if (
        !("scope" in item) &&
        target.model &&
        !matchesModel(item, target.model)
      )
        issues.push({ code: "incompatible_strategy", kind, id });
    }
  }
  return { valid: issues.length === 0, bundle: parsed.data, issues };
}

export interface KnowledgeLocalState extends PortableKnowledge {
  deleted?: readonly {
    kind: KnowledgeKind;
    id: string;
    revision: number;
    updated_at: string;
  }[];
}
export type SyncConflictReason =
  | "content_divergence"
  | "stale_revision"
  | "deleted_locally"
  | "scope_mismatch";
export type SyncConflictPolicy =
  | "keep_local"
  | "take_imported"
  | "newest_wins"
  | "merge_preferences";
export interface SyncConflict {
  kind: KnowledgeKind;
  id: string;
  reasons: SyncConflictReason[];
  imported: KnowledgeItem;
  local?: KnowledgeItem;
  tombstone?: NonNullable<KnowledgeLocalState["deleted"]>[number];
}
export interface SyncConflictOverride {
  kind: KnowledgeKind;
  id: string;
  policy: SyncConflictPolicy;
}

function scopeIdentity(item: ScopedItem) {
  return canonical([
    item.scope,
    item.org_id ?? null,
    item.team_id ?? null,
    item.project_id ?? null,
  ]);
}
function modelIdentity(item: PortabilityModel) {
  return canonical([item.provider, item.model_id, item.model_version ?? null]);
}
const identity = (kind: KnowledgeKind, id: string) => canonical([kind, id]);

export function detectSyncConflicts(
  bundle: PortableKnowledge,
  localState: KnowledgeLocalState,
): SyncConflict[] {
  const conflicts: SyncConflict[] = [];
  const deleted = new Map(
    localState.deleted?.map((item) => [identity(item.kind, item.id), item]),
  );
  for (const kind of kinds) {
    const byId = new Map<string, KnowledgeItem>(
      localState[kind].map((item) => [item.id, item]),
    );
    const byPreference = new Map(
      localState.preferences.map((item) => [
        canonical([scopeIdentity(item), item.key]),
        item,
      ]),
    );
    for (const imported of bundle[kind]) {
      const local =
        byId.get(imported.id) ??
        ("key" in imported
          ? byPreference.get(canonical([scopeIdentity(imported), imported.key]))
          : undefined);
      const tombstone =
        deleted.get(identity(kind, imported.id)) ??
        deleted.get(identity(kind, local?.id ?? imported.id));
      const reasons: SyncConflictReason[] = [];
      if (
        local &&
        "scope" in local &&
        "scope" in imported &&
        scopeIdentity(local) !== scopeIdentity(imported)
      )
        reasons.push("scope_mismatch");
      if (
        local &&
        !("scope" in local) &&
        !("scope" in imported) &&
        modelIdentity(local) !== modelIdentity(imported)
      )
        reasons.push("scope_mismatch");
      if (
        local &&
        "key" in local &&
        "key" in imported &&
        local.key !== imported.key &&
        byPreference.has(canonical([scopeIdentity(imported), imported.key]))
      )
        reasons.push("scope_mismatch");
      if (tombstone) reasons.push("deleted_locally");
      if (
        Math.max(local?.revision ?? -1, tombstone?.revision ?? -1) >
        imported.revision
      )
        reasons.push("stale_revision");
      if (local && local.content_digest !== imported.content_digest)
        reasons.push("content_divergence");
      if (reasons.length)
        conflicts.push({
          kind,
          id: imported.id,
          reasons,
          imported,
          ...(local ? { local } : {}),
          ...(tombstone ? { tombstone } : {}),
        });
    }
  }
  return conflicts;
}

function mergePreference(
  local: Preference,
  imported: Preference,
): Preference | undefined {
  if (local.key !== imported.key) return undefined;
  const isObject = (value: JsonValue): value is Record<string, JsonValue> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObject(local.value) || !isObject(imported.value)) return undefined;
  const revision = Math.max(local.revision, imported.revision) + 1;
  if (!Number.isSafeInteger(revision)) return undefined;
  const merged = {
    ...local,
    revision,
    updated_at:
      Date.parse(local.updated_at) >= Date.parse(imported.updated_at)
        ? local.updated_at
        : imported.updated_at,
    value: { ...imported.value, ...local.value },
    approved: local.approved && imported.approved,
  };
  return { ...merged, content_digest: contentDigest(merged) };
}

export function resolveSyncConflicts(
  conflicts: readonly SyncConflict[],
  policy: SyncConflictPolicy,
  overrides: readonly SyncConflictOverride[] = [],
) {
  const byItem = new Map(
    overrides.map((item) => [identity(item.kind, item.id), item.policy]),
  );
  return conflicts.map((conflict) => {
    const chosen = byItem.get(identity(conflict.kind, conflict.id)) ?? policy;
    const { imported, local, reasons, tombstone } = conflict;
    const keep = { ...conflict, action: "keep_local" as const, item: local };
    const take = {
      ...conflict,
      action: "take_imported" as const,
      item: imported,
    };
    if (reasons.includes("scope_mismatch")) return keep;
    if (chosen === "take_imported") return take;
    if (chosen === "newest_wins") {
      const newest = Math.max(
        local ? Date.parse(local.updated_at) : -Infinity,
        tombstone ? Date.parse(tombstone.updated_at) : -Infinity,
      );
      return Date.parse(imported.updated_at) > newest ? take : keep;
    }
    if (
      chosen === "merge_preferences" &&
      !tombstone &&
      local &&
      "key" in local &&
      "key" in imported
    ) {
      const merged = mergePreference(local, imported);
      if (merged)
        return { ...conflict, action: "merged" as const, item: merged };
    }
    return keep;
  });
}

export type SkillPortability =
  | "verified_for_target"
  | "needs_reevaluation"
  | "portable_untested"
  | "incompatible_strategy";
export interface ModelSwitchInput extends PortableKnowledge {
  from_model: PortabilityModel;
  to_model: PortabilityModel;
}

export function planModelSwitch(input: ModelSwitchInput) {
  const {
    from_model,
    to_model,
    memories,
    preferences,
    skills,
    model_strategies,
  } = input;
  const classified_skills = skills.map((skill) => {
    const bindings = skill.model_bindings ?? [];
    const verified = skill.verified_models ?? [];
    const status: SkillPortability =
      bindings.length &&
      !bindings.some((binding) => matchesModel(binding, to_model))
        ? "incompatible_strategy"
        : verified.some((binding) => matchesModel(binding, to_model))
          ? "verified_for_target"
          : verified.length || bindings.length
            ? "needs_reevaluation"
            : "portable_untested";
    return { skill, status };
  });
  return {
    memories: [...memories],
    preferences: preferences.filter(
      (item) => item.scope !== "personal" || item.approved,
    ),
    active_strategies: model_strategies.filter((item) =>
      matchesModel(item, to_model),
    ),
    parked_strategies: model_strategies.filter(
      (item) => !matchesModel(item, to_model),
    ),
    from_model,
    classified_skills,
    reevaluation_queue: classified_skills.flatMap(({ skill, status }) =>
      status === "needs_reevaluation" || status === "portable_untested"
        ? [
            {
              skill_id: skill.id,
              version_hash: skill.version_hash,
              target_model: to_model,
              reason: status,
            },
          ]
        : [],
    ),
  };
}

export interface KnowledgeImportOptions {
  target: KnowledgeTarget & { model: PortabilityModel };
  policy: SyncConflictPolicy;
  overrides?: readonly SyncConflictOverride[];
}

/** Plans an import into the caller's authorized scope; does not write to stores. */
export function importKnowledgeBundle(
  input: unknown,
  localState: KnowledgeLocalState,
  options: KnowledgeImportOptions,
) {
  const { bundle, issues } = validateKnowledgeBundle(input, options.target);
  if (!bundle || issues.some(({ code }) => code === "content_digest_mismatch"))
    return { status: "rejected" as const, issues };
  const blocked = new Set(
    issues.flatMap(({ code, kind, id }) =>
      code === "scope_mismatch" && kind && id ? [identity(kind, id)] : [],
    ),
  );
  const eligible = <K extends KnowledgeKind>(kind: K) =>
    (bundle[kind] as PortableKnowledge[K][number][]).filter(
      (item) => !blocked.has(identity(kind, item.id)),
    );
  const incoming: PortableKnowledge = {
    memories: eligible("memories"),
    preferences: eligible("preferences"),
    skills: eligible("skills"),
    model_strategies: eligible("model_strategies"),
  };
  const conflicts = detectSyncConflicts(incoming, localState);
  const resolutions = resolveSyncConflicts(
    conflicts,
    options.policy,
    options.overrides,
  );
  const decisions = new Map(
    resolutions.map((item) => [identity(item.kind, item.id), item]),
  );
  const restored = new Set(
    resolutions.flatMap((resolution) => {
      if (resolution.action !== "take_imported") return [];
      return [
        identity(resolution.kind, resolution.id),
        ...(resolution.local
          ? [identity(resolution.kind, resolution.local.id)]
          : []),
      ];
    }),
  );
  const reconcile = <K extends KnowledgeKind>(kind: K) => {
    const items = new Map<string, PortableKnowledge[K][number]>(
      localState[kind].map((item) => [item.id, item]),
    );
    for (const item of incoming[kind]) {
      const resolution = decisions.get(identity(kind, item.id));
      if (resolution?.action === "keep_local") continue;
      if (resolution?.local && resolution.local.id !== item.id)
        items.delete(resolution.local.id);
      const selected = resolution?.item ?? item;
      items.set(selected.id, selected);
    }
    return [...items.values()];
  };
  const state: KnowledgeLocalState = {
    memories: reconcile("memories") as PortableKnowledge["memories"],
    preferences: reconcile("preferences") as PortableKnowledge["preferences"],
    skills: reconcile("skills") as PortableKnowledge["skills"],
    model_strategies: reconcile(
      "model_strategies",
    ) as PortableKnowledge["model_strategies"],
    ...(localState.deleted
      ? {
          deleted: localState.deleted.filter(
            (item) => !restored.has(identity(item.kind, item.id)),
          ),
        }
      : {}),
  };
  const modelSwitch = planModelSwitch({
    ...state,
    from_model: bundle.source_model,
    to_model: options.target.model,
  });
  return {
    status: "imported" as const,
    state,
    issues,
    conflicts,
    resolutions,
    model_switch: modelSwitch,
  };
}
