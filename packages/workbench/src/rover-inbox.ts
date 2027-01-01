import { z } from "zod";
import { plainLine } from "./plain-text";
import { RoverIdSchema } from "./rovers";
import { validNowMs } from "./time";

/**
 * R3: Rover inbox (ROADMAP §7).
 *
 * Results that need the user: approvals, questions, finished drafts and
 * other results. Items are notifications only. Completing an item here never
 * grants an approval and never runs anything; approvals still go through the
 * existing host approval path.
 */

export const ROVER_INBOX_SCHEMA = "mars.rover-inbox/v1";
export const MAX_INBOX_ITEMS = 200;
export const MAX_INBOX_TITLE_CHARS = 120;
export const MAX_INBOX_SUMMARY_CHARS = 500;

const IdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,80}$/);
const RefSchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/);
const TimestampSchema = z.string().datetime({ offset: true });

export const RoverInboxItemSchema = z
  .object({
    id: IdSchema,
    rover_id: RoverIdSchema,
    outpost_id: RefSchema.optional(),
    action_ref: RefSchema.optional(),
    kind: z.enum(["approval", "question", "draft", "result"]),
    title: z.string().min(1).max(MAX_INBOX_TITLE_CHARS),
    summary: z.string().min(1).max(MAX_INBOX_SUMMARY_CHARS),
    status: z.enum(["new", "seen", "done", "dismissed"]),
    created_at: TimestampSchema,
    updated_at: TimestampSchema,
  })
  .strict();
export type RoverInboxItem = z.infer<typeof RoverInboxItemSchema>;

export const RoverInboxSnapshotSchema = z
  .object({
    schema_version: z.literal(1),
    items: z.array(RoverInboxItemSchema).max(MAX_INBOX_ITEMS),
  })
  .strict();
export type RoverInboxSnapshot = z.infer<typeof RoverInboxSnapshotSchema>;

export type RoverInboxKind = RoverInboxItem["kind"];
export type RoverInboxStatus = RoverInboxItem["status"];
export type RoverInboxResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function clone<T>(value: T): T {
  return structuredClone(value);
}

function cleanText(value: string, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = plainLine(value);
  if (text.length === 0) return null;
  const chars = Array.from(text);
  if (chars.length > max) return null;
  return text;
}

function validTime(nowMs: number | undefined): number | null {
  return validNowMs(nowMs);
}

function isClosed(status: RoverInboxStatus): boolean {
  return status === "done" || status === "dismissed";
}

export class RoverInboxStore {
  private items = new Map<string, RoverInboxItem>();
  private seq = 0;

  constructor(initial?: unknown) {
    if (initial !== undefined) {
      const loaded = this.load(initial);
      if (!loaded.ok) throw new Error(loaded.error);
    }
  }

  /**
   * Add one item. Only the fields named here are stored; an `approval` item
   * carries an `action_ref` and never grants or performs an action.
   */
  add(input: {
    rover_id: string;
    kind: RoverInboxKind;
    title: string;
    summary: string;
    outpost_id?: string;
    action_ref?: string;
    now_ms?: number;
  }): RoverInboxResult<RoverInboxItem> {
    if (!input || typeof input !== "object") {
      return { ok: false, error: "Inbox input is invalid." };
    }
    if (!RoverIdSchema.safeParse(input.rover_id).success) {
      return { ok: false, error: "Rover id is invalid." };
    }
    if (
      input.kind !== "approval" &&
      input.kind !== "question" &&
      input.kind !== "draft" &&
      input.kind !== "result"
    ) {
      return { ok: false, error: "Inbox item kind is invalid." };
    }
    const title = cleanText(input.title, MAX_INBOX_TITLE_CHARS);
    if (title === null) {
      return {
        ok: false,
        error: `Inbox title must be 1 to ${MAX_INBOX_TITLE_CHARS} characters.`,
      };
    }
    const summary = cleanText(input.summary, MAX_INBOX_SUMMARY_CHARS);
    if (summary === null) {
      return {
        ok: false,
        error: `Inbox summary must be 1 to ${MAX_INBOX_SUMMARY_CHARS} characters.`,
      };
    }
    if (
      input.outpost_id !== undefined &&
      !RefSchema.safeParse(input.outpost_id).success
    ) {
      return { ok: false, error: "Outpost id is invalid." };
    }
    if (
      input.action_ref !== undefined &&
      !RefSchema.safeParse(input.action_ref).success
    ) {
      return { ok: false, error: "Inbox action reference is invalid." };
    }
    if (input.kind === "approval" && input.action_ref === undefined) {
      return {
        ok: false,
        error: "An approval inbox item needs an action reference.",
      };
    }
    const time = validTime(input.now_ms);
    if (time === null) return { ok: false, error: "Time is invalid." };
    if (this.items.size >= MAX_INBOX_ITEMS) {
      return { ok: false, error: "Rover inbox is full." };
    }
    let id = "";
    do {
      this.seq += 1;
      id = `inbox-${this.seq}`;
    } while (this.items.has(id));
    const iso = new Date(time).toISOString();
    const item: RoverInboxItem = {
      id,
      rover_id: input.rover_id,
      kind: input.kind,
      title,
      summary,
      status: "new",
      created_at: iso,
      updated_at: iso,
      ...(input.outpost_id !== undefined
        ? { outpost_id: input.outpost_id }
        : {}),
      ...(input.action_ref !== undefined
        ? { action_ref: input.action_ref }
        : {}),
    };
    this.items.set(id, item);
    return { ok: true, value: clone(item) };
  }

  /** Active items first, newest first. Closed items only when requested. */
  list(
    filter: { rover_id?: string; include_closed?: boolean } = {},
  ): RoverInboxItem[] {
    if (
      filter.rover_id !== undefined &&
      !RoverIdSchema.safeParse(filter.rover_id).success
    ) {
      return [];
    }
    const includeClosed = filter.include_closed === true;
    const result = [...this.items.values()]
      .filter(
        (item) =>
          (filter.rover_id === undefined ||
            item.rover_id === filter.rover_id) &&
          (includeClosed || !isClosed(item.status)),
      )
      .sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
      );
    return clone(result);
  }

  get(id: string): RoverInboxItem | undefined {
    const item = this.items.get(id);
    return item ? clone(item) : undefined;
  }

  markSeen(id: string, nowMs?: number): RoverInboxResult<RoverInboxItem> {
    const item = this.items.get(id);
    if (!item) return { ok: false, error: "Unknown inbox item." };
    if (isClosed(item.status)) {
      return { ok: false, error: "This inbox item is closed." };
    }
    const time = validTime(nowMs);
    if (time === null) return { ok: false, error: "Time is invalid." };
    if (item.status === "seen") return { ok: true, value: clone(item) };
    const next: RoverInboxItem = {
      ...item,
      status: "seen",
      updated_at: new Date(time).toISOString(),
    };
    this.items.set(id, next);
    return { ok: true, value: clone(next) };
  }

  complete(id: string, nowMs?: number): RoverInboxResult<RoverInboxItem> {
    return this.close(id, "done", nowMs);
  }

  dismiss(id: string, nowMs?: number): RoverInboxResult<RoverInboxItem> {
    return this.close(id, "dismissed", nowMs);
  }

  private close(
    id: string,
    status: "done" | "dismissed",
    nowMs?: number,
  ): RoverInboxResult<RoverInboxItem> {
    const item = this.items.get(id);
    if (!item) return { ok: false, error: "Unknown inbox item." };
    if (isClosed(item.status)) {
      return { ok: false, error: "This inbox item is closed." };
    }
    const time = validTime(nowMs);
    if (time === null) return { ok: false, error: "Time is invalid." };
    const next: RoverInboxItem = {
      ...item,
      status,
      updated_at: new Date(time).toISOString(),
    };
    this.items.set(id, next);
    return { ok: true, value: clone(next) };
  }

  snapshot(): RoverInboxSnapshot {
    return {
      schema_version: 1,
      items: clone(
        [...this.items.values()].sort((a, b) => a.id.localeCompare(b.id)),
      ),
    };
  }

  load(raw: unknown): RoverInboxResult<{ count: number }> {
    const parsed = RoverInboxSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: "Rover inbox snapshot is invalid." };
    }
    const next = new Map<string, RoverInboxItem>();
    let maxSeq = 0;
    for (const item of parsed.data.items) {
      if (next.has(item.id)) {
        return {
          ok: false,
          error: "Rover inbox snapshot contains duplicate ids.",
        };
      }
      const title = cleanText(item.title, MAX_INBOX_TITLE_CHARS);
      const summary = cleanText(item.summary, MAX_INBOX_SUMMARY_CHARS);
      if (title === null || summary === null) {
        return {
          ok: false,
          error: "Rover inbox snapshot contains an invalid item.",
        };
      }
      if (title !== item.title || summary !== item.summary) {
        return {
          ok: false,
          error: "Rover inbox snapshot contains an invalid item.",
        };
      }
      if (item.kind === "approval" && item.action_ref === undefined) {
        return {
          ok: false,
          error: "Rover inbox snapshot contains an invalid item.",
        };
      }
      const cleaned: RoverInboxItem = { ...item, title, summary };
      const match = /^inbox-(\d+)$/.exec(item.id);
      if (match?.[1]) {
        const n = Number.parseInt(match[1], 10);
        if (Number.isSafeInteger(n) && n > maxSeq) maxSeq = n;
      }
      next.set(item.id, cleaned);
    }
    this.items = next;
    this.seq = maxSeq;
    return { ok: true, value: { count: next.size } };
  }
}
