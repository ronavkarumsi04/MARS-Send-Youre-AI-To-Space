import { z } from "zod";

/**
 * Host Rover config (`mars.rovers/v1`) for R1.
 *
 * A Rover is a named preset of launch defaults: model, effort, tool grants,
 * approval defaults and a view style. It adds no agent loop. A new Outpost
 * resolves its Rover once and stores the resulting `RoverSnapshot` on the
 * Outpost record, so a later Rover edit never changes an existing Outpost.
 *
 * Wire mapping note: `tasks.create` accepts `model_id` and `tasks.start`
 * accepts `approvals` plus `model_id` (see `protocol.ts`). The host protocol has
 * no effort or view-style field, so those stay in the Outpost record only.
 */

export const ROVER_SCHEMA = "mars.rovers/v1";
export const MAX_ROVERS = 32;

export const ROVER_EFFORTS = ["low", "standard", "high"] as const;
export const ROVER_VIEW_PRESETS = [
  "chat",
  "workbench",
  "review",
  "board",
  "focus",
] as const;

export const RoverIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
export const RoverEffortSchema = z.enum(ROVER_EFFORTS);
export const RoverViewPresetSchema = z.enum(ROVER_VIEW_PRESETS);

const GrantsSchema = z
  .object({ read: z.boolean(), write: z.boolean(), execute: z.boolean() })
  .strict();

export const RoverViewSchema = z
  .object({ preset: RoverViewPresetSchema, adapt: z.boolean() })
  .strict();
export type RoverView = z.infer<typeof RoverViewSchema>;
export type RoverApprovals = z.infer<typeof GrantsSchema>;
export type RoverEffort = z.infer<typeof RoverEffortSchema>;

export const RoverSchema = z
  .object({
    id: RoverIdSchema,
    name: z.string().min(1).max(40),
    role: z.string().min(1).max(40),
    model: z.string().min(1).max(80),
    effort: RoverEffortSchema,
    tools: GrantsSchema,
    approvals: GrantsSchema,
    view: RoverViewSchema,
  })
  .strict();
export type Rover = z.infer<typeof RoverSchema>;

export const RoverConfigSchema = z
  .object({
    schema_version: z.literal(1),
    rovers: z.array(RoverSchema).max(MAX_ROVERS),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, rover] of value.rovers.entries()) {
      if (seen.has(rover.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rovers", index, "id"],
          message: "Rover ids must be unique.",
        });
        return;
      }
      seen.add(rover.id);
    }
  });
export type RoverConfig = {
  schema_version: 1;
  rovers: Rover[];
};

/** Frozen-default snapshot stored on an Outpost record. */
export const RoverSnapshotSchema = z
  .object({
    rover_id: RoverIdSchema,
    name: z.string().min(1).max(40),
    role: z.string().min(1).max(40),
    model: z.string().min(1).max(80),
    effort: RoverEffortSchema,
    tool_grants: GrantsSchema,
    approvals: GrantsSchema,
    view: RoverViewSchema,
  })
  .strict();
export type RoverSnapshot = z.infer<typeof RoverSnapshotSchema>;

export const OutpostRecordSchema = z
  .object({
    schema_version: z.literal(1),
    outpost_id: z.string().min(1).max(128),
    created_at: z.string().datetime({ offset: true }),
    rover_snapshot: RoverSnapshotSchema,
    view_style: RoverViewSchema,
  })
  .strict();
export type OutpostRecord = z.infer<typeof OutpostRecordSchema>;

/** Effective launch options derived from a Rover (or a stored snapshot). */
export interface RoverLaunch {
  model_id: string;
  approvals: RoverApprovals;
  effort: RoverEffort;
  view: RoverView;
}

export interface ResolvedRoverLaunch {
  rover_id: string;
  launch: RoverLaunch;
  snapshot: RoverSnapshot;
}

export interface RoverLaunchRequest {
  /** Approval ceiling the caller allows. Omitted means all three are allowed. */
  approvals?: Partial<RoverApprovals>;
  /** Replaces the Rover's model when set and non-empty. */
  modelOverride?: string;
  /** Replaces the Rover's view style when set. */
  viewStyle?: RoverView;
}

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const ALL_TRUE: RoverApprovals = { read: true, write: true, execute: true };

/** The four starter Rovers (same ids and models as the desktop demo data). */
export const DEFAULT_ROVERS: Rover[] = [
  {
    id: "ember",
    name: "Ember",
    role: "Everyday copilot",
    model: "mars-ember",
    effort: "standard",
    tools: { read: true, write: true, execute: true },
    approvals: { read: true, write: true, execute: true },
    view: { preset: "chat", adapt: true },
  },
  {
    id: "scout",
    name: "Scout",
    role: "Research",
    model: "mars-comet",
    effort: "standard",
    tools: { read: true, write: false, execute: false },
    approvals: { read: true, write: false, execute: false },
    view: { preset: "chat", adapt: true },
  },
  {
    id: "fixer",
    name: "Fixer",
    role: "Code and checks",
    model: "mars-ember",
    effort: "high",
    tools: { read: true, write: true, execute: true },
    approvals: { read: true, write: true, execute: true },
    view: { preset: "chat", adapt: true },
  },
  {
    id: "scribe",
    name: "Scribe",
    role: "Writing",
    model: "mars-comet",
    effort: "standard",
    tools: { read: true, write: true, execute: false },
    approvals: { read: true, write: true, execute: false },
    view: { preset: "chat", adapt: true },
  },
];

const BUILTIN_ROVER_IDS: ReadonlySet<string> = new Set(
  DEFAULT_ROVERS.map((rover) => rover.id),
);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const ROVER_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "role",
  "model",
  "effort",
  "tools",
  "approvals",
  "view",
]);

function configError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Rover config is invalid.";
  if (issue.code === z.ZodIssueCode.custom) return issue.message;
  const path = issue.path;
  if (path[0] === "schema_version") {
    return "Rover config must have schema_version 1.";
  }
  if (
    issue.code === z.ZodIssueCode.too_big &&
    path.length === 1 &&
    path[0] === "rovers"
  ) {
    return `A Rover config holds at most ${MAX_ROVERS} rovers.`;
  }
  if (path[0] === "rovers" && typeof path[1] === "number") {
    if (path.length === 2) return "A Rover entry is invalid.";
    const field = String(path[2]);
    if (!ROVER_FIELDS.has(field)) {
      return `Rover at index ${path[1]} has an unknown field.`;
    }
    if (field === "id") {
      return `Rover at index ${path[1]} has an invalid id.`;
    }
    if (field === "effort") {
      return `Rover at index ${path[1]} has an invalid effort.`;
    }
    if (field === "tools" || field === "approvals") {
      return `Rover at index ${path[1]} has invalid ${field}.`;
    }
    if (field === "view") {
      return `Rover at index ${path[1]} has an invalid view.`;
    }
    return `Rover at index ${path[1]} has an invalid ${field}.`;
  }
  if (issue.code === z.ZodIssueCode.unrecognized_keys) {
    return "Rover config has an unknown field.";
  }
  return "Rover config must have schema_version 1 and rovers.";
}

/** Strict parser for `mars.rovers/v1`. Error strings never echo input values. */
export function parseRoverConfig(raw: unknown): ParseResult<RoverConfig> {
  const parsed = RoverConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: configError(parsed.error) };
  }
  return {
    ok: true,
    value: {
      schema_version: 1,
      rovers: clone(parsed.data.rovers),
    },
  };
}

export function defaultRoverConfig(): RoverConfig {
  return { schema_version: 1, rovers: clone(DEFAULT_ROVERS) };
}

export function isBuiltinRover(id: string): boolean {
  return BUILTIN_ROVER_IDS.has(id);
}

/**
 * In-memory host store for Rover config. The caller persists
 * `snapshotConfig()`; this class validates every write.
 */
export class RoverConfigStore {
  private config: RoverConfig;

  constructor(initial?: RoverConfig) {
    const parsed = parseRoverConfig(
      initial ?? { schema_version: 1, rovers: DEFAULT_ROVERS },
    );
    if (!parsed.ok) throw new Error(parsed.error);
    this.config = parsed.value;
  }

  list(): Rover[] {
    return clone(this.config.rovers);
  }

  get(id: string): Rover | undefined {
    const found = this.config.rovers.find((rover) => rover.id === id);
    return found ? clone(found) : undefined;
  }

  /** Adds a Rover or replaces one with the same id. */
  upsert(rover: Rover): ParseResult<Rover> {
    const parsed = RoverSchema.safeParse(rover);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path[0] !== undefined ? String(issue.path[0]) : "";
      if (issue?.code === z.ZodIssueCode.unrecognized_keys) {
        return { ok: false, error: "Rover has an unknown field." };
      }
      if (field === "id")
        return { ok: false, error: "Rover has an invalid id." };
      if (field === "effort") {
        return { ok: false, error: "Rover has an invalid effort." };
      }
      if (field === "view")
        return { ok: false, error: "Rover has an invalid view." };
      if (field === "tools" || field === "approvals") {
        return { ok: false, error: `Rover has invalid ${field}.` };
      }
      if (field) return { ok: false, error: `Rover has an invalid ${field}.` };
      return { ok: false, error: "Rover is invalid." };
    }
    const value = clone(parsed.data);
    const index = this.config.rovers.findIndex((r) => r.id === value.id);
    if (index >= 0) {
      this.config.rovers[index] = value;
    } else {
      if (this.config.rovers.length >= MAX_ROVERS) {
        return {
          ok: false,
          error: `A Rover config holds at most ${MAX_ROVERS} rovers.`,
        };
      }
      this.config.rovers.push(value);
    }
    return { ok: true, value: clone(value) };
  }

  /** Removes a custom Rover. The four starter Rovers cannot be removed. */
  remove(id: string): boolean {
    if (isBuiltinRover(id)) return false;
    const index = this.config.rovers.findIndex((rover) => rover.id === id);
    if (index < 0) return false;
    this.config.rovers.splice(index, 1);
    return true;
  }

  snapshotConfig(): RoverConfig {
    return clone(this.config);
  }
}

function clampApprovals(
  grants: RoverApprovals,
  approvals: RoverApprovals,
  caller: Partial<RoverApprovals> | undefined,
): RoverApprovals {
  const ceiling: RoverApprovals = {
    read: (caller?.read ?? true) === true,
    write: (caller?.write ?? true) === true,
    execute: (caller?.execute ?? true) === true,
  };
  return {
    read: ceiling.read && grants.read && approvals.read,
    write: ceiling.write && grants.write && approvals.write,
    execute: ceiling.execute && grants.execute && approvals.execute,
  };
}

/**
 * Resolves a new Outpost's launch from a Rover.
 *
 * Approvals are clamped by both the Rover's tool grants and the caller's
 * ceiling: a read-only tool grant can never be launched with write approval.
 */
export function resolveRoverLaunch(
  config: RoverConfig,
  roverId: string,
  request: RoverLaunchRequest = {},
): ParseResult<ResolvedRoverLaunch> {
  const parsedConfig = parseRoverConfig(config);
  if (!parsedConfig.ok) return { ok: false, error: parsedConfig.error };
  const rover = parsedConfig.value.rovers.find((r) => r.id === roverId);
  if (!rover) return { ok: false, error: "Unknown Rover." };

  const approvals = clampApprovals(
    rover.tools,
    rover.approvals,
    request.approvals,
  );
  const model =
    typeof request.modelOverride === "string" && request.modelOverride.trim()
      ? request.modelOverride.trim()
      : rover.model;
  if (model.length > 80) {
    return { ok: false, error: "Model override is too long." };
  }
  const view = request.viewStyle ? clone(request.viewStyle) : clone(rover.view);

  const snapshot: RoverSnapshot = {
    rover_id: rover.id,
    name: rover.name,
    role: rover.role,
    model,
    effort: rover.effort,
    tool_grants: clone(rover.tools),
    approvals: clone(approvals),
    view: clone(view),
  };
  const launch: RoverLaunch = {
    model_id: model,
    approvals,
    effort: rover.effort,
    view,
  };
  return { ok: true, value: { rover_id: rover.id, launch, snapshot } };
}

/**
 * Launch options for an Outpost: the stored snapshot always wins over the
 * current Rover config, and its approvals are clamped to the caller's ceiling.
 */
export function roverLaunchOptions(
  snapshot: RoverSnapshot,
  caller?: Partial<RoverApprovals>,
): RoverLaunch {
  return {
    model_id: snapshot.model,
    approvals: clampApprovals(snapshot.tool_grants, snapshot.approvals, caller),
    effort: snapshot.effort,
    view: clone(snapshot.view),
  };
}

export interface OutpostContext {
  outpost_id: string;
  created_at: string;
  approvals?: Partial<RoverApprovals>;
  modelOverride?: string;
  viewStyle?: RoverView;
}

/** Creates the Outpost record for a new Outpost with its frozen Rover snapshot. */
export function createOutpostRecord(
  config: RoverConfig,
  roverId: string,
  context: OutpostContext,
): ParseResult<{ record: OutpostRecord; launch: RoverLaunch }> {
  if (
    typeof context.outpost_id !== "string" ||
    context.outpost_id.length < 1 ||
    context.outpost_id.length > 128
  ) {
    return { ok: false, error: "Outpost id is invalid." };
  }
  if (
    !z.string().datetime({ offset: true }).safeParse(context.created_at).success
  ) {
    return { ok: false, error: "Outpost created_at is invalid." };
  }
  const launchRequest: RoverLaunchRequest = {
    ...(context.approvals !== undefined
      ? { approvals: context.approvals }
      : {}),
    ...(context.modelOverride !== undefined
      ? { modelOverride: context.modelOverride }
      : {}),
    ...(context.viewStyle !== undefined
      ? { viewStyle: context.viewStyle }
      : {}),
  };
  const resolved = resolveRoverLaunch(config, roverId, launchRequest);
  if (!resolved.ok) return resolved;
  const record: OutpostRecord = {
    schema_version: 1,
    outpost_id: context.outpost_id,
    created_at: context.created_at,
    rover_snapshot: clone(resolved.value.snapshot),
    view_style: clone(resolved.value.launch.view),
  };
  const checked = OutpostRecordSchema.safeParse(record);
  if (!checked.success)
    return { ok: false, error: "Outpost record is invalid." };
  return {
    ok: true,
    value: { record: checked.data, launch: resolved.value.launch },
  };
}

/**
 * Rebuilds an existing Outpost's launch after a Rover config change. The
 * stored snapshot is returned unchanged: existing Outposts never adopt new
 * Rover defaults.
 */
export function reconfigureOutpost(
  record: OutpostRecord,
  _config: RoverConfig,
): ParseResult<{ record: OutpostRecord; launch: RoverLaunch }> {
  const checked = OutpostRecordSchema.safeParse(record);
  if (!checked.success)
    return { ok: false, error: "Outpost record is invalid." };
  return {
    ok: true,
    value: {
      record: clone(checked.data),
      launch: roverLaunchOptions(checked.data.rover_snapshot),
    },
  };
}

/** Strict validator for a stored Outpost record (reload safety). */
export function parseOutpostRecord(raw: unknown): ParseResult<OutpostRecord> {
  const parsed = OutpostRecordSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: "Outpost record is invalid." };
  }
  return { ok: true, value: clone(parsed.data) };
}

export interface HostCreateParams<T> {
  task: T;
  model_id: string;
}

/** `tasks.create` wire fields that a Rover launch maps to. */
export function mapToHostCreateParams<T>(
  launch: RoverLaunch,
  task: T,
): HostCreateParams<T> {
  return { task, model_id: launch.model_id };
}

export interface HostStartParams {
  task_id: string;
  expected_revision: number;
  approvals: RoverApprovals;
  model_id: string;
}

/** `tasks.start` wire fields that a Rover launch maps to (no effort field on the wire). */
export function mapToHostStartParams(
  launch: RoverLaunch,
  taskId: string,
  expectedRevision: number,
): HostStartParams {
  return {
    task_id: taskId,
    expected_revision: expectedRevision,
    approvals: clone(launch.approvals),
    model_id: launch.model_id,
  };
}

/** Caller ceiling defaults used by the desktop when it has no stricter limit. */
export function callerApprovals(
  overrides: Partial<RoverApprovals> = {},
): RoverApprovals {
  return {
    read: overrides.read ?? ALL_TRUE.read,
    write: overrides.write ?? ALL_TRUE.write,
    execute: overrides.execute ?? ALL_TRUE.execute,
  };
}
