import { describe, expect, test } from "bun:test";
import {
  MAX_FACT_CHARS,
  MAX_FACTS_PER_ROVER,
  RoverMemoryStore,
} from "./rover-memory";

const T0 = Date.parse("2027-01-01T12:00:00.000Z");

describe("Rover memory store", () => {
  test("remembers, lists, edits and forgets facts", () => {
    const store = new RoverMemoryStore();
    const added = store.remember({
      rover_id: "ember",
      text: "  Prefers small patches.\r\nRun tests first.  ",
      now_ms: T0,
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.value).toMatchObject({
      id: "mem-1",
      rover_id: "ember",
      scope: "private",
      source: "user",
      text: "Prefers small patches.\nRun tests first.",
      created_at: "2027-01-01T12:00:00.000Z",
      updated_at: "2027-01-01T12:00:00.000Z",
    });
    expect(store.list("ember")).toHaveLength(1);
    expect(store.list("scout")).toHaveLength(0);

    const edited = store.edit("mem-1", "Uses bun test.", T0 + 1000);
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.value.text).toBe("Uses bun test.");
      expect(edited.value.created_at).toBe("2027-01-01T12:00:00.000Z");
      expect(edited.value.updated_at).toBe("2027-01-01T12:00:01.000Z");
    }
    expect(store.get("mem-1")?.text).toBe("Uses bun test.");
    expect(store.forget("mem-1")).toBe(true);
    expect(store.forget("mem-1")).toBe(false);
    expect(store.listAll()).toHaveLength(0);
    expect(store.edit("missing", "x")).toEqual({
      ok: false,
      error: "Unknown memory fact.",
    });
  });

  test("team facts are visible to every Rover; private facts stay private", () => {
    const store = new RoverMemoryStore();
    expect(
      store.remember({
        rover_id: "ember",
        scope: "team",
        source: "outpost",
        text: "Release day is Friday.",
        now_ms: T0,
      }).ok,
    ).toBe(true);
    expect(
      store.remember({
        rover_id: "scout",
        text: "Scout's private note.",
        now_ms: T0 + 1,
      }).ok,
    ).toBe(true);
    expect(store.list("ember").map((f) => f.text)).toEqual([
      "Release day is Friday.",
    ]);
    expect(store.list("fixer").map((f) => f.text)).toEqual([
      "Release day is Friday.",
    ]);
    expect(store.list("scout").map((f) => f.text)).toEqual([
      "Release day is Friday.",
      "Scout's private note.",
    ]);
    expect(store.list("Bad Id")).toEqual([]);
    expect(store.clearRover("ember")).toBe(1);
    expect(store.list("fixer")).toHaveLength(0);
    expect(store.list("scout").map((f) => f.text)).toEqual([
      "Scout's private note.",
    ]);
  });

  test("rejects invalid input and bounds text", () => {
    const store = new RoverMemoryStore();
    expect(store.remember({ rover_id: "Bad", text: "x" })).toEqual({
      ok: false,
      error: "Rover id is invalid.",
    });
    expect(
      store.remember({
        rover_id: "ember",
        text: "x",
        scope: "world" as unknown as "private",
      }),
    ).toEqual({ ok: false, error: "Memory scope is invalid." });
    expect(
      store.remember({
        rover_id: "ember",
        text: "x",
        source: "web" as unknown as "user",
      }),
    ).toEqual({ ok: false, error: "Memory source is invalid." });
    expect(store.remember({ rover_id: "ember", text: "   " })).toEqual({
      ok: false,
      error: `Memory text must be 1 to ${MAX_FACT_CHARS} characters.`,
    });
    expect(
      store.remember({
        rover_id: "ember",
        text: "x".repeat(MAX_FACT_CHARS + 1),
      }),
    ).toEqual({
      ok: false,
      error: `Memory text must be 1 to ${MAX_FACT_CHARS} characters.`,
    });
    expect(
      store.remember({ rover_id: "ember", text: "ok", now_ms: -1 }),
    ).toEqual({ ok: false, error: "Time is invalid." });
    expect(
      store.remember({ rover_id: "ember", text: "ok", now_ms: 1e20 }),
    ).toEqual({ ok: false, error: "Time is invalid." });
    expect(
      store.remember({ rover_id: "ember", text: "ok", now_ms: T0 }).ok,
    ).toBe(true);
    expect(store.edit("mem-1", "  ")).toEqual({
      ok: false,
      error: `Memory text must be 1 to ${MAX_FACT_CHARS} characters.`,
    });
    expect(store.edit("mem-1", "ok", Number.NaN)).toEqual({
      ok: false,
      error: "Time is invalid.",
    });
  });

  test("bounds the number of facts per Rover", () => {
    const store = new RoverMemoryStore();
    for (let i = 0; i < MAX_FACTS_PER_ROVER; i++) {
      expect(
        store.remember({
          rover_id: "ember",
          text: `fact ${i}`,
          now_ms: T0 + i,
        }).ok,
      ).toBe(true);
    }
    expect(
      store.remember({ rover_id: "ember", text: "one more", now_ms: T0 }),
    ).toEqual({ ok: false, error: "This Rover has too many memory facts." });
    expect(
      store.remember({ rover_id: "scout", text: "other rover", now_ms: T0 }).ok,
    ).toBe(true);
  });

  test("snapshot and load round trip; bad snapshots leave the store unchanged", () => {
    const store = new RoverMemoryStore();
    store.remember({ rover_id: "ember", text: "one", now_ms: T0 });
    store.remember({ rover_id: "scout", text: "two", now_ms: T0 + 1 });
    const snapshot = store.snapshot();
    expect(snapshot.schema_version).toBe(1);
    expect(snapshot.facts).toHaveLength(2);

    const copy = new RoverMemoryStore(snapshot);
    expect(copy.listAll()).toEqual(store.listAll());
    expect(
      copy.remember({ rover_id: "ember", text: "three", now_ms: T0 + 2 }).ok,
    ).toBe(true);
    expect(copy.get("mem-3")?.text).toBe("three");

    expect(store.load({ schema_version: 2, facts: [] })).toEqual({
      ok: false,
      error: "Memory snapshot is invalid.",
    });
    expect(store.listAll()).toHaveLength(2);

    const duplicate = {
      schema_version: 1,
      facts: [snapshot.facts[0], { ...snapshot.facts[0], text: "other" }],
    };
    expect(store.load(duplicate)).toEqual({
      ok: false,
      error: "Memory snapshot contains duplicate ids.",
    });
    expect(store.listAll()).toHaveLength(2);

    const extraField = {
      schema_version: 1,
      facts: [{ ...snapshot.facts[0], secret: "x" }],
    };
    expect(store.load(extraField).ok).toBe(false);
    expect(store.listAll()).toHaveLength(2);
  });
});
