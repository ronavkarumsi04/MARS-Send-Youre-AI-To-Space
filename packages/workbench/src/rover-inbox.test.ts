import { describe, expect, test } from "bun:test";
import {
  MAX_INBOX_ITEMS,
  MAX_INBOX_SUMMARY_CHARS,
  MAX_INBOX_TITLE_CHARS,
  RoverInboxStore,
} from "./rover-inbox";

const T0 = Date.parse("2027-01-01T12:00:00.000Z");

function addApproval(store: RoverInboxStore, nowMs = T0) {
  return store.add({
    rover_id: "ember",
    kind: "approval",
    title: "Approve write",
    summary: "Write src/csv.ts",
    outpost_id: "c1",
    action_ref: "approval-1",
    now_ms: nowMs,
  });
}

describe("Rover inbox", () => {
  test("adds items, lists newest first and filters by Rover", () => {
    const store = new RoverInboxStore();
    const first = addApproval(store, T0);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value).toMatchObject({
        id: "inbox-1",
        rover_id: "ember",
        status: "new",
        action_ref: "approval-1",
      });
    }
    expect(
      store.add({
        rover_id: "scout",
        kind: "question",
        title: "Which source?",
        summary: "Two sources disagree.",
        now_ms: T0 + 1000,
      }).ok,
    ).toBe(true);
    expect(
      store.add({
        rover_id: "ember",
        kind: "draft",
        title: "Draft ready",
        summary: "The release note draft is ready.",
        now_ms: T0 + 2000,
      }).ok,
    ).toBe(true);
    expect(store.list().map((i) => i.title)).toEqual([
      "Draft ready",
      "Which source?",
      "Approve write",
    ]);
    expect(store.list({ rover_id: "scout" }).map((i) => i.title)).toEqual([
      "Which source?",
    ]);
    expect(store.list({ rover_id: "Bad Id" })).toEqual([]);
  });

  test("marks seen and closes items; closed items need include_closed", () => {
    const store = new RoverInboxStore();
    addApproval(store);
    const seen = store.markSeen("inbox-1", T0 + 500);
    expect(seen.ok).toBe(true);
    if (seen.ok) expect(seen.value.status).toBe("seen");
    expect(store.markSeen("inbox-1", T0 + 600).ok).toBe(true);
    const done = store.complete("inbox-1", T0 + 1000);
    expect(done.ok).toBe(true);
    if (done.ok) {
      expect(done.value.status).toBe("done");
      expect(done.value.action_ref).toBe("approval-1");
      expect(done.value.updated_at).toBe("2027-01-01T12:00:01.000Z");
    }
    expect(store.list()).toHaveLength(0);
    expect(store.list({ include_closed: true })).toHaveLength(1);
    expect(store.complete("inbox-1", T0 + 2000)).toEqual({
      ok: false,
      error: "This inbox item is closed.",
    });
    expect(store.dismiss("inbox-1")).toEqual({
      ok: false,
      error: "This inbox item is closed.",
    });
    expect(store.markSeen("missing")).toEqual({
      ok: false,
      error: "Unknown inbox item.",
    });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "Finished",
        summary: "All checks passed.",
        now_ms: T0 + 3000,
      }).ok,
    ).toBe(true);
    expect(store.dismiss("inbox-2", T0 + 4000).ok).toBe(true);
    expect(store.get("inbox-2")?.status).toBe("dismissed");
  });

  test("validates input, bounds text and caps the inbox", () => {
    const store = new RoverInboxStore();
    expect(
      store.add({ rover_id: "Bad", kind: "result", title: "T", summary: "S" }),
    ).toEqual({ ok: false, error: "Rover id is invalid." });
    expect(
      store.add({
        rover_id: "ember",
        kind: "alert" as never,
        title: "T",
        summary: "S",
      }),
    ).toEqual({ ok: false, error: "Inbox item kind is invalid." });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: " ",
        summary: "S",
      }),
    ).toEqual({
      ok: false,
      error: `Inbox title must be 1 to ${MAX_INBOX_TITLE_CHARS} characters.`,
    });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "T",
        summary: "x".repeat(MAX_INBOX_SUMMARY_CHARS + 1),
      }),
    ).toEqual({
      ok: false,
      error: `Inbox summary must be 1 to ${MAX_INBOX_SUMMARY_CHARS} characters.`,
    });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "T",
        summary: "S",
        outpost_id: "",
      }),
    ).toEqual({ ok: false, error: "Outpost id is invalid." });
    expect(
      store.add({
        rover_id: "ember",
        kind: "approval",
        title: "T",
        summary: "S",
      }),
    ).toEqual({
      ok: false,
      error: "An approval inbox item needs an action reference.",
    });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "T",
        summary: "S",
        outpost_id: "bad id",
      }),
    ).toEqual({ ok: false, error: "Outpost id is invalid." });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "T",
        summary: "S",
        now_ms: 1e20,
      }),
    ).toEqual({ ok: false, error: "Time is invalid." });
    expect(store.add(null as never)).toEqual({
      ok: false,
      error: "Inbox input is invalid.",
    });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "T",
        summary: "S",
        action_ref: "",
      }),
    ).toEqual({ ok: false, error: "Inbox action reference is invalid." });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "T",
        summary: "S",
        now_ms: Number.NaN,
      }),
    ).toEqual({ ok: false, error: "Time is invalid." });
    expect(
      store.add({
        rover_id: "ember",
        kind: "result",
        title: "  Done\u0007 now ",
        summary: "  All\u0000 good  ",
        now_ms: T0,
      }),
    ).toMatchObject({
      ok: true,
      value: { title: "Done now", summary: "All good" },
    });
    const fresh = new RoverInboxStore();
    for (let i = 0; i < MAX_INBOX_ITEMS; i++) {
      expect(
        fresh.add({
          rover_id: "ember",
          kind: "result",
          title: `Item ${i}`,
          summary: "Done.",
          now_ms: T0 + i,
        }).ok,
      ).toBe(true);
    }
    expect(
      fresh.add({
        rover_id: "ember",
        kind: "result",
        title: "One more",
        summary: "Done.",
        now_ms: T0,
      }),
    ).toEqual({ ok: false, error: "Rover inbox is full." });
  });

  test("snapshot and load round trip; invalid loads keep current state", () => {
    const store = new RoverInboxStore();
    addApproval(store, T0);
    store.add({
      rover_id: "scout",
      kind: "question",
      title: "Q",
      summary: "S",
      now_ms: T0 + 1,
    });
    const snapshot = store.snapshot();
    const copy = new RoverInboxStore(snapshot);
    expect(copy.list({ include_closed: true })).toEqual(
      store.list({ include_closed: true }),
    );
    expect(
      copy.add({
        rover_id: "ember",
        kind: "result",
        title: "Next",
        summary: "S",
        now_ms: T0 + 2,
      }),
    ).toMatchObject({ ok: true, value: { id: "inbox-3" } });

    expect(store.load({ schema_version: 2, items: [] })).toEqual({
      ok: false,
      error: "Rover inbox snapshot is invalid.",
    });
    expect(store.list({ include_closed: true })).toHaveLength(2);
    const duplicate = {
      schema_version: 1,
      items: [snapshot.items[0], snapshot.items[0]],
    };
    expect(store.load(duplicate)).toEqual({
      ok: false,
      error: "Rover inbox snapshot contains duplicate ids.",
    });
    expect(store.list({ include_closed: true })).toHaveLength(2);
    const extra = {
      schema_version: 1,
      items: [{ ...snapshot.items[0], extra: true }],
    };
    expect(store.load(extra).ok).toBe(false);
    expect(store.list({ include_closed: true })).toHaveLength(2);
    const nonCanonical = {
      schema_version: 1,
      items: [{ ...snapshot.items[0], title: "  Bad\u0007  " }],
    };
    expect(store.load(nonCanonical)).toEqual({
      ok: false,
      error: "Rover inbox snapshot contains an invalid item.",
    });
    const missingAction = {
      schema_version: 1,
      items: [{ ...snapshot.items[0], action_ref: undefined }],
    };
    expect(store.load(missingAction)).toEqual({
      ok: false,
      error: "Rover inbox snapshot contains an invalid item.",
    });
    expect(store.list({ include_closed: true })).toHaveLength(2);
    expect(store.load({ schema_version: 1, items: [] })).toEqual({
      ok: true,
      value: { count: 0 },
    });
  });
});
