import { describe, expect, test } from "bun:test";
import { DEFAULT_ROVERS } from "./rovers";
import {
  MAX_VIEW_PREFERENCES,
  ViewPreferenceStore,
  viewForNewOutpost,
} from "./view-preferences";

const T0 = Date.parse("2027-01-01T12:00:00.000Z");

describe("per-Rover view preferences", () => {
  test("stores, lists, edits and clears user-approved preferences", () => {
    const store = new ViewPreferenceStore();
    const set = store.set("ember", "workbench", T0);
    expect(set.ok).toBe(true);
    if (!set.ok) return;
    expect(set.value).toEqual({
      rover_id: "ember",
      preset: "workbench",
      source: "user",
      approved_at: "2027-01-01T12:00:00.000Z",
      updated_at: "2027-01-01T12:00:00.000Z",
    });
    expect(store.set("scout", "review", T0 + 1).ok).toBe(true);
    expect(store.list().map((p) => p.rover_id)).toEqual(["ember", "scout"]);
    expect(store.get("ember")?.preset).toBe("workbench");

    const edited = store.set("ember", "focus", T0 + 2000);
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.value.preset).toBe("focus");
      expect(edited.value.approved_at).toBe("2027-01-01T12:00:00.000Z");
      expect(edited.value.updated_at).toBe("2027-01-01T12:00:02.000Z");
    }
    expect(store.clear("scout")).toBe(true);
    expect(store.clear("scout")).toBe(false);
    expect(store.get("scout")).toBeUndefined();
    expect(store.clearAll()).toBe(1);
    expect(store.list()).toHaveLength(0);
  });

  test("rejects invalid ids, presets, times and too many preferences", () => {
    const store = new ViewPreferenceStore();
    expect(store.set("Bad Id", "chat")).toEqual({
      ok: false,
      error: "Rover id is invalid.",
    });
    expect(store.set("ember", "grid")).toEqual({
      ok: false,
      error: "View preset is invalid.",
    });
    expect(store.set("ember", "chat", -1)).toEqual({
      ok: false,
      error: "Time is invalid.",
    });
    expect(store.set("ember", "chat", 1e20)).toEqual({
      ok: false,
      error: "Time is invalid.",
    });
    const ids = Array.from({ length: MAX_VIEW_PREFERENCES }, (_, i) => `r${i}`);
    for (const id of ids) {
      expect(store.set(id, "chat", T0).ok).toBe(true);
    }
    expect(store.set("one-more", "chat", T0)).toEqual({
      ok: false,
      error: "Too many view preferences.",
    });
    // Editing an existing Rover is still allowed at the cap.
    expect(store.set("r0", "focus", T0).ok).toBe(true);
  });

  test("snapshot and load round trip; invalid loads keep current state", () => {
    const store = new ViewPreferenceStore();
    store.set("ember", "review", T0);
    const snapshot = store.snapshot();
    const copy = new ViewPreferenceStore(snapshot);
    expect(copy.list()).toEqual(store.list());

    expect(store.load({ schema_version: 2, preferences: [] })).toEqual({
      ok: false,
      error: "View preferences snapshot is invalid.",
    });
    expect(store.get("ember")?.preset).toBe("review");

    const duplicate = {
      schema_version: 1,
      preferences: [
        snapshot.preferences[0],
        { ...snapshot.preferences[0], preset: "focus" },
      ],
    };
    expect(store.load(duplicate)).toEqual({
      ok: false,
      error: "View preferences snapshot contains duplicate Rovers.",
    });
    expect(store.get("ember")?.preset).toBe("review");

    const extra = {
      schema_version: 1,
      preferences: [{ ...snapshot.preferences[0], extra: true }],
    };
    expect(store.load(extra).ok).toBe(false);
    expect(store.get("ember")?.preset).toBe("review");
  });
});

describe("layout suggestions from memory", () => {
  test("chooses a deterministic preset and reason from memory text", () => {
    const store = new ViewPreferenceStore();
    expect(
      store.suggest("ember", ["Run two parallel Drones on Bases"]).preset,
    ).toBe("board");
    expect(
      store.suggest("ember", ["Review the diff before merge"]).preset,
    ).toBe("review");
    expect(
      store.suggest("ember", ["Run tests after the code change"]).preset,
    ).toBe("workbench");
    expect(
      store.suggest("ember", ["Draft the release notes quietly"]).preset,
    ).toBe("focus");
    expect(store.suggest("ember", ["Research the question first"]).preset).toBe(
      "chat",
    );
    const empty = store.suggest("ember", []);
    expect(empty.preset).toBe("chat");
    expect(empty.from_memory).toBe(false);
    expect(empty.reason).toContain("No saved memory");
    const unknown = store.suggest("ember", ["Favorite color is blue"]);
    expect(unknown.from_memory).toBe(false);
    expect(store.suggest("ember", ["Review the diff"])).toEqual(
      store.suggest("ember", ["Review the diff"]),
    );
    expect(() => store.suggest("Bad Id", [])).toThrow("Rover id is invalid.");
  });

  test("a suggestion never writes; approval stores a user preference", () => {
    const store = new ViewPreferenceStore();
    const suggestion = store.suggest("ember", ["Review the diff"]);
    expect(suggestion.from_memory).toBe(true);
    expect(store.list()).toHaveLength(0);

    const approved = store.approveSuggestion(suggestion, T0);
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.value).toMatchObject({
        rover_id: "ember",
        preset: "review",
        source: "user",
      });
    }
    expect(store.get("ember")?.preset).toBe("review");

    const noMemory = store.suggest("scout", []);
    expect(store.approveSuggestion(noMemory, T0)).toEqual({
      ok: false,
      error: "A suggestion without memory backing needs no approval.",
    });
    expect(store.approveSuggestion(null as never, T0)).toEqual({
      ok: false,
      error: "View suggestion is invalid.",
    });
    expect(
      store.approveSuggestion({ ...suggestion, preset: "grid" as never }),
    ).toEqual({ ok: false, error: "View preset is invalid." });
  });

  test("applies a preference to a new Outpost without mutating the Rover", () => {
    const rover = DEFAULT_ROVERS[0];
    expect(rover).toBeDefined();
    if (!rover) return;
    const before = structuredClone(rover);
    const preference = {
      rover_id: "ember",
      preset: "board" as const,
      source: "user" as const,
      approved_at: "2027-01-01T12:00:00.000Z",
      updated_at: "2027-01-01T12:00:00.000Z",
    };
    expect(viewForNewOutpost(rover, preference)).toEqual({
      preset: "board",
      adapt: true,
    });
    expect(viewForNewOutpost(rover, undefined)).toEqual(rover.view);
    expect(rover).toEqual(before);
  });
});
