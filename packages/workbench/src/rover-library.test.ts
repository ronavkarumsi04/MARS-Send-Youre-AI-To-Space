import { describe, expect, test } from "bun:test";
import {
  createRoverHandoff,
  deriveRoverFromOutpost,
  handoffRequestText,
  isStarterRover,
  removeSavedRover,
  STARTER_ROVER_IDS,
  saveOutpostAsRover,
  starterRovers,
} from "./rover-library";
import {
  createOutpostRecord,
  defaultRoverConfig,
  parseRoverConfig,
  RoverConfigStore,
  reconfigureOutpost,
} from "./rovers";

const NOW = "2027-01-01T12:00:00.000Z";

function outpost(roverId = "fixer", viewPreset?: "review") {
  const created = createOutpostRecord(defaultRoverConfig(), roverId, {
    outpost_id: "c1",
    created_at: NOW,
    ...(viewPreset ? { viewStyle: { preset: viewPreset, adapt: false } } : {}),
  });
  if (!created.ok) throw new Error(created.error);
  return created.value.record;
}

describe("starter Rover library", () => {
  test("offers Scout, Fixer, Scribe and Keeper with valid configs", () => {
    const rovers = starterRovers();
    expect(rovers.map((r) => r.id)).toEqual([...STARTER_ROVER_IDS]);
    expect(rovers.map((r) => r.id)).toEqual([
      "scout",
      "fixer",
      "scribe",
      "keeper",
    ]);
    const parsed = parseRoverConfig({ schema_version: 1, rovers });
    expect(parsed.ok).toBe(true);
    const keeper = rovers.find((r) => r.id === "keeper");
    expect(keeper?.role).toBe("Ops and checks");
    expect(keeper?.tools.write).toBe(false);
    expect(keeper?.tools.execute).toBe(true);
    expect(isStarterRover("keeper")).toBe(true);
    expect(isStarterRover("ember")).toBe(false);
    // Copies are fresh.
    const first = rovers[0];
    if (!first) return;
    first.name = "Changed";
    expect(starterRovers()[0]?.name).toBe("Scout");
  });
});

describe("Save as Rover", () => {
  test("derives a Rover that reproduces model, effort, tools, approvals and view", () => {
    const source = outpost("fixer", "review");
    const derived = deriveRoverFromOutpost(source, {
      id: "release-bot",
      name: "  Release Bot  ",
      role: " Releases ",
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.value).toMatchObject({
      id: "release-bot",
      name: "Release Bot",
      role: "Releases",
      model: "mars-ember",
      effort: "high",
      tools: { read: true, write: true, execute: true },
      approvals: { read: true, write: true, execute: true },
      view: { preset: "review", adapt: false },
    });
  });

  test("saves into the config while existing Outposts keep their snapshot", () => {
    const store = new RoverConfigStore();
    const source = outpost("fixer");
    const saved = saveOutpostAsRover(store, source, {
      id: "release-bot",
      name: "Release Bot",
      role: "Releases",
    });
    expect(saved.ok).toBe(true);
    expect(store.get("release-bot")?.effort).toBe("high");
    const fixer = store.get("fixer");
    expect(fixer).toBeDefined();
    if (!fixer) return;
    const changed = store.upsert({
      ...fixer,
      effort: "low",
    });
    expect(changed.ok).toBe(true);
    const rebuilt = reconfigureOutpost(source, store.snapshotConfig());
    expect(rebuilt.ok).toBe(true);
    if (rebuilt.ok) expect(rebuilt.value.launch.effort).toBe("high");
  });

  test("does not replace Starter Rovers or existing ids", () => {
    const store = new RoverConfigStore();
    const source = outpost();
    for (const id of ["ember", "scout", "keeper"]) {
      const result = saveOutpostAsRover(store, source, {
        id,
        name: "Bot",
        role: "Helper",
      });
      expect(result).toEqual({
        ok: false,
        error: "A starter Rover cannot be replaced.",
      });
    }
    expect(
      saveOutpostAsRover(store, source, {
        id: "release-bot",
        name: "Release Bot",
        role: "Releases",
      }).ok,
    ).toBe(true);
    expect(
      saveOutpostAsRover(store, source, {
        id: "release-bot",
        name: "Again",
        role: "Releases",
      }),
    ).toEqual({ ok: false, error: "A Rover with this id already exists." });
  });

  test("rejects invalid input and removes only saved Rovers", () => {
    const store = new RoverConfigStore();
    const source = outpost();
    expect(
      deriveRoverFromOutpost(source, { id: "Bad Id", name: "X", role: "Y" }),
    ).toEqual({ ok: false, error: "Rover id is invalid." });
    expect(
      deriveRoverFromOutpost(source, { id: "ok", name: " ", role: "Y" }),
    ).toEqual({ ok: false, error: "Rover name must be 1 to 40 characters." });
    expect(
      deriveRoverFromOutpost(source, { id: "ok", name: "X", role: " " }),
    ).toEqual({ ok: false, error: "Rover role must be 1 to 40 characters." });
    expect(
      deriveRoverFromOutpost(
        { nope: true } as unknown as ReturnType<typeof outpost>,
        { id: "ok", name: "X", role: "Y" },
      ),
    ).toEqual({ ok: false, error: "Outpost record is invalid." });

    expect(
      saveOutpostAsRover(store, source, { id: "b", name: "B", role: "R" }).ok,
    ).toBe(true);
    expect(removeSavedRover(store, "b")).toEqual({
      ok: true,
      value: { removed: true },
    });
    expect(removeSavedRover(store, "b")).toEqual({
      ok: false,
      error: "Unknown Rover.",
    });
    expect(removeSavedRover(store, "ember")).toEqual({
      ok: false,
      error: "Starter Rovers cannot be removed.",
    });
    expect(removeSavedRover(store, "keeper")).toEqual({
      ok: false,
      error: "Starter Rovers cannot be removed.",
    });
  });
});

describe("Rover handoff", () => {
  test("creates a new Outpost for the target Rover with brief and artifacts", () => {
    const config = defaultRoverConfig();
    const result = createRoverHandoff(config, {
      from_outpost_id: "c1",
      to_rover_id: "scout",
      new_outpost_id: "c9",
      created_at: NOW,
      brief: "  Check the   release notes for wrong dates. ",
      artifact_ids: ["art-1", "art-2"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.handoff).toEqual({
      schema_version: 1,
      from_outpost_id: "c1",
      to_rover_id: "scout",
      to_rover_name: "Scout",
      new_outpost_id: "c9",
      brief: "Check the release notes for wrong dates.",
      artifact_ids: ["art-1", "art-2"],
      created_at: NOW,
    });
    expect(result.value.record.rover_snapshot.rover_id).toBe("scout");
    expect(result.value.record.rover_snapshot.tool_grants.write).toBe(false);
    expect(result.value.launch.approvals).toEqual({
      read: true,
      write: false,
      execute: false,
    });
    expect(handoffRequestText(result.value.handoff)).toBe(
      "Handoff from Outpost c1: Check the release notes for wrong dates. Artifacts: art-1, art-2.",
    );
    // The original config is unchanged.
    expect(config).toEqual(defaultRoverConfig());
  });

  test("rejects invalid handoff input", () => {
    const config = defaultRoverConfig();
    const base = {
      from_outpost_id: "c1",
      to_rover_id: "scout",
      new_outpost_id: "c9",
      created_at: NOW,
      brief: "Do the thing.",
    };
    expect(
      createRoverHandoff(config, { ...base, from_outpost_id: "" }),
    ).toEqual({
      ok: false,
      error: "Source Outpost id is invalid.",
    });
    expect(createRoverHandoff(config, { ...base, new_outpost_id: "" })).toEqual(
      {
        ok: false,
        error: "Outpost id is invalid.",
      },
    );
    expect(createRoverHandoff(config, null as never)).toEqual({
      ok: false,
      error: "Handoff input is invalid.",
    });
    expect(
      createRoverHandoff(config, {
        ...base,
        new_outpost_id: base.from_outpost_id,
      }),
    ).toEqual({ ok: false, error: "Handoff must target a new Outpost." });
    expect(
      createRoverHandoff(config, { ...base, artifact_ids: "a1" as never }),
    ).toEqual({ ok: false, error: "Handoff artifact ids are invalid." });
    expect(createRoverHandoff(config, { ...base, brief: 42 as never })).toEqual(
      {
        ok: false,
        error: "Handoff brief must be 1 to 1000 characters.",
      },
    );
    expect(
      createRoverHandoff(config, { ...base, created_at: "not-a-date" }),
    ).toEqual({ ok: false, error: "Outpost created_at is invalid." });
    expect(createRoverHandoff(config, { ...base, brief: "   " })).toEqual({
      ok: false,
      error: "Handoff brief must be 1 to 1000 characters.",
    });
    expect(
      createRoverHandoff(config, { ...base, brief: "x".repeat(1001) }),
    ).toEqual({
      ok: false,
      error: "Handoff brief must be 1 to 1000 characters.",
    });
    expect(
      createRoverHandoff(config, { ...base, artifact_ids: ["a", "a"] }),
    ).toEqual({ ok: false, error: "Handoff artifact ids must be unique." });
    expect(
      createRoverHandoff(config, {
        ...base,
        artifact_ids: Array.from({ length: 21 }, (_, i) => `a${i}`),
      }),
    ).toEqual({ ok: false, error: "A handoff carries at most 20 artifacts." });
    expect(
      createRoverHandoff(config, { ...base, artifact_ids: ["bad id"] }),
    ).toEqual({ ok: false, error: "Handoff artifact id is invalid." });
    expect(
      createRoverHandoff(config, { ...base, to_rover_id: "nobody" }),
    ).toEqual({ ok: false, error: "Unknown Rover." });
  });
});
