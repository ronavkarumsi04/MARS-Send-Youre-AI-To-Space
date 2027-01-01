import { describe, expect, test } from "bun:test";
import {
  canonicalPlanHash,
  type ViewPlan,
  type ViewPlanRecord,
} from "@mars/contracts";
import { VIEW_STORE_ERRORS, ViewStore } from "./view-store";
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
  VIEW_TOOL_ERRORS,
  VIEW_TOOL_NAMES,
  type ViewToolContext,
  type ViewToolOutcome,
} from "./view-tools";

const NOW = 1_700_000_000_000;
const artifacts = new Set(["a1", "a2"]);
const artifactExists = (id: string) => artifacts.has(id);

function ctx(over: Partial<ViewToolContext> = {}): ViewToolContext {
  return {
    by: "rover",
    byName: "Ember",
    now: NOW,
    artifactExists,
    replyId: "reply-1",
    ...over,
  };
}

function card(
  id: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: `Card ${id}`,
    origin: "rover",
    data: { kind: "steps" },
    ...over,
  };
}

function noteCard(id: string, text = "A note"): Record<string, unknown> {
  return {
    id,
    title: "Note",
    origin: "rover",
    data: { kind: "note", text },
  };
}

function mustOk(outcome: ViewToolOutcome) {
  if (!outcome.ok) throw new Error(`expected ok, got: ${outcome.error}`);
  return outcome;
}

function pin(
  record: ViewPlanRecord,
  inputCard: Record<string, unknown>,
  context: ViewToolContext = ctx(),
) {
  return applyViewTool("mars_view_pin", { card: inputCard }, record, context);
}

describe("view tools", () => {
  test("exposes the six fixed tool names and the reply limits", () => {
    expect(VIEW_TOOL_NAMES).toEqual([
      "mars_view_read",
      "mars_view_layout",
      "mars_view_pin",
      "mars_view_unpin",
      "mars_view_open",
      "mars_view_reset",
    ]);
    expect(MAX_VIEW_CALLS_PER_REPLY).toBe(12);
    expect(MAX_VIEW_CHANGES_PER_REPLY).toBe(4);
    expect(VIEW_TOOL_NAMES).toHaveLength(6);
  });

  test("createViewRecord starts on the chat preset with the switch on and no history", () => {
    const record = createViewRecord();
    expect(record.plan).toEqual({ version: 1, preset: "chat", cards: [] });
    expect(record.switch_on).toBe(true);
    expect(record.history).toEqual([]);
    expect(record.changes).toEqual([]);
    expect(record.last_rover_change).toBeNull();
    expect(record.changed_at).toBeNull();
    expect(createViewRecord("review", false).plan.preset).toBe("review");
    expect(createViewRecord("review", false).switch_on).toBe(false);
  });

  test("mars_view_read works with the switch off, reports state, and never mutates", () => {
    const record = createViewRecord("board", false);
    const snapshot = structuredClone(record);
    const res = mustOk(applyViewTool("mars_view_read", {}, record, ctx()));
    expect(res.change).toBeUndefined();
    expect(res.record).toEqual(snapshot);
    const result = res.result as Record<string, unknown>;
    expect(result.preset).toBe("board");
    expect(result.switch_on).toBe(false);
    expect(result.can_change).toBe(false);
    expect(result.card_ids).toEqual([]);
    expect(result.limits).toMatchObject({
      max_cards: 6,
      changes_per_reply: 4,
    });
    expect(Array.isArray(result.registry)).toBe(true);
    expect(result.presets).toEqual([
      "chat",
      "workbench",
      "review",
      "board",
      "focus",
    ]);
    expect(record).toEqual(snapshot);

    const userRes = mustOk(
      applyViewTool(
        "mars_view_read",
        {},
        record,
        ctx({ by: "user", byName: "You" }),
      ),
    );
    expect((userRes.result as Record<string, unknown>).can_change).toBe(true);
  });

  test("unknown tools and bad arguments fail closed with fixed errors", () => {
    const record = createViewRecord();
    const unknown = applyViewTool("mars_view_delete", {}, record, ctx());
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toBe(VIEW_TOOL_ERRORS.unknownTool);
    const badArgs = applyViewTool(
      "mars_view_layout",
      "workbench",
      record,
      ctx(),
    );
    expect(badArgs.ok).toBe(false);
    if (!badArgs.ok) expect(badArgs.error).toBe(VIEW_TOOL_ERRORS.badArgs);
    expect(unknown.record).toEqual(record);
    expect(badArgs.record).toEqual(record);
  });

  test("layout changes the preset, records one change and one history entry", () => {
    const record = createViewRecord();
    const snapshot = structuredClone(record);
    const res = mustOk(
      applyViewTool("mars_view_layout", { preset: "workbench" }, record, ctx()),
    );
    expect(res.result).toEqual({ preset: "workbench", changed: true });
    expect(res.record.plan.preset).toBe("workbench");
    expect(res.record.history).toEqual([snapshot.plan]);
    expect(res.record.changes).toHaveLength(1);
    expect(res.record.changes[0]).toEqual({
      at: NOW,
      label: "chose the workbench layout",
      by: "Ember",
      preset: "workbench",
    });
    expect(res.record.last_rover_change).toBe(NOW);
    expect(res.record.changed_at).toBe(NOW);
    expect(record).toEqual(snapshot);
    expect(res.change).toEqual(res.record.changes[0]);
  });

  test("layout is blocked for a Rover when the switch is off, unchanged", () => {
    const record = createViewRecord("chat", false);
    const snapshot = structuredClone(record);
    const res = applyViewTool(
      "mars_view_layout",
      { preset: "focus" },
      record,
      ctx(),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe(VIEW_TOOL_ERRORS.switchOff);
    expect(res.record).toEqual(snapshot);
  });

  test("layout rejects an unknown preset and ignores the same preset", () => {
    const record = createViewRecord("chat");
    const bad = applyViewTool(
      "mars_view_layout",
      { preset: "grid" },
      record,
      ctx(),
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe("Unknown layout preset.");
    expect(bad.record).toEqual(record);

    const same = mustOk(
      applyViewTool("mars_view_layout", { preset: "chat" }, record, ctx()),
    );
    expect(same.result).toEqual({ preset: "chat", changed: false });
    expect(same.change).toBeUndefined();
    expect(same.record).toEqual(record);
  });

  test("a user layout change works with the switch off and does not mark a Rover change", () => {
    const record = createViewRecord("chat", false);
    const res = mustOk(
      applyViewTool(
        "mars_view_layout",
        { preset: "review" },
        record,
        ctx({ by: "user", byName: "You" }),
      ),
    );
    expect(res.record.plan.preset).toBe("review");
    expect(res.record.last_rover_change).toBeNull();
    expect(res.record.changes[0]?.by).toBe("You");
  });

  test("pin adds a Rover card, forces origin rover, and keeps the input record unchanged", () => {
    const record = createViewRecord();
    const snapshot = structuredClone(record);
    const res = mustOk(
      pin(record, {
        id: "plan",
        title: "Plan",
        origin: "user",
        data: {
          kind: "plan",
          items: [{ text: "Do the thing", state: "todo" }],
        },
      }),
    );
    expect(res.record.plan.cards).toHaveLength(1);
    expect(res.record.plan.cards[0]?.origin).toBe("rover");
    expect(res.record.plan.cards[0]?.id).toBe("plan");
    expect(res.record.changes[0]?.label).toBe("pinned Plan");
    expect(res.record.history).toHaveLength(1);
    expect(record).toEqual(snapshot);
  });

  test("pin trims the card id and replaces an existing Rover card without growing the list", () => {
    let record = createViewRecord();
    record = mustOk(pin(record, card("  notes  ", { title: "Notes" }))).record;
    expect(record.plan.cards[0]?.id).toBe("notes");
    const before = record.plan.cards.length;
    record = mustOk(pin(record, noteCard("notes", "updated text"))).record;
    expect(record.plan.cards).toHaveLength(before);
    expect(record.plan.cards[0]).toMatchObject({
      id: "notes",
      title: "Note",
      data: { kind: "note", text: "updated text" },
    });
  });

  test("a Rover cannot replace or unpin a user-pinned card; the user can", () => {
    let record = createViewRecord();
    const userCtx = ctx({ by: "user", byName: "You" });
    record = mustOk(
      pin(record, card("mine", { title: "Mine" }), userCtx),
    ).record;
    expect(record.plan.cards[0]?.origin).toBe("user");
    const snapshot = structuredClone(record);

    const overwrite = pin(record, noteCard("mine", "rover text"));
    expect(overwrite.ok).toBe(false);
    if (!overwrite.ok) expect(overwrite.error).toBe(VIEW_TOOL_ERRORS.userCard);
    expect(overwrite.record).toEqual(snapshot);

    const unpin = applyViewTool(
      "mars_view_unpin",
      { id: "mine" },
      record,
      ctx(),
    );
    expect(unpin.ok).toBe(false);
    if (!unpin.ok) expect(unpin.error).toBe(VIEW_TOOL_ERRORS.userCard);
    expect(unpin.record).toEqual(snapshot);

    const userUnpin = mustOk(
      applyViewTool("mars_view_unpin", { id: "mine" }, record, userCtx),
    );
    expect(userUnpin.record.plan.cards).toEqual([]);
  });

  test("after the user replaces a Rover card it becomes user-pinned", () => {
    let record = createViewRecord();
    record = mustOk(pin(record, card("shared", { title: "Shared" }))).record;
    record = mustOk(
      pin(
        record,
        noteCard("shared", "user note"),
        ctx({ by: "user", byName: "You" }),
      ),
    ).record;
    expect(record.plan.cards[0]?.origin).toBe("user");
    const blocked = applyViewTool(
      "mars_view_unpin",
      { id: "shared" },
      record,
      ctx(),
    );
    expect(blocked.ok).toBe(false);
  });

  test("pin enforces the 6-card limit but still replaces a card when 6 exist", () => {
    let record = createViewRecord();
    for (let i = 0; i < 6; i++) {
      record = mustOk(pin(record, card(`c${i}`))).record;
    }
    expect(record.plan.cards).toHaveLength(6);
    const snapshot = structuredClone(record);
    const seventh = pin(record, card("c6"));
    expect(seventh.ok).toBe(false);
    if (!seventh.ok) expect(seventh.error).toBe(VIEW_TOOL_ERRORS.maxCards);
    expect(seventh.record).toEqual(snapshot);
    const replace = mustOk(pin(record, card("c0", { title: "Replaced" })));
    expect(replace.record.plan.cards).toHaveLength(6);
    expect(replace.record.plan.cards[0]?.title).toBe("Replaced");
  });

  test("pin rejects cards with markup titles, bad fields, or unknown artifacts without echoing input", () => {
    const record = createViewRecord();
    const markup = pin(
      record,
      card("x", { title: "<script>alert(1)</script>" }),
    );
    expect(markup.ok).toBe(false);
    if (!markup.ok) {
      expect(markup.error).not.toContain("<script>");
      expect(markup.error).not.toContain("alert");
    }
    const extra = pin(record, card("x", { extra: "nope" }));
    expect(extra.ok).toBe(false);
    const preview = pin(record, {
      id: "preview",
      title: "Preview",
      origin: "rover",
      data: { kind: "preview", artifact_id: "missing-artifact" },
    });
    expect(preview.ok).toBe(false);
    if (!preview.ok) {
      expect(preview.error).toBe(
        "A preview card points to an unknown artifact.",
      );
      expect(preview.error).not.toContain("missing-artifact");
    }
    const link = pin(record, {
      id: "links",
      title: "Links",
      origin: "rover",
      data: {
        kind: "links",
        items: [{ label: "Evil", target: "https://evil.example" }],
      },
    });
    expect(link.ok).toBe(false);
    if (!link.ok) expect(link.error).not.toContain("evil.example");
    expect(record.plan.cards).toEqual([]);
  });

  test("unpin removes a Rover card, rejects unknown ids, and asks for a string id", () => {
    let record = createViewRecord();
    record = mustOk(pin(record, noteCard("n1"))).record;
    const bad = applyViewTool("mars_view_unpin", { id: 7 }, record, ctx());
    expect(bad.ok).toBe(false);
    const missing = applyViewTool(
      "mars_view_unpin",
      { id: "nope" },
      record,
      ctx(),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toBe(VIEW_TOOL_ERRORS.noCard);
    const removed = mustOk(
      applyViewTool("mars_view_unpin", { id: "n1" }, record, ctx()),
    );
    expect(removed.record.plan.cards).toEqual([]);
    expect(removed.record.changes.at(-1)?.label).toBe("removed Note");
  });

  test("open adds and replaces the single preview card with an existing artifact", () => {
    let record = createViewRecord();
    const first = mustOk(
      applyViewTool("mars_view_open", { artifact_id: "a1" }, record, ctx()),
    );
    expect(first.record.plan.cards).toEqual([
      {
        id: "preview",
        title: "Preview",
        origin: "rover",
        data: { kind: "preview", artifact_id: "a1" },
      },
    ]);
    record = first.record;

    const same = mustOk(
      applyViewTool("mars_view_open", { artifact_id: "a1" }, record, ctx()),
    );
    expect(same.result).toEqual({ artifact_id: "a1", changed: false });
    expect(same.record).toEqual(record);

    const second = mustOk(
      applyViewTool("mars_view_open", { artifact_id: "a2" }, record, ctx()),
    );
    expect(second.record.plan.cards).toHaveLength(1);
    expect(second.record.plan.cards[0]?.data).toEqual({
      kind: "preview",
      artifact_id: "a2",
    });

    const unknown = applyViewTool(
      "mars_view_open",
      { artifact_id: "a9" },
      record,
      ctx(),
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error).toBe(VIEW_TOOL_ERRORS.unknownArtifact);
      expect(unknown.error).not.toContain("a9");
    }
    const badArg = applyViewTool(
      "mars_view_open",
      { artifact_id: "" },
      record,
      ctx(),
    );
    expect(badArg.ok).toBe(false);
    if (!badArg.ok) expect(badArg.error).toBe(VIEW_TOOL_ERRORS.badArgs);
  });

  test("a Rover cannot overwrite a user-opened preview, and open respects the card limit", () => {
    let record = createViewRecord();
    record = mustOk(
      applyViewTool(
        "mars_view_open",
        { artifact_id: "a1" },
        record,
        ctx({ by: "user", byName: "You" }),
      ),
    ).record;
    const blocked = applyViewTool(
      "mars_view_open",
      { artifact_id: "a2" },
      record,
      ctx(),
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe(VIEW_TOOL_ERRORS.userCard);

    let full = createViewRecord();
    for (let i = 0; i < 6; i++) full = mustOk(pin(full, card(`c${i}`))).record;
    const noRoom = applyViewTool(
      "mars_view_open",
      { artifact_id: "a1" },
      full,
      ctx(),
    );
    expect(noRoom.ok).toBe(false);
    if (!noRoom.ok) expect(noRoom.error).toBe(VIEW_TOOL_ERRORS.maxCards);
  });

  test("reset returns to the default chat view; a Rover needs the switch, a user does not", () => {
    let record = createViewRecord("board");
    record = mustOk(pin(record, card("c1"))).record;
    const beforeReset = structuredClone(record.plan);

    const offRecord = { ...record, switch_on: false };
    const blocked = applyViewTool("mars_view_reset", {}, offRecord, ctx());
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe(VIEW_TOOL_ERRORS.switchOff);

    const res = mustOk(applyViewTool("mars_view_reset", {}, record, ctx()));
    expect(res.record.plan).toEqual({ version: 1, preset: "chat", cards: [] });
    expect(res.record.history[res.record.history.length - 1]).toEqual(
      beforeReset,
    );
    expect(res.record.changes.at(-1)?.label).toBe("reset the layout");

    const again = mustOk(
      applyViewTool("mars_view_reset", {}, res.record, ctx()),
    );
    expect(again.result).toEqual({ preset: "chat", cards: [], changed: false });
    expect(again.record).toEqual(res.record);

    const userRes = mustOk(
      applyViewTool(
        "mars_view_reset",
        {},
        offRecord,
        ctx({ by: "user", byName: "You" }),
      ),
    );
    expect(userRes.record.plan).toEqual({
      version: 1,
      preset: "chat",
      cards: [],
    });
  });

  test("setViewSwitch is an owner helper: logs a line, caps history out, keeps the plan", () => {
    let record = createViewRecord("workbench");
    record = setViewSwitch(record, false, NOW + 5, "You");
    expect(record.switch_on).toBe(false);
    expect(record.changed_at).toBe(NOW + 5);
    expect(record.changes[0]).toEqual({
      at: NOW + 5,
      label: "turned Rover view changes off",
      by: "You",
      preset: "workbench",
    });
    expect(record.history).toEqual([]);
    const plain = setViewSwitch(record, true, NOW + 6);
    expect(plain.switch_on).toBe(true);
    expect(plain.changes).toHaveLength(1);
  });

  test("undoViewChange restores the previous plan, pops history and logs the undo", () => {
    let record = createViewRecord();
    const original = structuredClone(record.plan);
    record = mustOk(
      applyViewTool("mars_view_layout", { preset: "review" }, record, ctx()),
    ).record;
    const undone = undoViewChange(record, NOW + 9, "You");
    expect(undone.plan).toEqual(original);
    expect(undone.history).toEqual([]);
    expect(undone.changes[undone.changes.length - 1]).toEqual({
      at: NOW + 9,
      label: "undid the last view change",
      by: "You",
      preset: "chat",
    });
    expect(undone.changed_at).toBe(NOW + 9);
    const nothing = undoViewChange(undone, NOW + 10, "You");
    expect(nothing).toEqual(undone);
    expect(nothing).not.toBe(undone);
  });

  test("resetView helper keeps the old plan in history", () => {
    let record = createViewRecord();
    record = mustOk(
      applyViewTool("mars_view_layout", { preset: "focus" }, record, ctx()),
    ).record;
    const reset = resetView(record, NOW + 3, "You");
    expect(reset.plan).toEqual({ version: 1, preset: "chat", cards: [] });
    expect(reset.history[reset.history.length - 1]?.preset).toBe("focus");
    expect(reset.changes[reset.changes.length - 1]?.label).toBe(
      "reset the layout",
    );
    const same = resetView(reset, NOW + 4, "You");
    expect(same).toEqual(reset);
  });

  test("history and change log stay capped at 20 and 200", () => {
    let record = createViewRecord();
    const presets = ["workbench", "review", "board", "focus", "chat"] as const;
    for (let i = 0; i < 25; i++) {
      record = mustOk(
        applyViewTool(
          "mars_view_layout",
          { preset: presets[i % presets.length] },
          record,
          ctx({ now: NOW + i }),
        ),
      ).record;
    }
    expect(record.history).toHaveLength(20);
    expect(record.changes).toHaveLength(25);
    // Fill the starting change log to 195 entries first, then coalesce a reply with 10 entries.
    let start = createViewRecord();
    for (let i = 0; i < 195; i++) {
      start = mustOk(
        applyViewTool(
          "mars_view_layout",
          { preset: presets[i % presets.length] },
          start,
          ctx({ now: NOW + i }),
        ),
      ).record;
    }
    expect(start.changes).toHaveLength(195);
    const ten: AcceptedViewChange[] = [];
    for (let i = 0; i < 10; i++) {
      const next = mustOk(
        applyViewTool(
          "mars_view_layout",
          { preset: presets[i % presets.length] },
          start,
          ctx({ now: NOW + 100 + i }),
        ),
      );
      ten.push({
        record: next.record,
        change: next.change,
        at: NOW + 100 + i,
        by: "Ember",
        rover: true,
      });
    }
    const merged = coalesceReplyChanges(start, ten);
    expect(merged.changes).toHaveLength(196);
    expect(merged.changes[merged.changes.length - 1]?.by).toBe("Ember");
  });

  test("coalesceReplyChanges makes one history entry and one change-log line for a reply", () => {
    const before = createViewRecord();
    const snapshot = structuredClone(before);
    const steps: AcceptedViewChange[] = [];
    let working = before;
    const actions: Array<[string, unknown]> = [
      ["mars_view_layout", { preset: "workbench" }],
      ["mars_view_pin", { card: noteCard("n1") }],
      ["mars_view_open", { artifact_id: "a1" }],
    ];
    for (let i = 0; i < actions.length; i++) {
      const [tool, args] = actions[i] as [string, unknown];
      const outcome = mustOk(
        applyViewTool(tool, args, working, ctx({ now: NOW + i })),
      );
      working = outcome.record;
      steps.push({
        record: working,
        change: outcome.change,
        at: NOW + i,
        by: "Ember",
        rover: true,
      });
    }
    const merged = coalesceReplyChanges(before, steps);
    expect(merged.history).toEqual([snapshot.plan]);
    expect(merged.changes).toHaveLength(1);
    expect(merged.changes[0]).toMatchObject({
      by: "Ember",
      preset: "workbench",
      label: "chose the workbench layout, pinned Note and opened the preview",
    });
    expect(merged.plan.preset).toBe("workbench");
    expect(merged.plan.cards.map((c) => c.id)).toEqual(["n1", "preview"]);
    expect(merged.last_rover_change).toBe(NOW + 2);
    expect(merged.changed_at).toBe(NOW + 2);
    expect(before).toEqual(snapshot);

    const none = coalesceReplyChanges(before, []);
    expect(none).toEqual(before);
    expect(none).not.toBe(before);
  });

  test("coalesceReplyChanges uses an explicit rover flag, not the display name", () => {
    const before = createViewRecord();
    const outcome = mustOk(
      applyViewTool(
        "mars_view_layout",
        { preset: "review" },
        before,
        ctx({ by: "user", byName: "Alex" }),
      ),
    );
    const fromUser = coalesceReplyChanges(before, [
      {
        record: outcome.record,
        change: outcome.change,
        at: NOW,
        by: "Alex",
        rover: false,
      },
    ]);
    expect(fromUser.last_rover_change).toBeNull();
    expect(fromUser.changes[0]?.by).toBe("Alex");

    const outcome2 = mustOk(
      applyViewTool(
        "mars_view_layout",
        { preset: "review" },
        before,
        ctx({ by: "rover", byName: "Ember" }),
      ),
    );
    const fromRover = coalesceReplyChanges(before, [
      {
        record: outcome2.record,
        change: outcome2.change,
        at: NOW,
        by: "Ember",
        rover: true,
      },
    ]);
    expect(fromRover.last_rover_change).toBe(NOW);
  });
});

describe("view store", () => {
  test("accepted tool calls append events with a stable canonical plan hash", () => {
    const store = new ViewStore({ artifactExists });
    const res = store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "workbench" },
      ctx({ replyId: "r-hash" }),
    );
    expect(res.ok).toBe(true);
    expect(typeof res.event_id).toBe("string");
    const record = store.getRecord("o1");
    const events = store.events("o1");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event_id: res.event_id,
      outpost_id: "o1",
      kind: "tool",
      by: "Ember",
      label: "chose the workbench layout",
      preset: "workbench",
    });
    expect(events[0]?.plan_hash).toBe(canonicalPlanHash(record.plan));
    expect(events[0]?.plan_hash).toMatch(/^[0-9a-f]{64}$/);

    const keyOrderA = canonicalPlanHash({
      version: 1,
      preset: "chat",
      cards: [],
    });
    const keyOrderB = canonicalPlanHash({
      cards: [],
      preset: "chat",
      version: 1,
    });
    expect(keyOrderA).toBe(keyOrderB);
  });

  test("a read or a blocked call does not append an event or change the record", () => {
    const store = new ViewStore({ artifactExists });
    const before = store.getRecord("o1");
    const read = store.runTool(
      "o1",
      "mars_view_read",
      {},
      ctx({ replyId: "r-read" }),
    );
    expect(read.ok).toBe(true);
    expect(read.event_id).toBeUndefined();
    store.setSwitch("o1", false, NOW);
    const countAfterSwitch = store.eventCount("o1");
    const afterSwitch = store.getRecord("o1");
    const blocked = store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "focus" },
      ctx({ replyId: "r-blocked" }),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe(VIEW_TOOL_ERRORS.switchOff);
    expect(blocked.event_id).toBeUndefined();
    expect(store.eventCount("o1")).toBe(countAfterSwitch);
    expect(store.getRecord("o1")).toEqual(afterSwitch);
    expect(before.plan.preset).toBe("chat");
  });

  test("the switch is owner-only: Rover changes stop when off, user changes still work", () => {
    const store = new ViewStore({ artifactExists });
    const off = store.setSwitch("o1", false, NOW);
    expect(off.switch_on).toBe(false);
    expect(off.changes[0]?.label).toBe("turned Rover view changes off");
    expect(store.events("o1").at(-1)?.kind).toBe("switch");

    const rover = store.runTool(
      "o1",
      "mars_view_pin",
      { card: card("c1") },
      ctx({ replyId: "r-off" }),
    );
    expect(rover.ok).toBe(false);

    const user = store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "review" },
      ctx({ by: "user", byName: "You", replyId: "r-user" }),
    );
    expect(user.ok).toBe(true);
    expect(store.getRecord("o1").plan.preset).toBe("review");
    expect(store.getRecord("o1").last_rover_change).toBeNull();

    store.setSwitch("o1", true, NOW + 1);
    const roverAgain = store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "focus" },
      ctx({ replyId: "r-on" }),
    );
    expect(roverAgain.ok).toBe(true);
  });

  test("a reply is limited to 4 accepted changes; a new reply id starts fresh", () => {
    const store = new ViewStore({ artifactExists });
    const ctxReply = ctx({ replyId: "r-limit" });
    const presets = ["workbench", "review", "board", "focus"];
    for (let i = 0; i < 4; i++) {
      const res = store.runTool(
        "o1",
        "mars_view_layout",
        { preset: presets[i] },
        { ...ctxReply, now: NOW + i },
      );
      expect(res.ok).toBe(true);
    }
    const fifth = store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "chat" },
      { ...ctxReply, now: NOW + 5 },
    );
    expect(fifth.ok).toBe(false);
    expect(fifth.error).toBe(VIEW_STORE_ERRORS.tooManyChanges);
    expect(store.getRecord("o1").plan.preset).toBe("focus");
    expect(store.eventCount("o1")).toBe(4);

    const fresh = store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "chat" },
      ctx({ replyId: "r-limit-2", now: NOW + 6 }),
    );
    expect(fresh.ok).toBe(true);
    expect(store.getRecord("o1").plan.preset).toBe("chat");
  });

  test("a reply is limited to 12 calls including reads; the 13th fails", () => {
    const store = new ViewStore({ artifactExists });
    for (let i = 0; i < 12; i++) {
      const res = store.runTool(
        "o1",
        "mars_view_read",
        {},
        ctx({ replyId: "r-calls" }),
      );
      expect(res.ok).toBe(true);
    }
    const thirteenth = store.runTool(
      "o1",
      "mars_view_read",
      {},
      ctx({ replyId: "r-calls" }),
    );
    expect(thirteenth.ok).toBe(false);
    expect(thirteenth.error).toBe(VIEW_STORE_ERRORS.tooManyCalls);
    expect(VIEW_STORE_ERRORS.tooManyChanges).toContain("4");
  });

  test("several accepted changes in one reply coalesce into one undo step", () => {
    const store = new ViewStore({ artifactExists });
    const reply = ctx({ replyId: "r-coalesce" });
    expect(
      store.runTool(
        "o1",
        "mars_view_pin",
        { card: noteCard("n1") },
        { ...reply, now: NOW },
      ).ok,
    ).toBe(true);
    expect(
      store.runTool(
        "o1",
        "mars_view_layout",
        { preset: "workbench" },
        { ...reply, now: NOW + 1 },
      ).ok,
    ).toBe(true);
    expect(
      store.runTool(
        "o1",
        "mars_view_open",
        { artifact_id: "a1" },
        { ...reply, now: NOW + 2 },
      ).ok,
    ).toBe(true);

    const record = store.getRecord("o1");
    expect(record.plan.preset).toBe("workbench");
    expect(record.plan.cards.map((c) => c.id)).toEqual(["n1", "preview"]);
    expect(record.history).toHaveLength(1);
    expect(record.changes).toHaveLength(1);
    expect(record.changes[0]?.label).toBe(
      "pinned Note, chose the workbench layout and opened the preview",
    );
    expect(record.last_rover_change).toBe(NOW + 2);
    expect(store.eventCount("o1")).toBe(3);

    const undone = store.undo("o1", NOW + 10);
    expect(undone.ok).toBe(true);
    expect(undone.record.plan).toEqual({
      version: 1,
      preset: "chat",
      cards: [],
    });
    expect(undone.record.history).toEqual([]);
    expect(store.events("o1").at(-1)?.kind).toBe("undo");
    const nothing = store.undo("o1", NOW + 11);
    expect(nothing.ok).toBe(false);
    expect(nothing.error).toBe(VIEW_STORE_ERRORS.nothingToUndo);
  });

  test("reset works per Outpost and reports whether anything changed", () => {
    const store = new ViewStore({ artifactExists });
    const freshReset = store.reset("o1", NOW);
    expect(freshReset.changed).toBe(false);
    store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "focus" },
      ctx({ replyId: "r-reset" }),
    );
    const reset = store.reset("o1", NOW + 1);
    expect(reset.changed).toBe(true);
    expect(reset.record.plan.preset).toBe("chat");
    expect(reset.record.history).toHaveLength(2);
    expect(reset.record.history.at(-1)?.preset).toBe("focus");
    expect(store.events("o1").at(-1)?.kind).toBe("reset");
    expect(store.history("o1")).toHaveLength(2);
    const undone = store.undo("o1", NOW + 2);
    expect(undone.ok).toBe(true);
    expect(undone.record.plan.preset).toBe("focus");
  });

  test("records and event logs are isolated per Outpost", () => {
    const store = new ViewStore({ artifactExists });
    store.runTool(
      "o1",
      "mars_view_layout",
      { preset: "board" },
      ctx({ replyId: "r-iso" }),
    );
    expect(store.getRecord("o1").plan.preset).toBe("board");
    expect(store.getRecord("o2").plan.preset).toBe("chat");
    expect(store.events("o2")).toEqual([]);
    expect(store.undo("o2", NOW).ok).toBe(false);
    expect(store.listOutposts().sort()).toEqual(["o1", "o2"]);
    store.setSwitch("o2", false, NOW);
    expect(store.getRecord("o1").switch_on).toBe(true);
    expect(store.getRecord("o2").switch_on).toBe(false);
  });

  test("reloadFromSaved falls back silently to the default view on invalid saved data", () => {
    const store = new ViewStore({ artifactExists });
    const garbage = store.reloadFromSaved("o1", { hello: "world" }, NOW);
    expect(garbage.plan).toEqual({ version: 1, preset: "chat", cards: [] });
    expect(garbage.switch_on).toBe(true);
    expect(store.events("o1").at(-1)).toMatchObject({
      kind: "reload",
      label: "restored the default view",
      preset: "chat",
    });

    const version9 = store.reloadFromSaved(
      "o2",
      {
        plan: { version: 9, preset: "workbench", cards: [] },
        switch_on: false,
      },
      NOW + 1,
    );
    expect(version9.plan).toEqual({ version: 1, preset: "chat", cards: [] });
    expect(version9.switch_on).toBe(true);

    const text = store.reloadFromSaved("o3", "not a plan", NOW + 2);
    expect(text.plan.preset).toBe("chat");
    expect(store.events("o3").at(-1)?.label).toBe("restored the default view");

    const badPreview = store.reloadFromSaved(
      "o4",
      {
        version: 1,
        preset: "workbench",
        cards: [
          {
            id: "preview",
            title: "Preview",
            origin: "rover",
            data: { kind: "preview", artifact_id: "gone" },
          },
        ],
      },
      NOW + 3,
    );
    expect(badPreview.plan).toEqual({ version: 1, preset: "chat", cards: [] });
  });

  test("reloadFromSaved keeps a valid saved record and logs that it loaded", () => {
    const source = new ViewStore({ artifactExists });
    const saved = source.runTool(
      "o-src",
      "mars_view_layout",
      { preset: "review" },
      ctx({ replyId: "r-save" }),
    ).record;
    const store = new ViewStore({ artifactExists });
    const loaded = store.reloadFromSaved("o-ok", saved, NOW);
    expect(loaded.plan).toEqual(saved.plan);
    expect(loaded.changes).toEqual(saved.changes);
    const event = store.events("o-ok").at(-1);
    expect(event).toMatchObject({
      kind: "reload",
      label: "loaded the saved view",
      preset: "review",
    });
    expect(event?.plan_hash).toBe(canonicalPlanHash(saved.plan));
  });

  test("reloadFromSaved keeps the owner's switch and a valid bare plan's cards", () => {
    const store = new ViewStore({ artifactExists });
    // Owner turns Rover view changes off on an existing Outpost.
    store.setSwitch("o-off", false, NOW);
    const corrupt = store.reloadFromSaved(
      "o-off",
      { version: 9, preset: "workbench", cards: [] },
      NOW + 1,
    );
    expect(corrupt.switch_on).toBe(false);
    expect(corrupt.plan).toEqual({ version: 1, preset: "chat", cards: [] });

    // A record with a valid plan but bad fields keeps the plan and the switch.
    const badSwitch = store.reloadFromSaved(
      "o-off",
      { plan: { version: 1, preset: "board", cards: [] }, switch_on: "yes" },
      NOW + 2,
    );
    expect(badSwitch.switch_on).toBe(false);
    expect(badSwitch.plan).toEqual({ version: 1, preset: "board", cards: [] });

    // A valid bare plan keeps its cards and preset, and does not turn the
    // owner's switch back on.
    const barePlan: ViewPlan = {
      version: 1,
      preset: "review",
      cards: [
        {
          id: "note-1",
          title: "Note",
          origin: "rover",
          data: { kind: "note", text: "Keep me" },
        },
      ],
    };
    const loaded = store.reloadFromSaved("o-off", barePlan, NOW + 3);
    expect(loaded.switch_on).toBe(false);
    expect(loaded.plan).toEqual(barePlan);
    expect(store.getRecord("o-off").plan).toEqual(barePlan);

    // A brand-new Outpost with no record still uses the host default switch.
    const fresh = store.reloadFromSaved("o-new", barePlan, NOW + 4);
    expect(fresh.switch_on).toBe(true);
    expect(fresh.plan).toEqual(barePlan);
  });

  test("putRecord sanitizes invalid data to default and keeps valid records", () => {
    const store = new ViewStore({ artifactExists });
    const bad = store.putRecord("o1", { plan: { version: 1, preset: "nope" } });
    expect(bad.plan).toEqual({ version: 1, preset: "chat", cards: [] });
    const valid = store.putRecord("o2", {
      plan: {
        version: 1,
        preset: "board",
        cards: [
          {
            id: "n1",
            title: "Note",
            origin: "user",
            data: { kind: "note", text: "hello" },
          },
        ],
      },
      switch_on: false,
      history: [],
      changes: [],
      last_rover_change: null,
      changed_at: null,
    });
    expect(valid.plan.preset).toBe("board");
    expect(valid.plan.cards).toHaveLength(1);
    expect(valid.switch_on).toBe(false);
    expect(store.getRecord("o2")).toEqual(valid);
  });

  test("event log pages with a cursor without gaps or duplicates", () => {
    const store = new ViewStore({ artifactExists });
    const presets = ["workbench", "review", "board", "focus", "chat"];
    for (let i = 0; i < 12; i++) {
      const res = store.runTool(
        "o1",
        "mars_view_layout",
        { preset: presets[i % presets.length] },
        ctx({ replyId: `r-page-${i}`, now: NOW + i }),
      );
      expect(res.ok).toBe(true);
    }
    const all: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    while (true) {
      const page = store.events("o1", cursor, 5);
      if (page.length === 0) break;
      expect(page.length).toBeLessThanOrEqual(5);
      all.push(...page.map((e) => e.event_id));
      cursor = page[page.length - 1]!.event_id;
      pages += 1;
      if (pages > 10) throw new Error("cursor did not advance");
    }
    expect(pages).toBe(3);
    expect(all).toHaveLength(12);
    expect(new Set(all).size).toBe(12);
    const stored = store.events("o1", null, 200).map((e) => e.event_id);
    expect(all).toEqual(stored);
    expect(store.events("o1", "missing-cursor")).toEqual([]);
  });

  test("event pages cap at 200 and keep every event reachable by cursor", () => {
    const store = new ViewStore({ artifactExists, maxEventsPerOutpost: 500 });
    for (let i = 0; i < 205; i++) {
      store.setSwitch("o1", i % 2 === 0, NOW + i);
    }
    const first = store.events("o1", null, 5000);
    expect(first).toHaveLength(200);
    const second = store.events("o1", first[first.length - 1]!.event_id, 5000);
    expect(second).toHaveLength(5);
    expect(second.at(-1)?.event_id).not.toBe(first.at(-1)?.event_id);
    const ids = [...first, ...second].map((e) => e.event_id);
    expect(new Set(ids).size).toBe(205);
    expect(store.events("o1", null, 0)).toHaveLength(1);
  });

  test("clearReply resets counters for the next reply on one Outpost only", () => {
    const store = new ViewStore({ artifactExists });
    for (let i = 0; i < 4; i++) {
      store.runTool(
        "o1",
        "mars_view_layout",
        { preset: ["workbench", "review", "board", "focus"][i] },
        ctx({ replyId: "r-clear", now: NOW + i }),
      );
    }
    expect(
      store.runTool(
        "o1",
        "mars_view_layout",
        { preset: "chat" },
        ctx({ replyId: "r-clear" }),
      ).ok,
    ).toBe(false);
    store.clearReply("o1", "r-clear");
    expect(
      store.runTool(
        "o1",
        "mars_view_layout",
        { preset: "chat" },
        ctx({ replyId: "r-clear", now: NOW + 5 }),
      ).ok,
    ).toBe(true);
  });
});
