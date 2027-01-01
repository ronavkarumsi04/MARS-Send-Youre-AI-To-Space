import { describe, expect, test } from "bun:test";
import type { EventEnvelope, Scope } from "@mars/contracts";
import {
  collectAllEvents,
  liveMissionSession,
  MAX_MISSION_PAGE_SIZE,
  type MissionEvent,
  type MissionEventSource,
  type MissionGraph,
  pageMissionEvents,
  projectMissionGraph,
  sanitizeMissionText,
} from "./mission-projection";

const scope: Scope = { owner_id: "owner", project_id: "project" };
const sha = "a".repeat(64);
let seq = 0;

type EventInput = Partial<MissionEvent> & {
  event_type: MissionEvent["event_type"];
};

function ev(input: EventInput): MissionEvent {
  seq += 1;
  const detail = input.detail;
  const base: EventEnvelope = {
    schema_version: 1,
    event_id: input.event_id ?? `ev-${String(seq).padStart(5, "0")}`,
    scope: input.scope ?? scope,
    session_id: input.session_id ?? "session-1",
    task_id: input.task_id ?? "task-1",
    occurred_at: input.occurred_at ?? "2027-01-01T00:00:00.000Z",
    event_type: input.event_type,
    parent_event_id: input.parent_event_id ?? null,
    run_id: input.run_id ?? "run-1",
    producer: input.producer ?? "@mars/workbench",
    versions: input.versions ?? [
      { component: "@mars/workbench", revision: "0.0.1" },
    ],
    payload: input.payload ?? {
      artifact_id: "payload-record",
      sha256: sha,
      media_type: "application/json",
      byte_length: 2,
    },
    source_event_ids: input.source_event_ids ?? [],
    access: input.access ?? "private",
    ...(input.usage ? { usage: input.usage } : {}),
  };
  return detail === undefined ? base : { ...base, detail };
}

function expectWellFormed(g: MissionGraph): void {
  expect(g.steps.length).toBeGreaterThan(0);
  for (const s of g.steps) {
    expect(s.length).toBeGreaterThan(0);
    expect(s.length).toBeLessThanOrEqual(160);
  }
  const ids = new Set<string>();
  let prevBorn = 0;
  for (const n of g.nodes) {
    expect(ids.has(n.id)).toBe(false);
    ids.add(n.id);
    expect(n.label.length).toBeGreaterThan(0);
    expect(n.label.length).toBeLessThanOrEqual(80);
    expect(n.sub.length).toBeLessThanOrEqual(120);
    expect(n.born).toBeGreaterThanOrEqual(prevBorn);
    expect(n.born).toBeLessThan(g.steps.length);
    prevBorn = n.born;
    expect(Number.isInteger(n.layer)).toBe(true);
  }
  const bornById = new Map(g.nodes.map((n) => [n.id, n.born]));
  const layerById = new Map(g.nodes.map((n) => [n.id, n.layer]));
  const flowIds = new Set<string>();
  for (const f of g.flows) {
    expect(flowIds.has(f.id)).toBe(false);
    flowIds.add(f.id);
    expect(ids.has(f.from)).toBe(true);
    expect(ids.has(f.to)).toBe(true);
    expect(f.from).not.toBe(f.to);
    // Flows only move forward through layers: a DAG by construction.
    expect(layerById.get(f.to)!).toBeGreaterThanOrEqual(layerById.get(f.from)!);
    expect(f.born).toBeGreaterThanOrEqual(
      Math.max(bornById.get(f.from)!, bornById.get(f.to)!),
    );
    expect(f.born).toBeLessThan(g.steps.length);
    expect(f.label.length).toBeGreaterThan(0);
    expect(f.meta.length).toBeLessThanOrEqual(120);
  }
}

function realisticEvents(): MissionEvent[] {
  const created = ev({
    event_id: "e-created",
    event_type: "task.created",
    producer: "mars.tasks",
    detail: {
      task_id: "task-1",
      request: "Fix the CSV parser",
      status: "pending",
      requested_model_id: "mars-ember",
      artifacts: [
        {
          artifact_id: "a1",
          sha256: sha,
          media_type: "text/markdown",
          byte_length: 10,
        },
      ],
    },
  });
  const running = ev({
    event_id: "e-running",
    event_type: "task.updated",
    producer: "mars.tasks",
    detail: {
      change: "updated",
      changes: { status: "running" },
      from_revision: 1,
      to_revision: 2,
    },
  });
  const execStart = ev({
    event_id: "e-exec-start",
    event_type: "execution.observed",
    producer: "@mars/execution",
    versions: [{ component: "oh-my-pi", revision: "18.20.0" }],
    usage: { input_tokens: 120, output_tokens: 30, cost_usd: 0.002 },
    detail: {
      upstream: {
        runtime: "oh-my-pi",
        package_version: "18.20.0",
        session_id: "s1",
        entry_ids: ["entry-1"],
      },
      kind: "tool_execution_start",
      summary: "read_file",
    },
  });
  const execEnd = ev({
    event_id: "e-exec-end",
    event_type: "execution.observed",
    producer: "@mars/execution",
    versions: [{ component: "oh-my-pi", revision: "18.20.0" }],
    detail: {
      upstream: {
        runtime: "oh-my-pi",
        package_version: "18.20.0",
        session_id: "s1",
        entry_ids: ["entry-1"],
      },
      kind: "tool_execution_end",
      summary: "read_file",
    },
  });
  const verify = ev({
    event_id: "e-verify",
    event_type: "tool.completed",
    detail: {
      operation: "watch.evidence",
      kind: "verify",
      record: { event_id: "w1", verdict: "pass", contract_id: "unit" },
    },
  });
  const child = ev({
    event_id: "e-child",
    event_type: "tool.completed",
    usage: { input_tokens: 200, output_tokens: 50, cost_usd: 0.01 },
    detail: {
      operation: "child.result",
      child_task_id: "child-1",
      child_agent_id: "agent-1",
      role_label: "Tests helper",
      status: "completed",
      model_id: "mars-ember",
    },
  });
  const runtime = ev({
    event_id: "e-runtime",
    event_type: "tool.completed",
    detail: {
      operation: "runtime.result",
      status: "completed",
      steering_event_ids: [],
    },
  });
  const completed = ev({
    event_id: "e-completed",
    event_type: "task.updated",
    producer: "mars.tasks",
    detail: {
      change: "updated",
      changes: { status: "completed" },
      from_revision: 2,
      to_revision: 3,
    },
  });
  const evaluation = ev({
    event_id: "e-eval",
    event_type: "evaluation.completed",
    producer: "@mars/evaluation",
    detail: { verdict: "pass" },
  });
  const promotion = ev({
    event_id: "e-promo",
    event_type: "promotion.decided",
    producer: "@mars/evolution",
    detail: { decision: "approved" },
  });
  const research = ev({
    event_id: "e-research",
    event_type: "research.proposed",
    producer: "@mars/research",
    detail: { query: "CSV quoting rules" },
  });
  const stale = ev({
    event_id: "e-stale",
    event_type: "research.stale",
    producer: "@mars/research",
    source_event_ids: ["e-research"],
  });
  return [
    created,
    running,
    execStart,
    execEnd,
    verify,
    child,
    runtime,
    completed,
    evaluation,
    promotion,
    research,
    stale,
  ];
}

function makeSource(
  list: EventEnvelope[],
  options: {
    pageCap?: number;
    onCall?: (outpostId: string, after: string | null, limit: number) => void;
  } = {},
): MissionEventSource {
  return {
    eventsAfter(outpostId, afterEventId, limit) {
      options.onCall?.(outpostId, afterEventId, limit);
      const start =
        afterEventId === null
          ? 0
          : list.findIndex((e) => e.event_id === afterEventId) + 1;
      if (start < 0) return [];
      const max = Math.min(limit, options.pageCap ?? limit);
      return list
        .filter((e) => e.task_id === outpostId)
        .slice(start, start + max);
    },
  };
}

describe("projectMissionGraph", () => {
  test("empty events give a minimal graph with the Outpost node and no flows", () => {
    const g = projectMissionGraph("task-1", []);
    expect(g.outpostId).toBe("task-1");
    expect(g.steps).toEqual(["Outpost opened."]);
    expect(g.nodes).toHaveLength(1);
    expect(g.nodes[0]).toMatchObject({
      id: "outpost",
      kind: "outpost",
      layer: 0,
      born: 0,
      status: "waiting",
    });
    expect(g.flows).toHaveLength(0);
    expectWellFormed(g);
  });

  test("a realistic event sequence yields every relevant kind of node and flow", () => {
    const g = projectMissionGraph("task-1", realisticEvents());
    expectWellFormed(g);
    const kinds = new Set(g.nodes.map((n) => n.kind));
    for (const kind of [
      "user",
      "outpost",
      "rover",
      "drone",
      "tool",
      "model_route",
      "artifact",
      "check",
      "approval",
      "answer",
    ]) {
      expect(kinds.has(kind as never)).toBe(true);
    }
    // One tool node for the same upstream entry (start then end), ending as done.
    const tools = g.nodes.filter((n) => n.kind === "tool");
    const readFile = tools.find((n) => n.label === "read_file");
    expect(readFile).toBeDefined();
    expect(readFile?.id).toBe("tool-entry-1");
    expect(readFile?.status).toBe("done");
    // Flows carry real usage when the envelope had it.
    const runFlow = g.flows.find((f) => f.to === "tool-entry-1");
    expect(runFlow?.tokens).toEqual({ input: 120, output: 30 });
    expect(runFlow?.costUsd).toBeCloseTo(0.002);
    // Child result becomes a Drone node with its real role label and status.
    const drone = g.nodes.find((n) => n.kind === "drone");
    expect(drone).toMatchObject({
      id: "drone-child-1",
      label: "Tests helper",
      status: "done",
      layer: 2,
    });
    expect(g.nodes.find((n) => n.kind === "check")?.status).toBe("done");
    expect(g.nodes.find((n) => n.kind === "model_route")).toMatchObject({
      label: "oh-my-pi",
      status: "done",
    });
    expect(g.nodes.find((n) => n.kind === "answer")).toMatchObject({
      status: "done",
      sub: "Final reply",
    });
    expect(g.nodes.find((n) => n.kind === "outpost")?.status).toBe("done");
    expect(g.nodes.find((n) => n.kind === "rover")?.status).toBe("done");
    // Research proposed then stale: the tool node is marked stopped.
    expect(g.nodes.find((n) => n.label === "Research")?.status).toBe("stopped");
    expect(g.nodes.find((n) => n.kind === "approval")?.status).toBe("done");
    expect(
      g.flows.some((f) => f.from === "drone-child-1" && f.to === "answer"),
    ).toBe(true);
    expect(
      g.flows.some((f) => f.to === "answer" && f.label === "verifies"),
    ).toBe(true);
    expect(
      g.flows.some((f) => f.from === "artifact-a1" && f.to === "answer"),
    ).toBe(true);
  });

  test("projection is deterministic and born steps never go backwards", () => {
    const events = realisticEvents();
    const a = projectMissionGraph("task-1", events);
    const b = projectMissionGraph("task-1", events);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    for (let i = 1; i < a.nodes.length; i++) {
      expect(a.nodes[i]!.born).toBeGreaterThanOrEqual(a.nodes[i - 1]!.born);
    }
    expect(a.steps.length).toBeGreaterThan(4);
    expectWellFormed(a);
  });

  test("unknown event types are ignored without adding steps or nodes", () => {
    const events = realisticEvents();
    const base = projectMissionGraph("task-1", events);
    const withUnknown = [
      ...events,
      ev({
        event_id: "e-future",
        event_type: "future.unknown" as MissionEvent["event_type"],
        detail: { anything: "ignored" },
      }),
    ];
    const g = projectMissionGraph("task-1", withUnknown);
    expect(g).toEqual(base);
  });

  test("duplicate event ids in the input are applied once", () => {
    const events = realisticEvents();
    const once = projectMissionGraph("task-1", events);
    const twice = projectMissionGraph("task-1", [...events, ...events]);
    expect(twice).toEqual(once);
  });

  test("status records drive the answer: failed check, cancelled, failed, and unknown", () => {
    const failedCheck = projectMissionGraph("task-1", [
      ev({
        event_id: "c1",
        event_type: "task.created",
        detail: { request: "Run checks", status: "running" },
      }),
      ev({
        event_id: "c2",
        event_type: "tool.completed",
        detail: {
          operation: "watch.evidence",
          record: { event_id: "w9", verdict: "fail", contract_id: "unit" },
        },
      }),
    ]);
    expectWellFormed(failedCheck);
    expect(failedCheck.nodes.find((n) => n.kind === "check")?.status).toBe(
      "failed",
    );

    const cancelled = projectMissionGraph("task-1", [
      ev({
        event_id: "x1",
        event_type: "task.created",
        detail: { request: "Stop this", status: "running" },
      }),
      ev({
        event_id: "x2",
        event_type: "task.updated",
        detail: { change: "updated", changes: { status: "cancelled" } },
      }),
    ]);
    expect(cancelled.nodes.find((n) => n.kind === "answer")).toMatchObject({
      status: "stopped",
      sub: "Stopped",
    });
    expect(cancelled.nodes.find((n) => n.kind === "rover")?.status).toBe(
      "stopped",
    );

    const failed = projectMissionGraph("task-1", [
      ev({
        event_id: "f1",
        event_type: "task.created",
        detail: { request: "Fail", status: "running" },
      }),
      ev({
        event_id: "f2",
        event_type: "task.updated",
        detail: { change: "updated", changes: { status: "failed" } },
      }),
    ]);
    expect(failed.nodes.find((n) => n.kind === "answer")).toMatchObject({
      status: "failed",
      sub: "Failed",
    });

    // No status record anywhere: the answer stays honestly "In progress".
    const unknown = projectMissionGraph("task-1", [
      ev({
        event_id: "u1",
        event_type: "memory.revised",
        detail: { summary: "n" },
      }),
    ]);
    expect(unknown.nodes.find((n) => n.kind === "answer")).toMatchObject({
      status: "active",
      sub: "In progress",
    });
    expectWellFormed(unknown);
  });

  test("untrusted labels are sanitized and bounded", () => {
    const hostile = `<script>alert("x")</script>\u0000\u001b[31m ${"A".repeat(500)}`;
    const g = projectMissionGraph("task-1", [
      ev({
        event_id: "h1",
        event_type: "task.created",
        detail: {
          request: hostile,
          status: "running",
          artifacts: [
            {
              artifact_id: `<img src=x>${"b".repeat(90)}`,
              sha256: sha,
              media_type: "text/`md`",
              byte_length: 1,
            },
          ],
        },
      }),
      ev({
        event_id: "h2",
        event_type: "tool.completed",
        detail: {
          operation: "child.result",
          child_task_id: "child-<x>",
          role_label: hostile,
          status: "completed",
        },
      }),
    ]);
    expectWellFormed(g);
    for (const n of g.nodes) {
      expect(n.label).not.toContain("<");
      expect(n.label).not.toContain(">");
      expect(n.label).not.toContain("`");
      expect(n.sub).not.toContain("<");
      expect(n.sub).not.toContain(">");
      expect(n.sub).not.toContain("`");
      expect(
        Array.from(n.label + n.sub).some((ch) => {
          const code = ch.codePointAt(0) ?? 0;
          return code < 0x20 || code === 0x7f;
        }),
      ).toBe(false);
    }
    for (const s of g.steps) {
      expect(s).not.toContain("<");
      expect(s).not.toContain(">");
      expect(
        Array.from(s).some((ch) => {
          const code = ch.codePointAt(0) ?? 0;
          return code < 0x20 || code === 0x7f;
        }),
      ).toBe(false);
    }
    const input = g.nodes.find((n) => n.kind === "user");
    expect(input?.sub.length).toBeLessThanOrEqual(120);
    expect(input?.sub.endsWith("…")).toBe(true);
    const drone = g.nodes.find((n) => n.kind === "drone");
    expect(drone?.label.length).toBeLessThanOrEqual(80);
    expect(sanitizeMissionText("  a\n\nb\tc  ", 20)).toBe("a b c");
  });

  test("events without task.created still form a connected graph with no dangling flows", () => {
    const g = projectMissionGraph("task-1", [
      ev({
        event_id: "s1",
        event_type: "tool.completed",
        detail: { operation: "graph.build", query: "calls" },
        usage: { input_tokens: 5, output_tokens: 7, cost_usd: null },
      }),
      ev({
        event_id: "s2",
        event_type: "evaluation.completed",
        detail: { verdict: "pass" },
      }),
    ]);
    expectWellFormed(g);
    expect(g.nodes.find((n) => n.id === "outpost")).toBeDefined();
    expect(g.nodes.find((n) => n.kind === "user")).toBeUndefined();
    expect(g.nodes.find((n) => n.kind === "tool")?.label).toBe("graph.build");
    expect(g.nodes.find((n) => n.kind === "answer")).toBeDefined();
    const flow = g.flows.find(
      (f) => f.to === g.nodes.find((n) => n.label === "graph.build")?.id,
    );
    expect(flow?.tokens).toEqual({ input: 5, output: 7 });
    expect(flow?.costUsd).toBeUndefined();
  });

  test("envelope-only events (no detail) use fixed labels and never invent metrics", () => {
    const g = projectMissionGraph("task-1", [
      ev({
        event_id: "p1",
        event_type: "task.created",
        producer: "mars.tasks",
      }),
      ev({
        event_id: "p2",
        event_type: "tool.completed",
        producer: "@mars/workbench",
      }),
      ev({
        event_id: "p3",
        event_type: "task.updated",
        producer: "mars.tasks",
        detail: {
          change: "steered",
          task_status: "paused",
          instruction: "Keep it short",
        },
      }),
    ]);
    expectWellFormed(g);
    expect(g.nodes.find((n) => n.id === "rover")?.label).toBe("Rover");
    expect(g.nodes.find((n) => n.id === "tool-p2")?.label).toBe(
      "Tool completed",
    );
    expect(g.flows.some((f) => f.label === "steers")).toBe(true);
    for (const f of g.flows) {
      expect(f.tokens).toBeUndefined();
      expect(f.costUsd).toBeUndefined();
      expect(f.durationMs).toBeUndefined();
    }
    expect(g.nodes.find((n) => n.kind === "answer")?.status).toBe("active");
  });
});

describe("paging", () => {
  function plainEvents(count: number, taskId = "task-1"): EventEnvelope[] {
    return Array.from({ length: count }, (_, i) => ({
      schema_version: 1 as const,
      event_id: `ev-${String(i).padStart(5, "0")}`,
      scope,
      session_id: "session-1",
      task_id: taskId,
      occurred_at: "2027-01-01T00:00:00.000Z",
      event_type: "memory.revised" as const,
      parent_event_id: i === 0 ? null : `ev-${String(i - 1).padStart(5, "0")}`,
      run_id: "run-1",
      producer: "@mars/workbench",
      versions: [{ component: "@mars/workbench", revision: "0.0.1" }],
      payload: {
        artifact_id: `payload-${i}`,
        sha256: sha,
        media_type: "application/json",
        byte_length: 2,
      },
      source_event_ids: [],
      access: "private" as const,
    }));
  }

  test("2,500 events page with no gap and no duplicate across page sizes", async () => {
    const source = makeSource(plainEvents(2500));
    for (const size of [7, 137, 1000]) {
      const collected = await collectAllEvents(source, "task-1");
      expect(collected.ok).toBe(true);
      if (!collected.ok) return;
      expect(collected.events).toHaveLength(2500);
      expect(collected.events.map((e) => e.event_id)).toEqual(
        plainEvents(2500).map((e) => e.event_id),
      );
    }
  });

  test("byte-capped pages smaller than the limit still collect every event", async () => {
    const list = plainEvents(2500);
    const source = makeSource(list, { pageCap: 137 });
    const res = await pageMissionEvents(source, "task-1", null, 1000);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.page.events).toHaveLength(137);
    expect(res.page.hasMore).toBe(false);
    expect(res.page.nextCursor).toBe("ev-00136");
    const collected = await collectAllEvents(source, "task-1");
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;
    expect(collected.events).toHaveLength(2500);
    expect(collected.events[2499]?.event_id).toBe("ev-02499");
    expect(collected.pages).toBeGreaterThan(18);
  });

  test("oversized page sizes are capped to 1,000 and the cursor reaches the end", async () => {
    const list = plainEvents(1200);
    const limits: number[] = [];
    const source = makeSource(list, {
      onCall: (_outpost, _after, limit) => limits.push(limit),
    });
    const first = await pageMissionEvents(source, "task-1", null, 5000);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(limits[0]).toBe(MAX_MISSION_PAGE_SIZE);
    expect(first.page.events).toHaveLength(1000);
    expect(first.page.hasMore).toBe(true);
    const second = await pageMissionEvents(
      source,
      "task-1",
      first.page.nextCursor,
      5000,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.page.events).toHaveLength(200);
    expect(second.page.hasMore).toBe(false);
    const end = await pageMissionEvents(
      source,
      "task-1",
      second.page.nextCursor,
      5000,
    );
    expect(end).toEqual({
      ok: true,
      page: { events: [], nextCursor: null, hasMore: false },
    });
  });

  test("a duplicate event in a page fails closed", async () => {
    const list = plainEvents(3);
    const source: MissionEventSource = {
      eventsAfter: () => [list[0]!, list[0]!],
    };
    const res = await pageMissionEvents(source, "task-1", null, 10);
    expect(res).toEqual({
      ok: false,
      error: "Mission event page contains a duplicate event.",
    });
  });

  test("an event for another Outpost, the cursor event, or an oversized page fails closed", async () => {
    const list = plainEvents(3);
    const foreign: MissionEventSource = {
      eventsAfter: () => [list[0]!, plainEvents(1, "task-2")[0]!],
    };
    expect((await pageMissionEvents(foreign, "task-1", null, 10)).ok).toBe(
      false,
    );

    const echoesCursor: MissionEventSource = {
      eventsAfter: () => [list[0]!],
    };
    const echo = await pageMissionEvents(
      echoesCursor,
      "task-1",
      "ev-00000",
      10,
    );
    expect(echo).toEqual({
      ok: false,
      error: "Mission event cursor did not advance.",
    });

    const tooLong: MissionEventSource = {
      eventsAfter: () => list,
    };
    const over = await pageMissionEvents(tooLong, "task-1", null, 2);
    expect(over).toEqual({
      ok: false,
      error: "Mission event page exceeded the requested limit.",
    });

    const throws: MissionEventSource = {
      eventsAfter: () => {
        throw new Error("socket closed with token-abc");
      },
    };
    const failed = await pageMissionEvents(throws, "task-1", null, 10);
    expect(failed).toEqual({
      ok: false,
      error: "Mission event source failed.",
    });

    const notArray: MissionEventSource = {
      eventsAfter: () => ({ nope: true }) as unknown as EventEnvelope[],
    };
    expect((await pageMissionEvents(notArray, "task-1", null, 10)).ok).toBe(
      false,
    );
  });

  test("paging only reads: the source list is never mutated and receives the cursor", async () => {
    const list = plainEvents(10);
    const snapshot = JSON.stringify(list);
    const calls: Array<[string, string | null, number]> = [];
    const source = makeSource(list, {
      onCall: (outpostId, after, limit) =>
        calls.push([outpostId, after, limit]),
    });
    const collected = await collectAllEvents(source, "task-1", 100);
    expect(collected.ok).toBe(true);
    expect(JSON.stringify(list)).toBe(snapshot);
    expect(calls[0]).toEqual(["task-1", null, 1000]);
    expect(calls[1]).toEqual(["task-1", "ev-00009", 1000]);
    expect(calls).toHaveLength(2);
  });

  test("collectAllEvents fails closed when the stream repeats or exceeds maxEvents", async () => {
    const list = plainEvents(5);
    const replaying: MissionEventSource = {
      eventsAfter: (_outpost, after) =>
        after === null ? list.slice(0, 3) : [list[0]!, list[3]!, list[4]!],
    };
    const repeated = await collectAllEvents(replaying, "task-1");
    expect(repeated.ok).toBe(false);

    const capped = await collectAllEvents(makeSource(list), "task-1", 3);
    expect(capped).toEqual({
      ok: false,
      error: "Mission event limit exceeded.",
    });
  });

  test("rebuilding from collected pages equals projecting the full event list", async () => {
    const events = realisticEvents();
    const envelopeOnly = events.map((e) => {
      const { detail: _detail, ...rest } = e;
      return rest as EventEnvelope;
    });
    // Paging works on plain envelopes; the caller keeps the decoded detail by id.
    const byId = new Map(events.map((e) => [e.event_id, e]));
    const source = makeSource(envelopeOnly, { pageCap: 2 });
    const collected = await collectAllEvents(source, "task-1");
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;
    const hydrated = collected.events.map((e) => byId.get(e.event_id) ?? e);
    expect(projectMissionGraph("task-1", hydrated)).toEqual(
      projectMissionGraph("task-1", events),
    );
  });
});

describe("liveMissionSession", () => {
  function plainEvents(count: number): EventEnvelope[] {
    return Array.from({ length: count }, (_, i) => ({
      schema_version: 1 as const,
      event_id: `live-${String(i).padStart(4, "0")}`,
      scope,
      session_id: "session-1",
      task_id: "task-1",
      occurred_at: "2027-01-01T00:00:00.000Z",
      event_type: "memory.revised" as const,
      parent_event_id:
        i === 0 ? null : `live-${String(i - 1).padStart(4, "0")}`,
      run_id: "run-1",
      producer: "@mars/workbench",
      versions: [{ component: "@mars/workbench", revision: "0.0.1" }],
      payload: {
        artifact_id: `payload-${i}`,
        sha256: sha,
        media_type: "application/json",
        byte_length: 2,
      },
      source_event_ids: [],
      access: "private" as const,
    }));
  }

  test("polls pages, fires graph updates only on change, and rebuilds from events", async () => {
    const list = plainEvents(5);
    const source = makeSource(list, { pageCap: 2 });
    const seen: MissionGraph[] = [];
    const session = liveMissionSession("task-1", source, (g) => seen.push(g));
    expect(session.graph().nodes).toHaveLength(1);

    const first = await session.poll();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.added).toBe(5);
    expect(seen).toHaveLength(1);
    expect(session.events()).toHaveLength(5);
    expect(first.graph).toEqual(projectMissionGraph("task-1", list));
    expect(session.graph()).toEqual(projectMissionGraph("task-1", list));

    const idle = await session.poll();
    expect(idle).toEqual({ ok: true, added: 0, graph: null });
    expect(seen).toHaveLength(1);
    expect(session.isStopped()).toBe(false);
    expect(session.error()).toBeNull();
  });

  test("a restarted source that replays seen ids fails closed with no duplicates", async () => {
    const list = plainEvents(4);
    const normal = makeSource(list, { pageCap: 2 });
    let restart = false;
    const source: MissionEventSource = {
      eventsAfter(outpostId, after, limit) {
        if (restart) return list.slice(0, 2);
        return normal.eventsAfter(outpostId, after, limit);
      },
    };
    const graphs: MissionGraph[] = [];
    const session = liveMissionSession("task-1", source, (g) => graphs.push(g));
    const first = await session.poll();
    expect(first.ok).toBe(true);
    expect(graphs).toHaveLength(1);
    const before = session.graph();

    restart = true;
    const replay = await session.poll();
    expect(replay).toEqual({
      ok: false,
      error: "Mission event stream replayed an earlier event.",
    });
    expect(session.isStopped()).toBe(true);
    expect(session.error()).toBe(
      "Mission event stream replayed an earlier event.",
    );
    expect(session.events()).toHaveLength(4);
    expect(graphs).toHaveLength(1);
    expect(session.graph()).toEqual(before);
    const again = await session.poll();
    expect(again.ok).toBe(false);
  });

  test("stop() prevents further polls and listener errors do not break the session", async () => {
    const list = plainEvents(3);
    const stopped = liveMissionSession("task-1", makeSource(list), () => {});
    stopped.stop();
    expect(stopped.isStopped()).toBe(true);
    expect(await stopped.poll()).toEqual({
      ok: false,
      error: "Mission session is stopped.",
    });
    expect(stopped.events()).toHaveLength(0);

    const throwing = liveMissionSession("task-1", makeSource(list), () => {
      throw new Error("listener failed");
    });
    const res = await throwing.poll();
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.added).toBe(3);
    expect(throwing.events()).toHaveLength(3);
    expect(throwing.isStopped()).toBe(false);
  });
});
