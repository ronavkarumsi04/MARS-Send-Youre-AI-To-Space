import {
  canonicalPlanHash,
  fallbackViewPlan,
  type ViewPlanRecord,
  ViewPlanRecordSchema,
  type ViewPreset,
  validateViewPlan,
} from "@mars/contracts";
import {
  type AcceptedViewChange,
  applyViewTool,
  coalesceReplyChanges,
  createViewRecord,
  MAX_VIEW_CALLS_PER_REPLY,
  MAX_VIEW_CHANGES_PER_REPLY,
  resetView,
  setViewSwitch,
  undoViewChange,
  type ViewToolContext,
} from "./view-tools";

/**
 * Host-side view store for V1.
 *
 * The Outpost record owns the current view plan; the event log is append-only
 * and carries a plain summary plus the canonical plan hash for every accepted
 * change. The store is in-memory (the real host passes validated records to
 * it and can persist `getRecord`), read-safe per Outpost, and never throws on
 * invalid saved data: an unknown version or bad plan silently falls back to
 * the default view.
 */

export type ViewEventKind = "tool" | "switch" | "undo" | "reset" | "reload";

export interface ViewEvent {
  event_id: string;
  outpost_id: string;
  at: number;
  kind: ViewEventKind;
  by: string;
  label: string;
  preset: ViewPreset;
  plan_hash: string;
}

export interface ViewStoreOptions {
  /** Host-record artifact lookup; defaults to "no artifacts". */
  artifactExists?: (id: string) => boolean;
  /** Default switch for Outposts without a stored record (ROADMAP: on). */
  defaultSwitchOn?: boolean;
  /** Upper bound for the in-memory event log per Outpost. */
  maxEventsPerOutpost?: number;
}

export interface ViewToolRunResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  record: ViewPlanRecord;
  event_id?: string;
}

interface ReplyRate {
  calls: number;
  changes: number;
  startRecord?: ViewPlanRecord;
  accepted: AcceptedViewChange[];
}

const MAX_REPLY_BUCKETS = 256;
const MAX_EVENTS_DEFAULT = 2000;

export const VIEW_STORE_ERRORS = {
  tooManyCalls: "Too many view tool calls in this reply.",
  tooManyChanges: "This reply reached the limit of 4 view changes.",
  nothingToUndo: "There is no view change to undo.",
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class ViewStore {
  private readonly records = new Map<string, ViewPlanRecord>();
  private readonly eventLog = new Map<string, ViewEvent[]>();
  private readonly rates = new Map<string, ReplyRate>();
  private readonly artifactExists: (id: string) => boolean;
  private readonly defaultSwitchOn: boolean;
  private readonly maxEvents: number;
  private eventSeq = 0;

  constructor(options: ViewStoreOptions = {}) {
    this.artifactExists = options.artifactExists ?? (() => false);
    this.defaultSwitchOn = options.defaultSwitchOn ?? true;
    this.maxEvents = options.maxEventsPerOutpost ?? MAX_EVENTS_DEFAULT;
  }

  /** Current validated record for an Outpost; creates a default when absent. */
  getRecord(outpostId: string): ViewPlanRecord {
    const existing = this.records.get(outpostId);
    if (existing) return structuredClone(existing);
    const fresh = createViewRecord("chat", this.defaultSwitchOn);
    this.records.set(outpostId, fresh);
    return structuredClone(fresh);
  }

  /** Outpost ids that have a record in this store. */
  listOutposts(): string[] {
    return [...this.records.keys()];
  }

  /**
   * Silently sanitize a record before storing it (strict schema + plan
   * validation + host-record checks). A valid bare plan (or a record with a
   * valid plan but bad other fields) keeps its cards and preset. Invalid data
   * becomes the default view. The owner's switch is never flipped back on by
   * a reload: an existing Outpost keeps its switch_on, a new one uses the
   * host default.
   */
  private sanitize(raw: unknown, outpostId?: string): ViewPlanRecord {
    const existingSwitch =
      (outpostId !== undefined
        ? this.records.get(outpostId)?.switch_on
        : undefined) ?? this.defaultSwitchOn;
    if (isObject(raw)) {
      const parsed = ViewPlanRecordSchema.safeParse(raw);
      if (parsed.success) {
        const planCheck = validateViewPlan(
          parsed.data.plan,
          this.artifactExists,
        );
        if (planCheck.ok) {
          const history = parsed.data.history.filter(
            (p) => validateViewPlan(p, this.artifactExists).ok,
          );
          return {
            plan: planCheck.plan,
            switch_on: parsed.data.switch_on,
            history,
            changes: parsed.data.changes,
            last_rover_change: parsed.data.last_rover_change,
            changed_at: parsed.data.changed_at,
          };
        }
      }
    }
    const rawPlan = isObject(raw) && "plan" in raw ? raw.plan : raw;
    const planCheck = validateViewPlan(rawPlan, this.artifactExists);
    if (planCheck.ok) {
      const base = createViewRecord(planCheck.plan.preset, existingSwitch);
      return { ...base, plan: planCheck.plan };
    }
    const fallback = fallbackViewPlan(rawPlan, this.artifactExists, "chat");
    return createViewRecord(fallback.preset, existingSwitch);
  }

  /** Store a record after validation. Returns the stored (sanitized) record. */
  putRecord(outpostId: string, rawRecord: unknown): ViewPlanRecord {
    const sanitized = this.sanitize(rawRecord, outpostId);
    this.records.set(outpostId, sanitized);
    return structuredClone(sanitized);
  }

  /**
   * Reload an Outpost's view from saved data. An unknown version or invalid
   * value falls back to the default view silently (no throw, no error text).
   */
  reloadFromSaved(
    outpostId: string,
    rawSaved: unknown,
    now = 0,
  ): ViewPlanRecord {
    const sanitized = this.sanitize(rawSaved, outpostId);
    const rawPlan =
      isObject(rawSaved) && "plan" in rawSaved ? rawSaved.plan : rawSaved;
    const valid = validateViewPlan(rawPlan, this.artifactExists).ok;
    this.records.set(outpostId, sanitized);
    const fellBack = !valid;
    this.appendEvent(outpostId, {
      at: now,
      kind: "reload",
      by: "host",
      label: fellBack ? "restored the default view" : "loaded the saved view",
      plan: sanitized.plan,
    });
    return structuredClone(sanitized);
  }

  /** Owner-only switch; records a change-log line and an event. */
  setSwitch(outpostId: string, on: boolean, now: number): ViewPlanRecord {
    const current = this.getRecord(outpostId);
    const next = setViewSwitch(current, on, now, "You");
    this.records.set(outpostId, next);
    this.appendEvent(outpostId, {
      at: now,
      kind: "switch",
      by: "You",
      label: `turned Rover view changes ${on ? "on" : "off"}`,
      plan: next.plan,
    });
    return structuredClone(next);
  }

  private rateFor(key: string): ReplyRate {
    let bucket = this.rates.get(key);
    if (!bucket) {
      bucket = { calls: 0, changes: 0, accepted: [] };
      if (this.rates.size >= MAX_REPLY_BUCKETS) {
        const oldest = this.rates.keys().next().value;
        if (oldest !== undefined) this.rates.delete(oldest);
      }
      this.rates.set(key, bucket);
    }
    return bucket;
  }

  /** Forget per-reply counters (a new reply id already starts fresh). */
  clearReply(outpostId: string, replyId?: string): void {
    if (replyId === undefined) {
      for (const key of [...this.rates.keys()]) {
        if (key.startsWith(`${outpostId}\u0000`)) this.rates.delete(key);
      }
      return;
    }
    this.rates.delete(`${outpostId}\u0000${replyId}`);
  }

  /**
   * Run one view tool with per-reply rate limits (12 calls, 4 accepted
   * changes) and coalesce all accepted changes of a reply into one transition
   * (one history entry, one change-log line, one Undo step).
   */
  runTool(
    outpostId: string,
    tool: string,
    args: unknown,
    ctx: ViewToolContext,
  ): ViewToolRunResult {
    const current = this.getRecord(outpostId);
    const bucket = this.rateFor(
      `${outpostId}\u0000${ctx.replyId ?? "default"}`,
    );
    if (bucket.calls >= MAX_VIEW_CALLS_PER_REPLY) {
      return {
        ok: false,
        error: VIEW_STORE_ERRORS.tooManyCalls,
        record: current,
      };
    }
    bucket.calls += 1;

    const outcome = applyViewTool(tool, args, current, ctx);
    if (!outcome.ok) {
      return { ok: false, error: outcome.error, record: current };
    }
    if (!outcome.change) {
      return { ok: true, result: outcome.result, record: current };
    }
    if (bucket.changes >= MAX_VIEW_CHANGES_PER_REPLY) {
      return {
        ok: false,
        error: VIEW_STORE_ERRORS.tooManyChanges,
        record: current,
      };
    }
    if (!bucket.startRecord) bucket.startRecord = current;
    bucket.accepted.push({
      record: outcome.record,
      change: outcome.change,
      at: ctx.now,
      by: ctx.byName,
      rover: ctx.by === "rover",
    });
    bucket.changes += 1;
    const coalesced = coalesceReplyChanges(bucket.startRecord, bucket.accepted);
    this.records.set(outpostId, coalesced);
    const event = this.appendEvent(outpostId, {
      at: ctx.now,
      kind: "tool",
      by: ctx.byName,
      label: outcome.change.label,
      plan: coalesced.plan,
    });
    return {
      ok: true,
      result: outcome.result,
      record: structuredClone(coalesced),
      event_id: event.event_id,
    };
  }

  /** User undo: apply the previous valid plan from history. */
  undo(
    outpostId: string,
    now: number,
  ): { ok: boolean; error?: string; record: ViewPlanRecord } {
    const current = this.getRecord(outpostId);
    if (current.history.length === 0) {
      return {
        ok: false,
        error: VIEW_STORE_ERRORS.nothingToUndo,
        record: current,
      };
    }
    const next = undoViewChange(current, now, "You");
    this.records.set(outpostId, next);
    this.appendEvent(outpostId, {
      at: now,
      kind: "undo",
      by: "You",
      label: "undid the last view change",
      plan: next.plan,
    });
    return { ok: true, record: structuredClone(next) };
  }

  /** User reset: return to the default view. */
  reset(
    outpostId: string,
    now: number,
  ): { ok: boolean; changed: boolean; record: ViewPlanRecord } {
    const current = this.getRecord(outpostId);
    const next = resetView(current, now, "You");
    if (canonicalPlanHash(next.plan) === canonicalPlanHash(current.plan)) {
      return { ok: true, changed: false, record: current };
    }
    this.records.set(outpostId, next);
    this.appendEvent(outpostId, {
      at: now,
      kind: "reset",
      by: "You",
      label: "reset the layout",
      plan: next.plan,
    });
    return { ok: true, changed: true, record: structuredClone(next) };
  }

  /** Copy of the Undo history (oldest first). */
  history(outpostId: string): ViewPlanRecord["history"] {
    return structuredClone(this.getRecord(outpostId).history);
  }

  /**
   * Cursor-paged event log. Pass the last returned `event_id` as
   * `afterEventId`; an unknown cursor returns an empty page (never skips or
   * duplicates). `limit` is capped at 200.
   */
  events(
    outpostId: string,
    afterEventId: string | null = null,
    limit = 100,
  ): ViewEvent[] {
    const list = this.eventLog.get(outpostId) ?? [];
    let start = 0;
    if (afterEventId !== null) {
      const index = list.findIndex((event) => event.event_id === afterEventId);
      if (index < 0) return [];
      start = index + 1;
    }
    const cap = Math.max(1, Math.min(200, Math.floor(limit) || 1));
    return structuredClone(list.slice(start, start + cap));
  }

  eventCount(outpostId: string): number {
    return (this.eventLog.get(outpostId) ?? []).length;
  }

  private appendEvent(
    outpostId: string,
    input: {
      at: number;
      kind: ViewEventKind;
      by: string;
      label: string;
      plan: ViewPlanRecord["plan"];
    },
  ): ViewEvent {
    this.eventSeq += 1;
    const event: ViewEvent = {
      event_id: `ve-${this.eventSeq}`,
      outpost_id: outpostId,
      at: input.at,
      kind: input.kind,
      by: input.by.slice(0, 64),
      label: input.label.slice(0, 120),
      preset: input.plan.preset,
      plan_hash: canonicalPlanHash(input.plan),
    };
    const list = this.eventLog.get(outpostId) ?? [];
    const next = [...list, event];
    if (next.length > this.maxEvents)
      next.splice(0, next.length - this.maxEvents);
    this.eventLog.set(outpostId, next);
    return event;
  }
}
