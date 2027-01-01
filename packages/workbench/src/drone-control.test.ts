import { describe, expect, test } from "bun:test";
import {
  DroneBudgetPool,
  type DroneCaps,
  planParallelDrones,
  promoteDroneToOutpost,
  startParallelDrones,
  validateDroneCaps,
} from "./drone-control";
import { defaultRoverConfig } from "./rovers";

const NOW = 1_760_000_000_000;
const NOW_ISO = new Date(NOW).toISOString();

function caps(overrides: Partial<DroneCaps> = {}): DroneCaps {
  return { max_tokens: 30, max_usd: 0.3, max_duration_ms: 4000, ...overrides };
}

function pool(
  overrides: Partial<ConstructorParameters<typeof DroneBudgetPool>[0]> = {},
) {
  return new DroneBudgetPool({
    max_tokens: 100,
    max_usd: 1,
    max_duration_ms: 10_000,
    now_ms: NOW,
    ...overrides,
  });
}

describe("Drone caps and shared budget pool", () => {
  test("validates caps strictly", () => {
    expect(validateDroneCaps(caps())).toEqual({ ok: true, value: caps() });
    expect(
      validateDroneCaps({ max_tokens: 0, max_usd: 1, max_duration_ms: 1 }),
    ).toEqual({
      ok: false,
      error: "Drone caps are invalid.",
    });
    expect(validateDroneCaps({ ...caps(), max_usd: Number.NaN })).toEqual({
      ok: false,
      error: "Drone caps are invalid.",
    });
    expect(validateDroneCaps({ ...caps(), extra: 1 })).toEqual({
      ok: false,
      error: "Drone caps are invalid.",
    });
    expect(validateDroneCaps(null)).toEqual({
      ok: false,
      error: "Drone caps are invalid.",
    });
  });

  test("rejects an invalid shared Outpost budget", () => {
    expect(() => pool({ max_tokens: 0 })).toThrow("Outpost budget is invalid.");
    expect(() => pool({ max_usd: -1 })).toThrow("Outpost budget is invalid.");
    expect(() => pool({ max_duration_ms: 0 })).toThrow(
      "Outpost budget is invalid.",
    );
    expect(() => pool({ now_ms: Number.NaN })).toThrow(
      "Outpost budget is invalid.",
    );
  });

  test("reserves, settles and cancels holds from one shared budget", () => {
    const shared = pool();
    expect(shared.remaining()).toEqual({ tokens: 100, usd: 1, ms: 10_000 });
    const hold = shared.reserve("d1", caps());
    expect(hold.ok).toBe(true);
    if (!hold.ok) return;
    expect(hold.value).toEqual({
      drone_id: "d1",
      max_tokens: 30,
      max_usd: 0.3,
      reserved_tokens: 30,
      reserved_usd: 0.3,
      deadline_ms: NOW + 4000,
    });
    expect(shared.remaining()).toEqual({ tokens: 70, usd: 0.7, ms: 10_000 });
    expect(shared.reserve("d1", caps())).toEqual({
      ok: false,
      error: "This Drone already holds budget.",
    });
    expect(shared.cancel("d1")).toBe(true);
    expect(shared.cancel("d1")).toBe(false);
    expect(shared.remaining().tokens).toBe(100);

    expect(shared.reserve("d1", caps()).ok).toBe(true);
    const settled = shared.settle("d1", { tokens: 10, usd: 0.1 });
    expect(settled.ok).toBe(true);
    if (settled.ok)
      expect(settled.value.remaining).toEqual({
        tokens: 90,
        usd: 0.9,
        ms: 10_000,
      });
    expect(shared.holds()).toEqual([]);
    expect(shared.settle("d1", { tokens: 0, usd: 0 })).toEqual({
      ok: false,
      error: "Unknown Drone budget hold.",
    });
    const timed = pool();
    expect(timed.reserve("d1", caps()).ok).toBe(true);
    const settledTimed = timed.settle(
      "d1",
      { tokens: 10, usd: 0.1 },
      NOW + 2000,
    );
    expect(settledTimed.ok).toBe(true);
    if (settledTimed.ok) {
      expect(settledTimed.value.remaining).toEqual({
        tokens: 90,
        usd: 0.9,
        ms: 8000,
      });
    }
  });

  test("expires holds at their deadline and validates parallel Base policy", () => {
    const shared = pool();
    expect(
      shared.reserve(
        "d1",
        caps({ max_tokens: 100, max_usd: 1, max_duration_ms: 1000 }),
        NOW,
      ).ok,
    ).toBe(true);
    expect(shared.reserve("d2", caps(), NOW)).toEqual({
      ok: false,
      error: "The shared Outpost budget is exhausted.",
    });
    expect(shared.remaining(NOW + 1000).tokens).toBe(100);
    expect(shared.reserve("d2", caps(), NOW + 1000).ok).toBe(true);
    expect(
      planParallelDrones(
        [{ drone_id: "d1", brief: "Work" }],
        [
          {
            base_id: "studio",
            name: "Studio",
            online: true,
            policy: "root" as never,
          },
        ],
      ),
    ).toEqual({ ok: false, error: "A Base choice is invalid." });
    expect(
      planParallelDrones(
        [{ drone_id: "d1", brief: "Work" }],
        [{ base_id: "studio", name: "Studio", online: true, policy: "full" }],
      ).ok,
    ).toBe(true);
    expect(startParallelDrones(null as never)).toEqual({
      ok: false,
      error: "Parallel Drone input is invalid.",
    });
  });

  test("refuses a hold that does not fit and never undercounts spend", () => {
    const shared = pool();
    expect(shared.reserve("d1", caps({ max_tokens: 80 })).ok).toBe(true);
    expect(shared.reserve("d2", caps({ max_tokens: 30 }))).toEqual({
      ok: false,
      error: "The shared Outpost budget is exhausted.",
    });
    expect(shared.holds().map((h) => h.drone_id)).toEqual(["d1"]);

    const small = pool();
    expect(small.reserve("d1", caps({ max_tokens: 20, max_usd: 0.2 })).ok).toBe(
      true,
    );
    const settled = small.settle("d1", { tokens: 50, usd: 0.5 });
    expect(settled.ok).toBe(true);
    if (settled.ok) {
      expect(settled.value.remaining.tokens).toBe(50);
      expect(settled.value.remaining.usd).toBe(0.5);
    }
    expect(small.reserve("d2", caps({ max_tokens: 51, max_usd: 0.1 }))).toEqual(
      {
        ok: false,
        error: "The shared Outpost budget is exhausted.",
      },
    );
  });

  test("caps hold time by the Drone cap and the Outpost deadline", () => {
    const shared = pool();
    const hold = shared.reserve(
      "d1",
      caps({ max_duration_ms: 7000 }),
      NOW + 2000,
    );
    expect(hold.ok).toBe(true);
    if (hold.ok) expect(hold.value.deadline_ms).toBe(NOW + 9000);
    expect(shared.settle("d1", { tokens: -1, usd: 0 })).toEqual({
      ok: false,
      error: "Drone budget usage is invalid.",
    });
    expect(
      shared.reserve("d2", caps({ max_duration_ms: 8001 }), NOW + 2000),
    ).toEqual({ ok: false, error: "The shared Outpost budget is exhausted." });
    expect(shared.checkContinue("d1", NOW + 8999)).toEqual({
      ok: true,
      value: { deadline_ms: NOW + 9000, remaining_ms: 1 },
    });
    expect(shared.checkContinue("d1", NOW + 9000)).toEqual({
      ok: false,
      error: "This Drone reached its time cap.",
    });
    expect(shared.holds()).toEqual([]);
    expect(shared.remaining(NOW + 9000).tokens).toBe(100);
    expect(shared.reserve("d2", caps(), NOW + 10_000)).toEqual({
      ok: false,
      error: "The Outpost deadline has passed.",
    });
    expect(shared.reserve("bad id", caps())).toEqual({
      ok: false,
      error: "Drone id is invalid.",
    });
    expect(shared.checkContinue("missing", NOW)).toEqual({
      ok: false,
      error: "Unknown Drone budget hold.",
    });
    expect(shared.settle("d1", { tokens: 0, usd: 0 })).toEqual({
      ok: false,
      error: "Unknown Drone budget hold.",
    });
  });
});

describe("parallel Drones on Bases", () => {
  const bases = [
    { base_id: "studio", name: "Studio Mac", online: true },
    { base_id: "laptop", name: "Laptop", online: false },
    { base_id: "lab", name: "Lab PC", online: true },
  ];

  test("assigns two Drones to two distinct online Bases in input order", () => {
    const drones = [
      { drone_id: "d1", brief: "Run the tests." },
      { drone_id: "d2", brief: "Write the summary." },
    ];
    expect(planParallelDrones(drones, bases)).toEqual({
      ok: true,
      value: {
        assignments: [
          {
            drone_id: "d1",
            brief: "Run the tests.",
            base_id: "studio",
            base_name: "Studio Mac",
          },
          {
            drone_id: "d2",
            brief: "Write the summary.",
            base_id: "lab",
            base_name: "Lab PC",
          },
        ],
      },
    });
    expect(
      planParallelDrones(
        [...drones, { drone_id: "d3", brief: "Third." }],
        bases,
      ),
    ).toEqual({
      ok: false,
      error: "Not enough online Bases for parallel Drones.",
    });
  });

  test("rejects invalid, duplicate and empty parallel input", () => {
    expect(planParallelDrones([], bases)).toEqual({
      ok: false,
      error: "At least one Drone is required.",
    });
    expect(
      planParallelDrones(
        [
          { drone_id: "d1", brief: "A" },
          { drone_id: "d1", brief: "B" },
        ],
        bases,
      ),
    ).toEqual({ ok: false, error: "Parallel Drone ids must be unique." });
    expect(planParallelDrones([{ drone_id: "d1", brief: " " }], bases)).toEqual(
      { ok: false, error: "A parallel Drone brief is invalid." },
    );
    expect(
      planParallelDrones(
        [{ drone_id: "d1", brief: "A" }],
        [
          { base_id: "b", name: "B", online: false },
          { base_id: "b", name: "B2", online: true },
        ],
      ),
    ).toEqual({ ok: false, error: "Base ids must be unique." });
    expect(
      planParallelDrones(
        [{ drone_id: "d1", brief: "A" }],
        [{ base_id: "b", name: " ", online: true }],
      ),
    ).toEqual({ ok: false, error: "A Base choice is invalid." });
    expect(
      planParallelDrones(
        Array.from({ length: 17 }, (_, i) => ({
          drone_id: `d${i}`,
          brief: "Work",
        })),
        bases,
      ),
    ).toEqual({ ok: false, error: "Too many parallel Drones." });
  });

  test("reserves budget for every Drone atomically", () => {
    const drones = [
      { drone_id: "d1", brief: "Run tests." },
      { drone_id: "d2", brief: "Write notes." },
    ];
    const shared = pool({ max_tokens: 100, max_usd: 1 });
    const tooBig = startParallelDrones({
      pool: shared,
      drones,
      bases,
      caps: caps({ max_tokens: 60, max_usd: 0.6 }),
    });
    expect(tooBig).toEqual({
      ok: false,
      error: "The shared Outpost budget is exhausted.",
    });
    expect(shared.holds()).toEqual([]);
    expect(shared.remaining().tokens).toBe(100);

    const started = startParallelDrones({
      pool: shared,
      drones,
      bases,
      caps: caps({ max_tokens: 40, max_usd: 0.4 }),
    });
    expect(started.ok).toBe(true);
    if (started.ok) {
      expect(started.value.assignments.map((a) => a.base_id)).toEqual([
        "studio",
        "lab",
      ]);
      expect(started.value.holds.map((h) => h.drone_id)).toEqual(["d1", "d2"]);
      expect(shared.remaining().tokens).toBe(20);
      expect(shared.remaining().usd).toBe(0.2);
    }
  });
});

describe("promote a Drone to an Outpost", () => {
  test("creates a new Outpost with the target Rover defaults and brief", () => {
    const result = promoteDroneToOutpost({
      drone: {
        drone_id: "d1",
        outpost_id: "c1",
        brief: "  Check the   release notes. ",
      },
      config: defaultRoverConfig(),
      rover_id: "scout",
      new_outpost_id: "c9",
      created_at: NOW_ISO,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.source_drone_id).toBe("d1");
    expect(result.value.parent_outpost_id).toBe("c1");
    expect(result.value.request).toBe(
      "Promoted Drone brief: Check the release notes.",
    );
    expect(result.value.record.rover_snapshot.rover_id).toBe("scout");
    expect(result.value.launch.approvals).toEqual({
      read: true,
      write: false,
      execute: false,
    });
    expect(result.value.record.outpost_id).toBe("c9");
  });

  test("rejects invalid promotion input", () => {
    const config = defaultRoverConfig();
    const base = {
      drone: { drone_id: "d1", outpost_id: "c1", brief: "Work." },
      config,
      rover_id: "scout",
      new_outpost_id: "c9",
      created_at: NOW_ISO,
    };
    expect(promoteDroneToOutpost(null as never)).toEqual({
      ok: false,
      error: "Promotion input is invalid.",
    });
    expect(
      promoteDroneToOutpost({
        ...base,
        drone: { ...base.drone, drone_id: "" },
      }),
    ).toEqual({ ok: false, error: "Drone id is invalid." });
    expect(promoteDroneToOutpost({ ...base, new_outpost_id: "" })).toEqual({
      ok: false,
      error: "Outpost id is invalid.",
    });
    expect(
      promoteDroneToOutpost({
        ...base,
        drone: { ...base.drone, brief: " " },
      }),
    ).toEqual({
      ok: false,
      error: "Drone brief must be 1 to 500 characters.",
    });
    expect(
      promoteDroneToOutpost({
        ...base,
        drone: { ...base.drone, brief: "x".repeat(501) },
      }),
    ).toEqual({
      ok: false,
      error: "Drone brief must be 1 to 500 characters.",
    });
    expect(promoteDroneToOutpost({ ...base, rover_id: "nobody" })).toEqual({
      ok: false,
      error: "Unknown Rover.",
    });
    expect(
      promoteDroneToOutpost({ ...base, created_at: "not-a-date" }),
    ).toEqual({ ok: false, error: "Outpost created_at is invalid." });
    const baseWithoutDate = {
      drone: base.drone,
      config,
      rover_id: "scout",
      new_outpost_id: "c9",
    };
    expect(promoteDroneToOutpost({ ...baseWithoutDate, now_ms: 1e20 })).toEqual(
      { ok: false, error: "Time is invalid." },
    );
    expect(
      promoteDroneToOutpost({
        ...baseWithoutDate,
        now_ms: NOW,
      }),
    ).toMatchObject({
      ok: true,
      value: { record: { created_at: NOW_ISO } },
    });
  });
});
