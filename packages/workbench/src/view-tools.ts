import {
  canonicalJson,
  canonicalPlanHash,
  defaultViewPlan,
  MAX_CARDS,
  MAX_CHANGE_HISTORY,
  MAX_CHANGE_LOG,
  VIEW_PLAN_VERSION,
  VIEW_PRESETS,
  VIEW_ROUTES,
  type ViewCard,
  ViewCardSchema,
  type ViewChange,
  type ViewPlan,
  type ViewPlanRecord,
  type ViewPreset,
  ViewPresetSchema,
  validateViewPlan,
} from "@mars/contracts";

/**
 * V1 host View tools (ROADMAP §3).
 *
 * Six Outpost-scoped tools run on a per-Outpost view record. Rules enforced
 * here, before a plan reaches the desktop frame:
 * - a fixed card registry and strict limits (from `@mars/contracts`);
 * - the user's switch gates every Rover write; a Rover can never turn it on;
 * - user-pinned cards win: a Rover cannot replace or remove them;
 * - a rejected call returns a fixed tool error and never changes the record;
 * - each accepted change keeps one history entry and one change-log entry;
 * - one reply makes at most 4 changes, coalesced into one undo step.
 */

export const VIEW_TOOL_NAMES = [
  "mars_view_read",
  "mars_view_layout",
  "mars_view_pin",
  "mars_view_unpin",
  "mars_view_open",
  "mars_view_reset",
] as const;
export type ViewToolName = (typeof VIEW_TOOL_NAMES)[number];

/** Calls (reads + writes) allowed in one reply. */
export const MAX_VIEW_CALLS_PER_REPLY = 12;
/** Accepted changes allowed in one reply (ROADMAP §3). */
export const MAX_VIEW_CHANGES_PER_REPLY = 4;

export const VIEW_TOOL_LIMITS = {
  max_cards: MAX_CARDS,
  history: MAX_CHANGE_HISTORY,
  change_log: MAX_CHANGE_LOG,
  changes_per_reply: MAX_VIEW_CHANGES_PER_REPLY,
  calls_per_reply: MAX_VIEW_CALLS_PER_REPLY,
} as const;

export const VIEW_CARD_REGISTRY = [
  "plan",
  "steps",
  "files",
  "preview",
  "checks",
  "table",
  "chart",
  "note",
  "links",
] as const;

export const VIEW_TOOL_ERRORS = {
  switchOff: "The switch is off. The user must allow Rover view changes first.",
  userCard:
    "That card is pinned by the user. A Rover cannot change or remove it.",
  unknownTool: "Unknown view tool.",
  badArgs: "The view tool arguments are not valid.",
  maxCards: "A view plan can show at most 6 cards.",
  noCard: "No card has that id.",
  unknownArtifact: "That artifact is not in this Outpost's host records.",
} as const;

export interface ViewToolContext {
  /** Who is calling: the Outpost's Rover, or the user. */
  by: "rover" | "user";
  /** Display name written to the change log ("Ember", "You", ...). */
  byName: string;
  /** Clock value (seconds or ms; only compared with itself). */
  now: number;
  /** Host-record lookup for artifacts (preview cards and artifact links). */
  artifactExists: (id: string) => boolean;
  /** Reply identifier used for per-reply limits and coalescing. */
  replyId?: string;
}

export interface ViewToolSuccess {
  ok: true;
  result: unknown;
  record: ViewPlanRecord;
  change?: ViewChange;
}

export interface ViewToolFailure {
  ok: false;
  error: string;
  record: ViewPlanRecord;
}

export type ViewToolOutcome = ViewToolSuccess | ViewToolFailure;

/** True when the caller is the Outpost's Rover rather than the user. */
function isRover(ctx: ViewToolContext): boolean {
  return ctx.by === "rover";
}

function cloneRecord(record: ViewPlanRecord): ViewPlanRecord {
  return structuredClone(record);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Fixed, non-echoing message for a card schema failure. */
function safeCardError(error: unknown): string {
  const issue = (
    error as { issues?: Array<{ code?: string; message?: string }> }
  )?.issues?.[0];
  if (!issue) return "The card is not valid.";
  if (issue.code === "custom" && typeof issue.message === "string")
    return issue.message;
  switch (issue.code) {
    case "unrecognized_keys":
      return "A field is not allowed on a card.";
    case "invalid_enum_value":
    case "invalid_literal":
      return "A card field has an unsupported value.";
    case "invalid_union":
    case "invalid_union_discriminator":
      return "The card has an unknown kind or invalid fields.";
    case "invalid_type":
      return "A required card field is missing or has the wrong type.";
    case "too_big":
      return "A card value is over its limit.";
    case "too_small":
      return "A card value is under its limit.";
    default:
      return "The card is not valid.";
  }
}

function pushCapped<T>(list: T[], item: T, cap: number): T[] {
  const next = [...list, item];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

function withChange(
  record: ViewPlanRecord,
  plan: ViewPlan,
  label: string,
  ctx: ViewToolContext,
  counted: boolean,
): { record: ViewPlanRecord; change: ViewChange } {
  const change: ViewChange = {
    at: ctx.now,
    label: label.slice(0, 120),
    by: ctx.byName.slice(0, 64),
    preset: plan.preset,
  };
  const next: ViewPlanRecord = {
    plan,
    switch_on: record.switch_on,
    history: pushCapped(record.history, record.plan, MAX_CHANGE_HISTORY),
    changes: pushCapped(record.changes, change, MAX_CHANGE_LOG),
    last_rover_change:
      isRover(ctx) && counted ? ctx.now : record.last_rover_change,
    changed_at: counted ? ctx.now : record.changed_at,
  };
  return { record: next, change };
}

function samePlan(a: ViewPlan, b: ViewPlan): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function ok(
  result: unknown,
  record: ViewPlanRecord,
  change?: ViewChange,
): ViewToolSuccess {
  return change
    ? { ok: true, result, record, change }
    : { ok: true, result, record };
}

function fail(error: string, record: ViewPlanRecord): ViewToolFailure {
  return { ok: false, error, record };
}

/** Default stored record for an Outpost that has no view yet. */
export function createViewRecord(
  preset: ViewPreset = "chat",
  switchOn = true,
): ViewPlanRecord {
  return {
    plan: defaultViewPlan(preset),
    switch_on: switchOn,
    history: [],
    changes: [],
    last_rover_change: null,
    changed_at: null,
  };
}

/**
 * Owner-only switch. The Rover path never calls this to turn the switch on;
 * only the user's settings and Outpost menu change it.
 */
export function setViewSwitch(
  record: ViewPlanRecord,
  on: boolean,
  now: number,
  byName?: string,
): ViewPlanRecord {
  const next = cloneRecord(record);
  next.switch_on = on;
  next.changed_at = now;
  if (byName) {
    const change: ViewChange = {
      at: now,
      label: `turned Rover view changes ${on ? "on" : "off"}`,
      by: byName.slice(0, 64),
      preset: next.plan.preset,
    };
    next.changes = pushCapped(next.changes, change, MAX_CHANGE_LOG);
  }
  return next;
}

/** User helper: Undo applies the previous valid plan from history. */
export function undoViewChange(
  record: ViewPlanRecord,
  now: number,
  byName = "You",
): ViewPlanRecord {
  if (record.history.length === 0) return cloneRecord(record);
  const previous = record.history[record.history.length - 1];
  if (!previous) return cloneRecord(record);
  const change: ViewChange = {
    at: now,
    label: "undid the last view change",
    by: byName.slice(0, 64),
    preset: previous.preset,
  };
  return {
    plan: structuredClone(previous),
    switch_on: record.switch_on,
    history: record.history.slice(0, -1),
    changes: pushCapped(record.changes, change, MAX_CHANGE_LOG),
    last_rover_change: record.last_rover_change,
    changed_at: now,
  };
}

/** User helper: Reset returns to the default view; the old plan stays in history. */
export function resetView(
  record: ViewPlanRecord,
  now: number,
  byName = "You",
): ViewPlanRecord {
  const plan = defaultViewPlan("chat");
  if (samePlan(record.plan, plan)) return cloneRecord(record);
  const change: ViewChange = {
    at: now,
    label: "reset the layout",
    by: byName.slice(0, 64),
    preset: "chat",
  };
  return {
    plan,
    switch_on: record.switch_on,
    history: pushCapped(record.history, record.plan, MAX_CHANGE_HISTORY),
    changes: pushCapped(record.changes, change, MAX_CHANGE_LOG),
    last_rover_change: record.last_rover_change,
    changed_at: now,
  };
}

/**
 * Pure tool call: never mutates the input record. On failure the record is
 * returned as-is; on success a new record is returned.
 */
export function applyViewTool(
  tool: string,
  args: unknown,
  record: ViewPlanRecord,
  ctx: ViewToolContext,
): ViewToolOutcome {
  if (!(VIEW_TOOL_NAMES as readonly string[]).includes(tool)) {
    return fail(VIEW_TOOL_ERRORS.unknownTool, record);
  }
  if (args !== undefined && args !== null && !isObject(args)) {
    return fail(VIEW_TOOL_ERRORS.badArgs, record);
  }
  const raw = (args ?? {}) as Record<string, unknown>;
  const rover = isRover(ctx);
  const artifactExists = ctx.artifactExists;

  // Reads are always allowed, even when the switch is off.
  if (tool === "mars_view_read") {
    return ok(
      {
        preset: record.plan.preset,
        cards: structuredClone(record.plan.cards),
        card_ids: record.plan.cards.map((card) => card.id),
        switch_on: record.switch_on,
        can_change: rover ? record.switch_on : true,
        limits: VIEW_TOOL_LIMITS,
        registry: VIEW_CARD_REGISTRY,
        presets: VIEW_PRESETS,
      },
      record,
    );
  }

  if (rover && !record.switch_on) {
    return fail(VIEW_TOOL_ERRORS.switchOff, record);
  }

  switch (tool) {
    case "mars_view_layout": {
      const parsed = ViewPresetSchema.safeParse(raw.preset);
      if (!parsed.success) return fail("Unknown layout preset.", record);
      const plan: ViewPlan = { ...record.plan, preset: parsed.data };
      if (samePlan(plan, record.plan)) {
        return ok({ preset: plan.preset, changed: false }, record);
      }
      const valid = validateViewPlan(plan, artifactExists);
      if (!valid.ok) return fail(valid.error, record);
      const { record: next, change } = withChange(
        record,
        valid.plan,
        `chose the ${parsed.data} layout`,
        ctx,
        true,
      );
      return ok({ preset: plan.preset, changed: true }, next, change);
    }

    case "mars_view_pin": {
      const inputCard = raw.card;
      if (!isObject(inputCard)) return fail(VIEW_TOOL_ERRORS.badArgs, record);
      const origin = rover ? "rover" : "user";
      const parsed = ViewCardSchema.safeParse({
        ...inputCard,
        origin,
      });
      if (!parsed.success) return fail(safeCardError(parsed.error), record);
      const card: ViewCard = parsed.data;
      const id = card.id.trim();
      const index = record.plan.cards.findIndex((c) => c.id.trim() === id);
      const existing = index >= 0 ? record.plan.cards[index] : undefined;
      if (rover && existing && existing.origin === "user") {
        return fail(VIEW_TOOL_ERRORS.userCard, record);
      }
      let cards: ViewCard[];
      if (existing) {
        cards = record.plan.cards.map((c, i) =>
          i === index ? { ...card, id } : c,
        );
      } else {
        if (record.plan.cards.length >= MAX_CARDS) {
          return fail(VIEW_TOOL_ERRORS.maxCards, record);
        }
        cards = [...record.plan.cards, { ...card, id }];
      }
      const plan: ViewPlan = { ...record.plan, cards };
      const valid = validateViewPlan(plan, artifactExists);
      if (!valid.ok) return fail(valid.error, record);
      if (samePlan(valid.plan, record.plan)) {
        return ok(
          { cards: valid.plan.cards.map((c) => c.id), changed: false },
          record,
        );
      }
      const label = `pinned ${card.title.trim()}`.slice(0, 120);
      const { record: next, change } = withChange(
        record,
        valid.plan,
        label,
        ctx,
        true,
      );
      return ok(
        { cards: valid.plan.cards.map((c) => c.id), changed: true },
        next,
        change,
      );
    }

    case "mars_view_unpin": {
      if (typeof raw.id !== "string")
        return fail(VIEW_TOOL_ERRORS.badArgs, record);
      const id = raw.id.trim();
      if (id.length < 1 || id.length > 32)
        return fail(VIEW_TOOL_ERRORS.noCard, record);
      const existing = record.plan.cards.find((c) => c.id.trim() === id);
      if (!existing) return fail(VIEW_TOOL_ERRORS.noCard, record);
      if (rover && existing.origin === "user") {
        return fail(VIEW_TOOL_ERRORS.userCard, record);
      }
      const plan: ViewPlan = {
        ...record.plan,
        cards: record.plan.cards.filter((c) => c.id.trim() !== id),
      };
      const valid = validateViewPlan(plan, artifactExists);
      if (!valid.ok) return fail(valid.error, record);
      const label = `removed ${existing.title.trim()}`.slice(0, 120);
      const { record: next, change } = withChange(
        record,
        valid.plan,
        label,
        ctx,
        true,
      );
      return ok(
        { cards: valid.plan.cards.map((c) => c.id), changed: true },
        next,
        change,
      );
    }

    case "mars_view_open": {
      if (typeof raw.artifact_id !== "string")
        return fail(VIEW_TOOL_ERRORS.badArgs, record);
      const artifactId = raw.artifact_id.trim();
      if (artifactId.length < 1 || artifactId.length > 128) {
        return fail(VIEW_TOOL_ERRORS.badArgs, record);
      }
      if (!artifactExists(artifactId)) {
        return fail(VIEW_TOOL_ERRORS.unknownArtifact, record);
      }
      const origin = rover ? "rover" : "user";
      const index = record.plan.cards.findIndex(
        (c) => c.id.trim() === "preview",
      );
      const existing = index >= 0 ? record.plan.cards[index] : undefined;
      if (rover && existing && existing.origin === "user") {
        return fail(VIEW_TOOL_ERRORS.userCard, record);
      }
      const preview: ViewCard = {
        id: "preview",
        title: "Preview",
        origin,
        data: { kind: "preview", artifact_id: artifactId },
      };
      let cards: ViewCard[];
      if (existing) {
        cards = record.plan.cards.map((c, i) => (i === index ? preview : c));
      } else {
        if (record.plan.cards.length >= MAX_CARDS) {
          return fail(VIEW_TOOL_ERRORS.maxCards, record);
        }
        cards = [...record.plan.cards, preview];
      }
      const plan: ViewPlan = { ...record.plan, cards };
      const valid = validateViewPlan(plan, artifactExists);
      if (!valid.ok) return fail(valid.error, record);
      if (samePlan(valid.plan, record.plan)) {
        return ok({ artifact_id: artifactId, changed: false }, record);
      }
      const { record: next, change } = withChange(
        record,
        valid.plan,
        "opened the preview",
        ctx,
        true,
      );
      return ok({ artifact_id: artifactId, changed: true }, next, change);
    }

    case "mars_view_reset": {
      const plan = defaultViewPlan("chat");
      if (samePlan(plan, record.plan)) {
        return ok({ preset: "chat", cards: [], changed: false }, record);
      }
      const valid = validateViewPlan(plan, artifactExists);
      if (!valid.ok) return fail(valid.error, record);
      const { record: next, change } = withChange(
        record,
        valid.plan,
        "reset the layout",
        ctx,
        true,
      );
      return ok({ preset: "chat", cards: [], changed: true }, next, change);
    }

    default:
      return fail(VIEW_TOOL_ERRORS.unknownTool, record);
  }
}

export interface AcceptedViewChange {
  record: ViewPlanRecord;
  change?: ViewChange | undefined;
  at: number;
  by: string;
  /** True when a Rover made the change (explicit; `by` is only a display name). */
  rover?: boolean | undefined;
}

/**
 * Coalesce every accepted change of one reply into ONE transition:
 * one history entry (the plan before the reply), one change-log entry
 * summarizing the labels, and the final plan. One Undo step per reply.
 */
export function coalesceReplyChanges(
  recordBefore: ViewPlanRecord,
  accepted: AcceptedViewChange[],
): ViewPlanRecord {
  const changed = accepted.filter((entry) => entry.change !== undefined);
  if (changed.length === 0) return cloneRecord(recordBefore);
  const last = changed[changed.length - 1];
  if (!last) return cloneRecord(recordBefore);
  const labels: string[] = [];
  for (const entry of changed) {
    const label = entry.change?.label;
    if (label && labels[labels.length - 1] !== label) labels.push(label);
  }
  const summary =
    labels.length <= 1
      ? (labels[0] ?? "changed the view")
      : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  const finalChange = last.change as ViewChange;
  const roverLast = last.rover ?? last.by !== "You";
  const change: ViewChange = {
    at: finalChange.at,
    label: summary.slice(0, 120),
    by: finalChange.by,
    preset: last.record.plan.preset,
  };
  return {
    plan: structuredClone(last.record.plan),
    switch_on: last.record.switch_on,
    history: pushCapped(
      recordBefore.history,
      recordBefore.plan,
      MAX_CHANGE_HISTORY,
    ),
    changes: pushCapped(recordBefore.changes, change, MAX_CHANGE_LOG),
    last_rover_change: roverLast
      ? finalChange.at
      : recordBefore.last_rover_change,
    changed_at: finalChange.at,
  };
}

export { VIEW_PLAN_VERSION, VIEW_ROUTES, canonicalPlanHash };
