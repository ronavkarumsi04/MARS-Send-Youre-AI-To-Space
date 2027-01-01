import { plainLine } from "./plain-text";
import { validTimeMs } from "./time";

/**
 * Approval inbox (ROADMAP §8.C #21).
 *
 * One read-only list of every pending decision across Outposts and Drones.
 * It never approves, denies, or changes a decision. Decisions still go
 * through the existing host approval path.
 */

export const APPROVAL_INBOX_SCHEMA = "mars.approval-inbox/v1";
export const MAX_APPROVAL_INBOX_ITEMS = 200;
export const MAX_APPROVAL_INBOX_INPUT_ITEMS = 5000;
export const MAX_APPROVAL_SUMMARY_CHARS = 200;
export const MAX_APPROVAL_TITLE_CHARS = 80;

export type ApprovalKind = "read" | "write" | "execute" | "other";

export interface PendingApprovalInput {
  id: string;
  outpost_id: string;
  outpost_title?: string;
  drone_id?: string;
  drone_name?: string;
  kind: ApprovalKind;
  summary: string;
  requested_at: string;
  expires_at?: string;
}

export interface ApprovalInboxItem {
  id: string;
  outpost_id: string;
  outpost_title: string;
  drone_id?: string;
  drone_name?: string;
  kind: ApprovalKind;
  summary: string;
  requested_at: string;
  expires_at?: string;
  status: "pending" | "expired";
}

export interface ApprovalInboxCounts {
  total: number;
  pending: number;
  expired: number;
  by_kind: Record<ApprovalKind, number>;
}

export interface ApprovalInbox {
  schema_version: 1;
  generated_at: string;
  items: ApprovalInboxItem[];
  /** Number of valid items before the display limit. */
  total: number;
  truncated: boolean;
  counts: ApprovalInboxCounts;
}

export type ApprovalInboxResult =
  | { ok: true; value: ApprovalInbox }
  | { ok: false; error: string };

const TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function cleanText(value: string, max: number): string {
  const text = plainLine(value);
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars
    .slice(0, Math.max(1, max - 1))
    .join("")
    .trimEnd()}…`;
}

const ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

function validId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

/**
 * Build the approval inbox from pending decision records. Malformed records
 * fail closed. The result is deterministic and never mutates the input.
 */
export function buildApprovalInbox(input: {
  items: readonly PendingApprovalInput[];
  now_ms?: number;
  limit?: number;
}): ApprovalInboxResult {
  if (!input || !Array.isArray(input.items)) {
    return { ok: false, error: "Approval inbox input is invalid." };
  }
  const nowMs = validTimeMs(input.now_ms ?? Date.now());
  if (nowMs === null) {
    return { ok: false, error: "Time is invalid." };
  }
  const rawLimit = input.limit ?? MAX_APPROVAL_INBOX_ITEMS;
  if (
    !Number.isInteger(rawLimit) ||
    rawLimit < 1 ||
    rawLimit > MAX_APPROVAL_INBOX_ITEMS
  ) {
    return { ok: false, error: "Approval inbox limit is invalid." };
  }
  if (input.items.length > MAX_APPROVAL_INBOX_INPUT_ITEMS) {
    return { ok: false, error: "Approval inbox has too many items." };
  }

  const seen = new Set<string>();
  const items: ApprovalInboxItem[] = [];
  const byKind: Record<ApprovalKind, number> = {
    read: 0,
    write: 0,
    execute: 0,
    other: 0,
  };
  let pending = 0;
  let expired = 0;

  for (const raw of input.items) {
    if (!raw || typeof raw !== "object") {
      return { ok: false, error: "An approval inbox item is invalid." };
    }
    if (!validId(raw.id) || !validId(raw.outpost_id)) {
      return { ok: false, error: "An approval inbox item has an invalid id." };
    }
    if (seen.has(raw.id)) {
      return { ok: false, error: "Approval inbox contains a duplicate id." };
    }
    seen.add(raw.id);
    if (
      raw.kind !== "read" &&
      raw.kind !== "write" &&
      raw.kind !== "execute" &&
      raw.kind !== "other"
    ) {
      return {
        ok: false,
        error: "An approval inbox item has an invalid kind.",
      };
    }
    if (typeof raw.summary !== "string" || raw.summary.trim().length === 0) {
      return {
        ok: false,
        error: "An approval inbox item has no summary.",
      };
    }
    if (raw.summary.length > 4000) {
      return {
        ok: false,
        error: "An approval inbox item summary is too long.",
      };
    }
    if (!isTimestamp(raw.requested_at)) {
      return {
        ok: false,
        error: "An approval inbox item has an invalid requested_at.",
      };
    }
    if (raw.expires_at !== undefined) {
      if (!isTimestamp(raw.expires_at)) {
        return {
          ok: false,
          error: "An approval inbox item has an invalid expires_at.",
        };
      }
      if (Date.parse(raw.expires_at) < Date.parse(raw.requested_at)) {
        return {
          ok: false,
          error: "An approval inbox item expires before it was requested.",
        };
      }
    }
    if (raw.drone_id !== undefined && !validId(raw.drone_id)) {
      return {
        ok: false,
        error: "An approval inbox item has an invalid drone_id.",
      };
    }
    if (raw.drone_name !== undefined && typeof raw.drone_name !== "string") {
      return {
        ok: false,
        error: "An approval inbox item has an invalid drone_name.",
      };
    }
    const status: ApprovalInboxItem["status"] =
      raw.expires_at !== undefined && Date.parse(raw.expires_at) <= nowMs
        ? "expired"
        : "pending";
    const titleSource =
      typeof raw.outpost_title === "string" && raw.outpost_title.trim()
        ? raw.outpost_title
        : "Outpost";
    const kind: ApprovalKind = raw.kind;
    const item: ApprovalInboxItem = {
      id: raw.id,
      outpost_id: raw.outpost_id,
      outpost_title: cleanText(titleSource, MAX_APPROVAL_TITLE_CHARS),
      kind,
      summary: cleanText(raw.summary, MAX_APPROVAL_SUMMARY_CHARS),
      requested_at: raw.requested_at,
      status,
      ...(raw.expires_at !== undefined ? { expires_at: raw.expires_at } : {}),
      ...(raw.drone_id !== undefined ? { drone_id: raw.drone_id } : {}),
      ...(raw.drone_name !== undefined
        ? { drone_name: cleanText(raw.drone_name, MAX_APPROVAL_TITLE_CHARS) }
        : {}),
    };
    items.push(item);
    byKind[kind] += 1;
    if (status === "pending") pending += 1;
    else expired += 1;
  }

  items.sort((a, b) => {
    if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
    return (
      Date.parse(a.requested_at) - Date.parse(b.requested_at) ||
      a.id.localeCompare(b.id)
    );
  });
  const total = items.length;
  const shown = items.slice(0, rawLimit);
  return {
    ok: true,
    value: {
      schema_version: 1,
      generated_at: new Date(nowMs).toISOString(),
      items: shown,
      total,
      truncated: total > shown.length,
      counts: { total, pending, expired, by_kind: byKind },
    },
  };
}
