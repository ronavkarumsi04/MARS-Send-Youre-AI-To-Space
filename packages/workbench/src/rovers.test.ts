import { describe, expect, test } from "bun:test";
import {
  callerApprovals,
  createOutpostRecord,
  DEFAULT_ROVERS,
  defaultRoverConfig,
  isBuiltinRover,
  MAX_ROVERS,
  mapToHostCreateParams,
  mapToHostStartParams,
  parseOutpostRecord,
  parseRoverConfig,
  ROVER_SCHEMA,
  type Rover,
  type RoverConfig,
  RoverConfigStore,
  reconfigureOutpost,
  resolveRoverLaunch,
  roverLaunchOptions,
} from "./rovers";

function customRover(overrides: Partial<Rover> = {}): Rover {
  return {
    id: "custom-bot",
    name: "Custom Bot",
    role: "Helper",
    model: "mars-ember",
    effort: "standard",
    tools: { read: true, write: true, execute: true },
    approvals: { read: true, write: true, execute: true },
    view: { preset: "chat", adapt: true },
    ...overrides,
  };
}

const NOW = "2027-01-01T12:00:00.000Z";

describe("rover config parsing", () => {
  test("default config parses and matches the desktop demo Rovers", () => {
    expect(ROVER_SCHEMA).toBe("mars.rovers/v1");
    const parsed = parseRoverConfig(defaultRoverConfig());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.schema_version).toBe(1);
    expect(parsed.value.rovers.map((r) => r.id)).toEqual([
      "ember",
      "scout",
      "fixer",
      "scribe",
    ]);
    const byId = new Map(parsed.value.rovers.map((r) => [r.id, r]));
    expect(byId.get("ember")?.model).toBe("mars-ember");
    expect(byId.get("ember")?.effort).toBe("standard");
    expect(byId.get("scout")?.model).toBe("mars-comet");
    expect(byId.get("scout")?.tools.write).toBe(false);
    expect(byId.get("fixer")?.effort).toBe("high");
    expect(byId.get("scribe")?.tools.execute).toBe(false);
    for (const rover of DEFAULT_ROVERS) {
      expect(rover.view).toEqual({ preset: "chat", adapt: true });
    }
  });

  test("strict config rejects unknown keys and wrong schema_version", () => {
    const extraRoot = { ...defaultRoverConfig(), extra: true };
    const rootResult = parseRoverConfig(extraRoot);
    expect(rootResult.ok).toBe(false);
    if (!rootResult.ok)
      expect(rootResult.error).toBe("Rover config has an unknown field.");

    const wrongVersion = { schema_version: 2, rovers: [] };
    const versionResult = parseRoverConfig(wrongVersion);
    expect(versionResult.ok).toBe(false);
    if (!versionResult.ok)
      expect(versionResult.error).toContain("schema_version 1");

    const extraRoverField = {
      schema_version: 1,
      rovers: [{ ...DEFAULT_ROVERS[0], surprise: 1 }],
    };
    const roverResult = parseRoverConfig(extraRoverField);
    expect(roverResult.ok).toBe(false);
    if (!roverResult.ok)
      expect(roverResult.error).toBe("A Rover entry is invalid.");
  });

  test("rejects bad ids, efforts and view presets with fixed errors", () => {
    const badId = parseRoverConfig({
      schema_version: 1,
      rovers: [customRover({ id: "Bad ID <script>" })],
    });
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.error).toBe("Rover at index 0 has an invalid id.");
      expect(badId.error).not.toContain("script");
    }

    const badEffort = parseRoverConfig({
      schema_version: 1,
      rovers: [customRover({ effort: "turbo" as unknown as Rover["effort"] })],
    });
    expect(badEffort.ok).toBe(false);
    if (!badEffort.ok)
      expect(badEffort.error).toBe("Rover at index 0 has an invalid effort.");

    const badView = parseRoverConfig({
      schema_version: 1,
      rovers: [
        customRover({
          view: { preset: "grid", adapt: true } as unknown as Rover["view"],
        }),
      ],
    });
    expect(badView.ok).toBe(false);
    if (!badView.ok)
      expect(badView.error).toBe("Rover at index 0 has an invalid view.");

    const badTools = parseRoverConfig({
      schema_version: 1,
      rovers: [
        customRover({
          tools: {
            read: true,
            write: "yes",
            execute: false,
          } as unknown as Rover["tools"],
        }),
      ],
    });
    expect(badTools.ok).toBe(false);
    if (!badTools.ok)
      expect(badTools.error).toBe("Rover at index 0 has invalid tools.");
  });

  test("rejects more than 32 rovers", () => {
    const rovers = Array.from({ length: MAX_ROVERS + 1 }, (_, i) =>
      customRover({ id: `bot-${i}` }),
    );
    const result = parseRoverConfig({ schema_version: 1, rovers });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toBe("A Rover config holds at most 32 rovers.");
  });

  test("rejects duplicate Rover ids", () => {
    const result = parseRoverConfig({
      schema_version: 1,
      rovers: [customRover({ id: "twin" }), customRover({ id: "twin" })],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("Rover ids must be unique.");
  });

  test("parsed config is a deep clone of the input", () => {
    const input = defaultRoverConfig();
    const parsed = parseRoverConfig(input);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const first = parsed.value.rovers[0];
    if (!first) throw new Error("missing rover");
    first.model = "mutated";
    expect(input.rovers[0]?.model).toBe("mars-ember");
  });
});

describe("RoverConfigStore", () => {
  test("lists, gets and adds custom Rovers", () => {
    const store = new RoverConfigStore();
    expect(store.list()).toHaveLength(4);
    expect(store.get("fixer")?.name).toBe("Fixer");
    expect(store.get("missing")).toBeUndefined();
    const added = store.upsert(customRover());
    expect(added.ok).toBe(true);
    expect(store.list()).toHaveLength(5);
    expect(store.get("custom-bot")?.role).toBe("Helper");
  });

  test("upsert replaces an existing Rover, including starter Rovers", () => {
    const store = new RoverConfigStore();
    const edited = {
      ...store.get("fixer")!,
      model: "mars-apex",
      effort: "low" as const,
    };
    const result = store.upsert(edited);
    expect(result.ok).toBe(true);
    expect(store.get("fixer")?.model).toBe("mars-apex");
    expect(store.list()).toHaveLength(4);
  });

  test("upsert rejects invalid Rovers and the 33rd Rover", () => {
    const rovers = Array.from({ length: MAX_ROVERS }, (_, i) =>
      customRover({ id: `bot-${i}` }),
    );
    const store = new RoverConfigStore({ schema_version: 1, rovers });
    const overflow = store.upsert(customRover({ id: "bot-extra" }));
    expect(overflow.ok).toBe(false);
    if (!overflow.ok)
      expect(overflow.error).toBe("A Rover config holds at most 32 rovers.");
    // Replacing an existing entry still works at the limit.
    expect(store.upsert(customRover({ id: "bot-0" })).ok).toBe(true);

    const bad = store.upsert(customRover({ id: "bot-1", model: "" }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe("Rover has an invalid model.");
  });

  test("remove deletes custom Rovers only", () => {
    const store = new RoverConfigStore();
    expect(store.upsert(customRover())).toMatchObject({ ok: true });
    expect(isBuiltinRover("ember")).toBe(true);
    expect(isBuiltinRover("custom-bot")).toBe(false);
    expect(store.remove("ember")).toBe(false);
    expect(store.remove("custom-bot")).toBe(true);
    expect(store.remove("custom-bot")).toBe(false);
    expect(store.list()).toHaveLength(4);
  });

  test("constructor rejects an invalid initial config", () => {
    expect(
      () =>
        new RoverConfigStore({
          schema_version: 2,
          rovers: [],
        } as unknown as RoverConfig),
    ).toThrow();
  });
});

describe("resolveRoverLaunch", () => {
  test("Ember resolves with full defaults when the caller allows all", () => {
    const result = resolveRoverLaunch(defaultRoverConfig(), "ember");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.launch).toEqual({
      model_id: "mars-ember",
      approvals: { read: true, write: true, execute: true },
      effort: "standard",
      view: { preset: "chat", adapt: true },
    });
    expect(result.value.snapshot.rover_id).toBe("ember");
    expect(result.value.snapshot.tool_grants).toEqual({
      read: true,
      write: true,
      execute: true,
    });
  });

  test("a read-only Rover can never be launched with write or execute approval", () => {
    const result = resolveRoverLaunch(defaultRoverConfig(), "scout", {
      approvals: { read: true, write: true, execute: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.launch.approvals).toEqual({
      read: true,
      write: false,
      execute: false,
    });
    expect(result.value.snapshot.tool_grants.write).toBe(false);
    expect(result.value.snapshot.approvals).toEqual({
      read: true,
      write: false,
      execute: false,
    });
  });

  test("the caller ceiling clamps a Rover's own approvals", () => {
    const result = resolveRoverLaunch(defaultRoverConfig(), "fixer", {
      approvals: { write: false, read: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.launch.approvals).toEqual({
      read: true,
      write: false,
      execute: true,
    });
    expect(result.value.snapshot.tool_grants).toEqual({
      read: true,
      write: true,
      execute: true,
    });
  });

  test("a missing tool grant clamps approval even when the Rover asks for it", () => {
    const config: RoverConfig = {
      schema_version: 1,
      rovers: [
        customRover({
          id: "writer",
          tools: { read: true, write: false, execute: false },
          approvals: { read: true, write: true, execute: true },
        }),
      ],
    };
    const result = resolveRoverLaunch(config, "writer");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.launch.approvals).toEqual({
      read: true,
      write: false,
      execute: false,
    });
  });

  test("model override and view style replace Rover defaults; empty override is ignored", () => {
    const withOverride = resolveRoverLaunch(defaultRoverConfig(), "scribe", {
      modelOverride: "mars-apex",
      viewStyle: { preset: "focus", adapt: false },
    });
    expect(withOverride.ok).toBe(true);
    if (!withOverride.ok) return;
    expect(withOverride.value.launch.model_id).toBe("mars-apex");
    expect(withOverride.value.launch.view).toEqual({
      preset: "focus",
      adapt: false,
    });
    expect(withOverride.value.snapshot.model).toBe("mars-apex");

    const empty = resolveRoverLaunch(defaultRoverConfig(), "scribe", {
      modelOverride: "   ",
    });
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.value.launch.model_id).toBe("mars-comet");

    const tooLong = resolveRoverLaunch(defaultRoverConfig(), "scribe", {
      modelOverride: "m".repeat(81),
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toBe("Model override is too long.");
  });

  test("unknown Rover id and invalid config fail with fixed errors", () => {
    const unknown = resolveRoverLaunch(defaultRoverConfig(), "ghost-bot");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toBe("Unknown Rover.");

    const invalid = resolveRoverLaunch(
      { schema_version: 1, rovers: [customRover({ id: "BAD" })] },
      "BAD",
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok)
      expect(invalid.error).toBe("Rover at index 0 has an invalid id.");
  });

  test("resolved snapshot is a deep clone, not a view into the config", () => {
    const config = defaultRoverConfig();
    const result = resolveRoverLaunch(config, "ember");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    result.value.snapshot.view.preset = "board";
    result.value.snapshot.approvals.write = false;
    expect(config.rovers[0]?.view.preset).toBe("chat");
    expect(config.rovers[0]?.approvals.write).toBe(true);
  });
});

describe("Outpost records and Rover snapshots", () => {
  test("a new Outpost gets its Rover's defaults (Fixer; Scout read only)", () => {
    const config = defaultRoverConfig();
    const fixer = createOutpostRecord(config, "fixer", {
      outpost_id: "outpost-1",
      created_at: NOW,
      approvals: callerApprovals(),
    });
    expect(fixer.ok).toBe(true);
    if (!fixer.ok) return;
    expect(fixer.value.launch.model_id).toBe("mars-ember");
    expect(fixer.value.launch.effort).toBe("high");
    expect(fixer.value.launch.approvals).toEqual({
      read: true,
      write: true,
      execute: true,
    });
    expect(fixer.value.record.rover_snapshot.rover_id).toBe("fixer");
    expect(fixer.value.record.view_style).toEqual({
      preset: "chat",
      adapt: true,
    });

    const scout = createOutpostRecord(config, "scout", {
      outpost_id: "outpost-2",
      created_at: NOW,
    });
    expect(scout.ok).toBe(true);
    if (!scout.ok) return;
    expect(scout.value.launch.model_id).toBe("mars-comet");
    expect(scout.value.launch.approvals).toEqual({
      read: true,
      write: false,
      execute: false,
    });
  });

  test("createOutpostRecord rejects bad ids and timestamps", () => {
    const config = defaultRoverConfig();
    const badId = createOutpostRecord(config, "ember", {
      outpost_id: "",
      created_at: NOW,
    });
    expect(badId.ok).toBe(false);
    if (!badId.ok) expect(badId.error).toBe("Outpost id is invalid.");

    const badTime = createOutpostRecord(config, "ember", {
      outpost_id: "outpost-1",
      created_at: "yesterday",
    });
    expect(badTime.ok).toBe(false);
    if (!badTime.ok)
      expect(badTime.error).toBe("Outpost created_at is invalid.");
  });

  test("an existing Outpost keeps its snapshot after the Rover config changes", () => {
    const before = defaultRoverConfig();
    const created = createOutpostRecord(before, "ember", {
      outpost_id: "outpost-1",
      created_at: NOW,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const after = defaultRoverConfig();
    const ember = after.rovers.find((r) => r.id === "ember")!;
    ember.model = "mars-apex";
    ember.effort = "low";
    ember.approvals = { read: true, write: false, execute: false };
    ember.view = { preset: "board", adapt: false };

    const rebuilt = reconfigureOutpost(created.value.record, after);
    expect(rebuilt.ok).toBe(true);
    if (!rebuilt.ok) return;
    expect(rebuilt.value.record).toEqual(created.value.record);
    expect(rebuilt.value.launch).toEqual({
      model_id: "mars-ember",
      approvals: { read: true, write: true, execute: true },
      effort: "standard",
      view: { preset: "chat", adapt: true },
    });

    // A new Outpost created after the change uses the new defaults.
    const fresh = createOutpostRecord(after, "ember", {
      outpost_id: "outpost-2",
      created_at: NOW,
    });
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.value.launch.model_id).toBe("mars-apex");
    expect(fresh.value.launch.effort).toBe("low");
    expect(fresh.value.launch.approvals).toEqual({
      read: true,
      write: false,
      execute: false,
    });
    expect(fresh.value.record.view_style).toEqual({
      preset: "board",
      adapt: false,
    });
  });

  test("stored snapshots are clamped again against a stricter caller", () => {
    const created = createOutpostRecord(defaultRoverConfig(), "fixer", {
      outpost_id: "outpost-1",
      created_at: NOW,
    });
    if (!created.ok) throw new Error("fixture failed");
    const launch = roverLaunchOptions(created.value.record.rover_snapshot, {
      execute: false,
      read: true,
    });
    expect(launch.approvals).toEqual({
      read: true,
      write: true,
      execute: false,
    });
    expect(launch.model_id).toBe("mars-ember");
    expect(launch.effort).toBe("high");
  });

  test("parseOutpostRecord round trips and rejects tampered snapshots", () => {
    const created = createOutpostRecord(defaultRoverConfig(), "scribe", {
      outpost_id: "outpost-1",
      created_at: NOW,
    });
    if (!created.ok) throw new Error("fixture failed");
    const json = JSON.parse(JSON.stringify(created.value.record)) as unknown;
    const parsed = parseOutpostRecord(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual(created.value.record);

    const tampered = JSON.parse(JSON.stringify(created.value.record));
    tampered.rover_snapshot.approvals.execute = true;
    // Structural validity is not the same as policy: the snapshot still has to
    // pass the grant clamp when it is used.
    const enabled = parseOutpostRecord(tampered);
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    const launch = roverLaunchOptions(enabled.value.rover_snapshot);
    expect(launch.approvals.execute).toBe(false);

    const structural = JSON.parse(JSON.stringify(created.value.record));
    structural.rover_snapshot.surprise = "x";
    const bad = parseOutpostRecord(structural);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe("Outpost record is invalid.");

    const wrongVersion = JSON.parse(JSON.stringify(created.value.record));
    wrongVersion.schema_version = 2;
    expect(parseOutpostRecord(wrongVersion).ok).toBe(false);

    const missingSnap = { ...created.value.record };
    delete (missingSnap as { rover_snapshot?: unknown }).rover_snapshot;
    expect(parseOutpostRecord(missingSnap).ok).toBe(false);
  });

  test("reconfigureOutpost rejects an invalid record", () => {
    const result = reconfigureOutpost(
      { schema_version: 2 } as unknown as Parameters<
        typeof reconfigureOutpost
      >[0],
      defaultRoverConfig(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("Outpost record is invalid.");
  });
});

describe("host launch mapping", () => {
  test("maps to tasks.create and tasks.start wire fields only", () => {
    const created = createOutpostRecord(defaultRoverConfig(), "fixer", {
      outpost_id: "outpost-1",
      created_at: NOW,
    });
    if (!created.ok) throw new Error("fixture failed");
    const launch = created.value.launch;
    const create = mapToHostCreateParams(launch, { task_id: "task-1" });
    expect(create).toEqual({
      task: { task_id: "task-1" },
      model_id: "mars-ember",
    });
    expect(Object.keys(create).sort()).toEqual(["model_id", "task"]);

    const start = mapToHostStartParams(launch, "task-1", 0);
    expect(start).toEqual({
      task_id: "task-1",
      expected_revision: 0,
      approvals: { read: true, write: true, execute: true },
      model_id: "mars-ember",
    });
    // Effort and view have no wire field in the frozen protocol.
    expect("effort" in start).toBe(false);
    expect("view" in start).toBe(false);

    start.approvals.write = false;
    expect(launch.approvals.write).toBe(true);
  });

  test("callerApprovals fills omitted values and keeps explicit ones", () => {
    expect(callerApprovals()).toEqual({
      read: true,
      write: true,
      execute: true,
    });
    expect(callerApprovals({ execute: false })).toEqual({
      read: true,
      write: true,
      execute: false,
    });
  });
});
