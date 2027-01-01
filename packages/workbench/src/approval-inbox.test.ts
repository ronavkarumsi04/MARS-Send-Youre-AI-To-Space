import { describe, expect, test } from "bun:test";
import {
  buildApprovalInbox,
  MAX_APPROVAL_INBOX_ITEMS,
  type PendingApprovalInput,
} from "./approval-inbox";

const T0 = Date.parse("2027-01-01T12:00:00.000Z");
const ISO = (ms: number) => new Date(ms).toISOString();

function item(
  overrides: Partial<PendingApprovalInput> & { id: string },
): PendingApprovalInput {
  return {
    outpost_id: "c1",
    outpost_title: "Fix CSV bug",
    kind: "write",
    summary: "Write src/csv.ts",
    requested_at: ISO(T0),
    ...overrides,
  };
}

describe("approval inbox", () => {
  test("lists pending decisions across Outposts and Drones, oldest first, expired last", () => {
    const input = [
      item({
        id: "a2",
        outpost_id: "c1",
        drone_id: "c1.child.tests",
        drone_name: "Tests helper",
        kind: "execute",
        summary: "Run bun test",
        requested_at: ISO(T0 + 2000),
      }),
      item({
        id: "a3",
        outpost_id: "c2",
        outpost_title: "Docs",
        kind: "read",
        summary: "Read README.md",
        requested_at: ISO(T0),
        expires_at: ISO(T0 + 500),
      }),
      item({
        id: "a1",
        outpost_id: "c1",
        requested_at: ISO(T0 + 1000),
      }),
    ];
    const before = structuredClone(input);
    const result = buildApprovalInbox({ items: input, now_ms: T0 + 6000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items.map((i) => i.id)).toEqual(["a1", "a2", "a3"]);
    expect(result.value.items.map((i) => i.status)).toEqual([
      "pending",
      "pending",
      "expired",
    ]);
    expect(result.value.items[1]).toMatchObject({
      drone_id: "c1.child.tests",
      drone_name: "Tests helper",
      outpost_title: "Fix CSV bug",
    });
    expect(result.value.counts).toEqual({
      total: 3,
      pending: 2,
      expired: 1,
      by_kind: { read: 1, write: 1, execute: 1, other: 0 },
    });
    expect(result.value.truncated).toBe(false);
    expect(input).toEqual(before);
  });

  test("expiry boundary counts as expired and missing title falls back", () => {
    const result = buildApprovalInbox({
      items: [
        item({
          id: "a1",
          outpost_title: "   ",
          expires_at: ISO(T0 + 500),
        }),
        item({ id: "a2", expires_at: ISO(T0 + 501), requested_at: ISO(T0) }),
      ],
      now_ms: T0 + 500,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byId = new Map(result.value.items.map((i) => [i.id, i]));
    expect(byId.get("a1")?.outpost_title).toBe("Outpost");
    expect(byId.get("a1")?.status).toBe("expired");
    expect(byId.get("a2")?.status).toBe("pending");
  });

  test("sanitizes titles and summaries and bounds the display list", () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      item({ id: `a${i}`, requested_at: ISO(T0 + i) }),
    );
    const long = "x".repeat(400);
    const first = buildApprovalInbox({
      items: [
        item({
          id: "a0",
          outpost_title: "  Bad\u0007 <title> ",
          summary: `  Run\u0000 ${long}  `,
        }),
      ],
      now_ms: T0,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.items[0]?.outpost_title).toBe("Bad <title>");
      expect(first.value.items[0]?.summary.length).toBeLessThanOrEqual(201);
      expect(first.value.items[0]?.summary.endsWith("…")).toBe(true);
    }
    const limited = buildApprovalInbox({ items: many, now_ms: T0, limit: 2 });
    expect(limited.ok).toBe(true);
    if (limited.ok) {
      expect(limited.value.items).toHaveLength(2);
      expect(limited.value.total).toBe(5);
      expect(limited.value.truncated).toBe(true);
      expect(limited.value.counts.total).toBe(5);
    }
    expect(buildApprovalInbox({ items: [], now_ms: T0, limit: 0 })).toEqual({
      ok: false,
      error: "Approval inbox limit is invalid.",
    });
  });

  test("rejects malformed, duplicate and inconsistent items", () => {
    expect(buildApprovalInbox({ items: [], now_ms: -1 })).toEqual({
      ok: false,
      error: "Time is invalid.",
    });
    expect(
      buildApprovalInbox({
        items: [item({ id: "a1" }), item({ id: "a1" })],
        now_ms: T0,
      }),
    ).toEqual({ ok: false, error: "Approval inbox contains a duplicate id." });
    expect(
      buildApprovalInbox({ items: [item({ id: "bad id" })], now_ms: T0 }).ok,
    ).toBe(false);
    expect(
      buildApprovalInbox({
        items: [item({ id: "a1", kind: "root" as never })],
        now_ms: T0,
      }),
    ).toEqual({
      ok: false,
      error: "An approval inbox item has an invalid kind.",
    });
    expect(
      buildApprovalInbox({
        items: [item({ id: "a1", summary: " " })],
        now_ms: T0,
      }),
    ).toEqual({ ok: false, error: "An approval inbox item has no summary." });
    expect(
      buildApprovalInbox({
        items: [item({ id: "a1", requested_at: "nope" })],
        now_ms: T0,
      }),
    ).toEqual({
      ok: false,
      error: "An approval inbox item has an invalid requested_at.",
    });
    expect(
      buildApprovalInbox({
        items: [
          item({
            id: "a1",
            requested_at: ISO(T0),
            expires_at: ISO(T0 - 1),
          }),
        ],
        now_ms: T0,
      }),
    ).toEqual({
      ok: false,
      error: "An approval inbox item expires before it was requested.",
    });
    expect(
      buildApprovalInbox({
        items: [item({ id: "a1", drone_id: "" })],
        now_ms: T0,
      }),
    ).toEqual({
      ok: false,
      error: "An approval inbox item has an invalid drone_id.",
    });
    expect(buildApprovalInbox(null as never)).toEqual({
      ok: false,
      error: "Approval inbox input is invalid.",
    });
    const tooMany = Array.from(
      { length: MAX_APPROVAL_INBOX_ITEMS + 1 },
      (_, i) => item({ id: `a${i}` }),
    );
    const capped = buildApprovalInbox({ items: tooMany, now_ms: T0 });
    expect(capped.ok).toBe(true);
    if (capped.ok) {
      expect(capped.value.items).toHaveLength(MAX_APPROVAL_INBOX_ITEMS);
      expect(capped.value.total).toBe(MAX_APPROVAL_INBOX_ITEMS + 1);
      expect(capped.value.truncated).toBe(true);
      expect(capped.value.counts.total).toBe(MAX_APPROVAL_INBOX_ITEMS + 1);
    }
    expect(buildApprovalInbox({ items: [], now_ms: 1e20 })).toEqual({
      ok: false,
      error: "Time is invalid.",
    });
    expect(
      buildApprovalInbox({
        items: [item({ id: "a1", drone_name: 42 as never })],
        now_ms: T0,
      }),
    ).toEqual({
      ok: false,
      error: "An approval inbox item has an invalid drone_name.",
    });
  });
});
