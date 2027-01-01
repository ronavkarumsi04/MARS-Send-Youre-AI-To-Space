import { expect, test } from "bun:test";
import type { EventEnvelope, Task } from "@mars/contracts";
import {
  DRONE_NAME_FALLBACK,
  type DroneView,
  droneName,
  droneProgress,
  droneStatusLabel,
  droneTreeView,
  isActiveDrone,
  mapTaskStatus,
  normalizeBrief,
  parentOutpostOf,
  projectDroneTree,
  projectDroneTreeFromSource,
  STOP_FAILED_MESSAGE,
  STOP_INACTIVE_MESSAGE,
  stopAllDrones,
  stopDrone,
  UNKNOWN_DRONE_MESSAGE,
} from "./drone-tree";

const scope = { owner_id: "owner", project_id: "project" };

function task(taskId: string, overrides: Partial<Task> = {}): Task {
  return {
    schema_version: 1,
    task_id: taskId,
    session_id: taskId,
    scope,
    revision: 0,
    request: "Do the delegated work",
    acceptance_criteria: ["Work is done"],
    budget: {
      max_tokens: 10_000,
      max_usd: 0,
      max_duration_ms: 10_000,
      max_depth: 1,
      max_concurrency: 1,
    },
    status: "running",
    specialist_revision: null,
    artifacts: [],
    ...overrides,
  };
}

function event(
  taskId: string,
  eventType: EventEnvelope["event_type"],
  occurredAt: string,
): EventEnvelope {
  return {
    schema_version: 1,
    event_id: `ev-${taskId}-${occurredAt}`,
    scope,
    session_id: "parent-session",
    task_id: taskId,
    occurred_at: occurredAt,
    event_type: eventType,
    parent_event_id: null,
    run_id: "run",
    producer: "fixture",
    versions: [{ component: "fixture", revision: "1" }],
    payload: {
      artifact_id: "artifact",
      sha256: "a".repeat(64),
      media_type: "text/plain",
      byte_length: 0,
    },
    source_event_ids: [],
    access: "private",
  };
}

const OUTPOST = "task-1";
const childId = (agent: string) => `${OUTPOST}.child.${agent}`;

test("empty child list gives an empty tree", () => {
  expect(projectDroneTree(OUTPOST, [])).toEqual([]);
  expect(projectDroneTree("", [task(childId("a"))])).toEqual([]);
});

test("projects running, done, failed and cancelled children with real fields", () => {
  const children: Task[] = [
    task(childId("run"), {
      status: "running",
      request: "Run the unit tests and report what fails",
      requested_model_id: "mars-ember",
      updated_at: "2026-12-01T10:00:05.000Z",
    }),
    task(childId("done"), {
      status: "completed",
      request: "Write the Outpost summary",
      title: "Docs helper",
      updated_at: "2026-12-01T10:00:09.000Z",
    }),
    task(childId("fail"), {
      status: "failed",
      request: "Try the flaky upload check",
      updated_at: "2026-12-01T10:00:07.000Z",
    }),
    task(childId("stop"), {
      status: "cancelled",
      request: "Stop after the first pass",
      updated_at: "2026-12-01T10:00:03.000Z",
    }),
  ];
  const eventsByTask = new Map<string, EventEnvelope[]>([
    [
      childId("run"),
      [
        event(childId("run"), "task.created", "2026-12-01T10:00:01.000Z"),
        event(childId("run"), "execution.observed", "2026-12-01T10:00:04.000Z"),
      ],
    ],
  ]);
  const drones = projectDroneTree(OUTPOST, children, eventsByTask);
  expect(drones).toHaveLength(4);
  const byId = new Map(drones.map((drone) => [drone.drone_id, drone]));
  expect(byId.get(childId("run"))).toMatchObject({
    outpost_id: OUTPOST,
    child_task_id: childId("run"),
    brief: "Run the unit tests and report what fails",
    model: "mars-ember",
    status: "running",
    progress: "Working",
    started_at: "2026-12-01T10:00:01.000Z",
    updated_at: "2026-12-01T10:00:04.000Z",
  });
  expect(byId.get(childId("done"))).toMatchObject({
    name: "Docs helper",
    status: "done",
    progress: "Done",
    updated_at: "2026-12-01T10:00:09.000Z",
  });
  expect(byId.get(childId("fail"))?.status).toBe("failed");
  expect(byId.get(childId("stop"))?.status).toBe("stopped");
  // A child whose session differs from the task keeps the separate session id.
  expect(byId.get(childId("done"))?.child_session_id).toBeUndefined();
});

test("maps every host task status to one Drone status", () => {
  const expected: Array<[Task["status"], string]> = [
    ["pending", "waiting"],
    ["running", "running"],
    ["paused", "waiting"],
    ["completed", "done"],
    ["failed", "failed"],
    ["cancelled", "stopped"],
  ];
  for (const [host, drone] of expected) {
    expect(mapTaskStatus(host)).toBe(drone as DroneView["status"]);
  }
  // All six host statuses are covered.
  expect(expected).toHaveLength(6);
  expect(isActiveDrone("running")).toBe(true);
  expect(isActiveDrone("waiting")).toBe(true);
  expect(isActiveDrone("done")).toBe(false);
  expect(isActiveDrone("failed")).toBe(false);
  expect(isActiveDrone("stopped")).toBe(false);
});

test("children of another Outpost are excluded", () => {
  const children: Task[] = [
    task(childId("mine")),
    task("task-2.child.other"),
    task("standalone"),
    task("x.task-1.child.lookalike"),
  ];
  const drones = projectDroneTree(OUTPOST, children);
  expect(drones.map((drone) => drone.drone_id)).toEqual([childId("mine")]);
});

test("deterministic order: started_at first, then drone id, for any input order", () => {
  const children: Task[] = [
    task(childId("b"), { updated_at: "2026-12-01T10:00:02.000Z" }),
    task(childId("a"), { updated_at: "2026-12-01T10:00:02.000Z" }),
    task(childId("c"), { updated_at: "2026-12-01T10:00:01.000Z" }),
  ];
  const forward = projectDroneTree(OUTPOST, children);
  const reversed = projectDroneTree(OUTPOST, [...children].reverse());
  expect(forward.map((d) => d.drone_id)).toEqual([
    childId("c"),
    childId("a"),
    childId("b"),
  ]);
  expect(reversed).toEqual(forward);
  expect(projectDroneTree(OUTPOST, children)).toEqual(forward);
});

test("brief is literal plain text: trimmed, bounded, never interpreted", () => {
  const raw =
    "  <b>Fix</b> the **parser** and `show <script>alert(1)</script>` safely  \n";
  const [drone] = projectDroneTree(OUTPOST, [
    task(childId("x"), { request: raw }),
  ]);
  expect(drone?.brief).toBe(
    "<b>Fix</b> the **parser** and `show <script>alert(1)</script>` safely",
  );
  const long = "word ".repeat(300).trim();
  const bounded = normalizeBrief(long);
  expect(Array.from(bounded).length).toBe(500);
  expect(bounded.endsWith("…")).toBe(true);
  expect(normalizeBrief("   ")).toBe("");
  // Unicode is cut on whole code points, never in the middle of a surrogate pair.
  const emoji = "😀".repeat(600);
  const cut = normalizeBrief(emoji);
  expect(Array.from(cut).length).toBe(500);
  expect(cut.endsWith("…")).toBe(true);
});

test("droneName uses the label first, then the first short words of the brief", () => {
  expect(
    droneName({
      task: task(childId("a"), { request: "one two three" }),
      label: "Reviewer",
    }),
  ).toBe("Reviewer");
  expect(
    droneName(
      task(childId("b"), {
        title: "Tests helper",
        request: "Run the unit tests",
      }),
    ),
  ).toBe("Tests helper");
  expect(
    droneName(
      task(childId("c"), {
        request: "Run the unit tests and report what fails today",
      }),
    ),
  ).toBe("Run the unit tests and report");
  expect(
    droneName(
      task(childId("d"), {
        request:
          "Supercalifragilisticexpialidocious-extra-long-single-token-name",
      }),
    ),
  ).toBe("Supercalifragilisticexpialidocious-extr…");
  expect(droneName(task(childId("e"), { request: "   " }))).toBe(
    DRONE_NAME_FALLBACK,
  );
  expect(droneName(task(childId("f"), { request: "   " }))).toBe("Drone");
});

test("progress comes from the latest event type or the status label, never a percent", () => {
  expect(droneProgress(undefined, "waiting")).toBe("Waiting");
  expect(droneProgress(undefined, "running")).toBe("Running");
  expect(droneProgress({ event_type: "execution.observed" }, "running")).toBe(
    "Working",
  );
  expect(droneProgress({ event_type: "tool.completed" }, "running")).toBe(
    "Tool finished",
  );
  expect(droneProgress({ event_type: "task.created" }, "waiting")).toBe(
    "Queued",
  );
  // Terminal statuses report the status, not an old running line.
  expect(droneProgress({ event_type: "execution.observed" }, "done")).toBe(
    "Done",
  );
  expect(droneProgress({ event_type: "execution.observed" }, "failed")).toBe(
    "Failed",
  );
  expect(droneProgress({ event_type: "execution.observed" }, "stopped")).toBe(
    "Stopped",
  );
  for (const status of [
    "running",
    "waiting",
    "done",
    "failed",
    "stopped",
  ] as const) {
    expect(droneProgress(undefined, status)).not.toContain("%");
    expect(droneStatusLabel(status).length).toBeGreaterThan(0);
  }
});

test("latest event by occurred_at wins even when events arrive out of order", () => {
  const id = childId("late");
  const events = [
    event(id, "tool.completed", "2026-12-01T10:00:08.000Z"),
    event(id, "task.created", "2026-12-01T10:00:01.000Z"),
    event(id, "execution.observed", "2026-12-01T10:00:05.000Z"),
  ];
  const [drone] = projectDroneTree(
    OUTPOST,
    [task(id, { status: "running" })],
    new Map([[id, events]]),
  );
  expect(drone?.progress).toBe("Tool finished");
  expect(drone?.started_at).toBe("2026-12-01T10:00:01.000Z");
  expect(drone?.updated_at).toBe("2026-12-01T10:00:08.000Z");
});

test("a child with no events is still listed with a status progress line", () => {
  const [drone] = projectDroneTree(OUTPOST, [
    task(childId("quiet"), { status: "pending", request: "Wait for approval" }),
  ]);
  expect(drone).toMatchObject({
    status: "waiting",
    progress: "Waiting",
    brief: "Wait for approval",
    started_at: "",
    updated_at: "",
  });
});

test("source records can carry an explicit parent link, prompt, label and start time", () => {
  const bot = task("bot-session-9", {
    status: "running",
    request: "internal request text",
    title: "Release notes helper",
    session_id: "bot-session-9",
  });
  const drones = projectDroneTreeFromSource({
    outpostTaskId: OUTPOST,
    children: [
      {
        task: bot,
        parentTaskId: OUTPOST,
        prompt: "Shorten the release notes to five bullets",
        startedAt: "2026-12-01T09:00:00.000Z",
      },
      { task: task("orphan-bot", { status: "running" }) },
    ],
  });
  expect(drones).toHaveLength(1);
  expect(drones[0]).toMatchObject({
    drone_id: "bot-session-9",
    outpost_id: OUTPOST,
    child_task_id: "bot-session-9",
    name: "Release notes helper",
    brief: "Shorten the release notes to five bullets",
    started_at: "2026-12-01T09:00:00.000Z",
  });
  expect(parentOutpostOf({ task: bot, parentTaskId: OUTPOST })).toBe(OUTPOST);
  expect(parentOutpostOf({ task: bot })).toBeNull();
  expect(parentOutpostOf({ task: task(childId("n")) })).toBe(OUTPOST);
});

test("duplicate child ids are listed once", () => {
  const id = childId("dup");
  const drones = projectDroneTree(OUTPOST, [
    task(id, { request: "first" }),
    task(id, { request: "second" }),
  ]);
  expect(drones).toHaveLength(1);
  expect(drones[0]?.brief).toBe("first");
});

function drone(
  overrides: Partial<DroneView> & {
    drone_id: string;
    status: DroneView["status"];
  },
): DroneView {
  return {
    outpost_id: OUTPOST,
    child_task_id: `${OUTPOST}.child.${overrides.drone_id}`,
    name: overrides.drone_id,
    brief: "Brief",
    progress: "Running",
    started_at: "2026-12-01T10:00:00.000Z",
    updated_at: "2026-12-01T10:00:05.000Z",
    ...overrides,
  };
}

test("stopDrone calls the existing cancel path once with the exact child task id", async () => {
  const calls: string[] = [];
  const target = drone({ drone_id: "run", status: "running" });
  const result = await stopDrone(target, async (id) => {
    calls.push(id);
  });
  expect(calls).toEqual([`${OUTPOST}.child.run`]);
  expect(result).toEqual({
    drone_id: "run",
    ok: true,
    cancelled_task_id: `${OUTPOST}.child.run`,
  });
});

test("stopDrone does not call cancel for done, failed or stopped Drones", async () => {
  const calls: string[] = [];
  const cancel = async (id: string) => {
    calls.push(id);
  };
  for (const status of ["done", "failed", "stopped"] as const) {
    const result = await stopDrone(drone({ drone_id: status, status }), cancel);
    expect(result).toEqual({
      drone_id: status,
      ok: false,
      error: STOP_INACTIVE_MESSAGE,
    });
  }
  expect(calls).toEqual([]);
});

test("stopDrone cancels a waiting Drone too", async () => {
  const calls: string[] = [];
  const result = await stopDrone(
    drone({ drone_id: "wait", status: "waiting" }),
    async (id) => {
      calls.push(id);
    },
  );
  expect(result.ok).toBe(true);
  expect(calls).toHaveLength(1);
});

test("a failing cancel gives ok:false, a fixed message and no retry or leaked text", async () => {
  let calls = 0;
  const result = await stopDrone(
    drone({ drone_id: "run", status: "running" }),
    async () => {
      calls += 1;
      throw new Error("secret-token-abc123 host stack");
    },
  );
  expect(calls).toBe(1);
  expect(result.ok).toBe(false);
  expect(result.cancelled_task_id).toBeUndefined();
  expect(result.error).toBe(STOP_FAILED_MESSAGE);
  expect(result.error).not.toContain("secret-token");
  expect(result.error).not.toContain("stack");
});

test("stopAllDrones stops only active Drones of the target Outpost, one at a time", async () => {
  const calls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const cancel = async (id: string) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push(id);
    await Promise.resolve();
    inFlight -= 1;
  };
  const drones: DroneView[] = [
    drone({ drone_id: "run", status: "running" }),
    drone({ drone_id: "done", status: "done" }),
    drone({ drone_id: "wait", status: "waiting" }),
    drone({
      drone_id: "other",
      status: "running",
      outpost_id: "task-2",
      child_task_id: "task-2.child.other",
    }),
    drone({ drone_id: "broken", status: "failed" }),
  ];
  const results = await stopAllDrones(OUTPOST, drones, cancel);
  expect(calls).toEqual([`${OUTPOST}.child.run`, `${OUTPOST}.child.wait`]);
  expect(maxInFlight).toBe(1);
  expect(results).toEqual([
    { drone_id: "run", ok: true, cancelled_task_id: `${OUTPOST}.child.run` },
    { drone_id: "wait", ok: true, cancelled_task_id: `${OUTPOST}.child.wait` },
  ]);
});

test("droneTreeView exposes stop actions only when a cancel path is given", async () => {
  const children: Task[] = [
    task(childId("run"), { status: "running" }),
    task(childId("done"), { status: "completed" }),
  ];
  const readOnly = droneTreeView(OUTPOST, children);
  expect(readOnly.drones).toHaveLength(2);
  expect(readOnly.can_stop_all).toBe(true);
  expect(readOnly.stop).toBeUndefined();
  expect(readOnly.stopAll).toBeUndefined();

  const calls: string[] = [];
  const cancel = async (id: string) => {
    calls.push(id);
  };
  const active = droneTreeView(OUTPOST, children, undefined, cancel);
  expect(active.stop).toBeDefined();
  expect(active.stopAll).toBeDefined();
  const stopped = await active.stop?.(childId("run"));
  expect(stopped).toEqual({
    drone_id: childId("run"),
    ok: true,
    cancelled_task_id: childId("run"),
  });
  const inactive = await active.stop?.(childId("done"));
  expect(inactive?.ok).toBe(false);
  expect(inactive?.error).toBe(STOP_INACTIVE_MESSAGE);
  const unknown = await active.stop?.("missing");
  expect(unknown?.ok).toBe(false);
  expect(unknown?.error).toBe(UNKNOWN_DRONE_MESSAGE);
  expect(calls).toEqual([childId("run")]);

  const idle = droneTreeView(OUTPOST, [
    task(childId("done"), { status: "completed" }),
  ]);
  expect(idle.can_stop_all).toBe(false);
});

test("the same records always give the same tree", () => {
  const children: Task[] = [
    task(childId("a"), {
      status: "running",
      updated_at: "2026-12-01T10:00:02.000Z",
    }),
    task(childId("b"), {
      status: "completed",
      updated_at: "2026-12-01T10:00:01.000Z",
    }),
  ];
  const events = new Map<string, EventEnvelope[]>([
    [
      childId("a"),
      [event(childId("a"), "task.created", "2026-12-01T10:00:02.000Z")],
    ],
  ]);
  const one = projectDroneTree(OUTPOST, children, events);
  const two = projectDroneTree(OUTPOST, children, events);
  expect(one).toEqual(two);
  expect(JSON.stringify(one)).toBe(JSON.stringify(two));
});
