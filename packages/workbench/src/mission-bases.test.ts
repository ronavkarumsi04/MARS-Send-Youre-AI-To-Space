import { describe, expect, test } from "bun:test";
import {
  BASE_STALE_MS,
  buildFleetView,
  FLEET_CLUSTER_THRESHOLD,
  FLEET_GROUP_LIMIT,
  projectMissionBases,
} from "./mission-bases";
import type {
  MissionFlow,
  MissionGraph,
  MissionNode,
} from "./mission-projection";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const ISO = (ms: number) => new Date(ms).toISOString();

function node(id: string): MissionNode {
  return {
    id,
    kind: id === "outpost" ? "outpost" : "tool",
    label: id,
    sub: "",
    layer: 0,
    born: 0,
    status: "active",
  };
}

function flow(id: string, to: string): MissionFlow {
  return { id, from: "outpost", to, label: "uses", meta: "", born: 0 };
}

function graph(): MissionGraph {
  return {
    outpostId: "c1",
    steps: ["Outpost opened."],
    nodes: [node("outpost"), node("tool-a"), node("tool-b")],
    flows: [flow("f-a", "tool-a"), flow("f-b", "tool-b")],
  };
}

const base = (
  overrides: Partial<
    Parameters<typeof projectMissionBases>[0]["bases"][number]
  > & {
    base_id: string;
  },
) => ({
  name: overrides.base_id,
  online: true,
  last_seen_at: ISO(NOW - 1000),
  latency_ms: 40,
  ...overrides,
});

describe("Mission Bases layer", () => {
  test("renders the right edge for a fake two-Base run and health states", () => {
    const result = projectMissionBases({
      graph: graph(),
      runs: [
        {
          run_id: "r1",
          flow_id: "f-a",
          base_id: "studio",
          status: "done",
          duration_ms: 120,
        },
        {
          run_id: "r2",
          flow_id: "f-b",
          base_id: "lab",
          status: "active",
        },
      ],
      bases: [
        base({
          base_id: "studio",
          name: "Studio Mac",
          policy: "full",
          latency_ms: 42,
        }),
        base({
          base_id: "lab",
          name: "Lab PC",
          last_seen_at: ISO(NOW - 20_000),
        }),
        { base_id: "cloud", name: "Cloud", online: true, latency_ms: 40 },
        base({
          base_id: "slow",
          name: "Slow PC",
          latency_ms: 900,
        }),
      ],
      now_ms: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const layer = result.value;
    expect(layer.bases.map((b) => b.base_id)).toEqual([
      "cloud",
      "lab",
      "slow",
      "studio",
    ]);
    const byId = new Map(layer.bases.map((b) => [b.base_id, b]));
    expect(byId.get("studio")).toMatchObject({
      state: "online",
      label: "Studio Mac",
      latency_ms: 42,
      policy: "full",
    });
    expect(byId.get("studio")?.sub).toContain("42 ms");
    expect(byId.get("lab")?.state).toBe("offline");
    expect(byId.get("lab")?.online).toBe(false);
    expect(byId.get("studio")?.online).toBe(true);
    expect(byId.get("cloud")?.state).toBe("unknown");
    expect(byId.get("slow")?.state).toBe("degraded");
    expect(layer.edges).toEqual([
      {
        id: "base-edge-r1",
        base_id: "studio",
        base_node_id: "base-studio",
        flow_id: "f-a",
        from: "base-studio",
        to: "tool-a",
        label: "ran on",
        status: "done",
        duration_ms: 120,
      },
      {
        id: "base-edge-r2",
        base_id: "lab",
        base_node_id: "base-lab",
        flow_id: "f-b",
        from: "base-lab",
        to: "tool-b",
        label: "ran on",
        status: "active",
      },
    ]);
    expect(layer.flows).toEqual([
      {
        flow_id: "f-a",
        base_id: "studio",
        base_node_id: "base-studio",
        to: "tool-a",
      },
      {
        flow_id: "f-b",
        base_id: "lab",
        base_node_id: "base-lab",
        to: "tool-b",
      },
    ]);
  });

  test("marks an offline Base honestly and handles no runs", () => {
    const result = projectMissionBases({
      graph: graph(),
      runs: [],
      bases: [base({ base_id: "studio", online: false })],
      now_ms: NOW,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.bases[0]?.state).toBe("offline");
      expect(result.value.edges).toEqual([]);
      expect(result.value.flows).toEqual([]);
    }
    expect(BASE_STALE_MS).toBe(15_000);
  });

  test("rejects invalid runs, Bases and graphs fail closed", () => {
    const good = {
      graph: graph(),
      runs: [{ run_id: "r1", flow_id: "f-a", base_id: "studio" }],
      bases: [base({ base_id: "studio" })],
      now_ms: NOW,
    };
    expect(
      projectMissionBases({
        ...good,
        runs: [{ run_id: "r1", flow_id: "f-a", base_id: "nope" }],
      }),
    ).toEqual({ ok: false, error: "A run record names an unknown Base." });
    expect(
      projectMissionBases({
        ...good,
        runs: [{ run_id: "r1", flow_id: "f-missing", base_id: "studio" }],
      }),
    ).toEqual({ ok: false, error: "A run record names an unknown flow." });
    expect(
      projectMissionBases({
        ...good,
        runs: [
          { run_id: "r1", flow_id: "f-a", base_id: "studio" },
          { run_id: "r1", flow_id: "f-b", base_id: "studio" },
        ],
      }),
    ).toEqual({ ok: false, error: "Base run ids must be unique." });
    expect(
      projectMissionBases({
        ...good,
        runs: [
          { run_id: "r1", flow_id: "f-a", base_id: "studio" },
          { run_id: "r2", flow_id: "f-a", base_id: "studio" },
        ],
      }),
    ).toEqual({ ok: false, error: "A flow can only run on one Base." });
    expect(
      projectMissionBases({
        ...good,
        runs: [
          {
            run_id: "r1",
            flow_id: "f-a",
            base_id: "studio",
            status: "sleeping" as never,
          },
        ],
      }),
    ).toEqual({
      ok: false,
      error: "A Base run record has an invalid status.",
    });
    expect(
      projectMissionBases({
        ...good,
        runs: [
          { run_id: "r1", flow_id: "f-a", base_id: "studio", duration_ms: -1 },
        ],
      }),
    ).toEqual({
      ok: false,
      error: "A Base run record has an invalid duration.",
    });
    expect(
      projectMissionBases({
        ...good,
        bases: [base({ base_id: "studio" }), base({ base_id: "studio" })],
      }),
    ).toEqual({ ok: false, error: "Base ids must be unique." });
    const firstFlow = good.graph.flows[0];
    expect(firstFlow).toBeDefined();
    if (!firstFlow) return;
    expect(
      projectMissionBases({
        ...good,
        graph: { ...good.graph, flows: [firstFlow, firstFlow] },
      }),
    ).toEqual({ ok: false, error: "Mission flow ids must be unique." });
    expect(projectMissionBases({ ...good, now_ms: 1e20 })).toEqual({
      ok: false,
      error: "Time is invalid.",
    });
    expect(buildFleetView({ bases: [], now_ms: 1e20, outposts: [] })).toEqual({
      ok: false,
      error: "Time is invalid.",
    });
    expect(
      projectMissionBases({
        ...good,
        bases: [base({ base_id: "studio", last_seen_at: ISO(NOW + 5000) })],
      }),
    ).toEqual({ ok: false, error: "A Base last_seen_at is invalid." });
    expect(
      projectMissionBases({
        ...good,
        bases: [base({ base_id: "studio", latency_ms: -5 })],
      }),
    ).toEqual({ ok: false, error: "A Base latency is invalid." });
    expect(
      projectMissionBases({
        ...good,
        graph: {
          ...graph(),
          flows: [flow("f-a", "missing-node")],
        },
      }),
    ).toEqual({ ok: false, error: "A Mission flow is invalid." });
    expect(projectMissionBases(null as never)).toEqual({
      ok: false,
      error: "Mission Bases input is invalid.",
    });
  });
});

describe("Fleet view", () => {
  const bases = [
    base({ base_id: "studio", name: "Studio Mac" }),
    base({ base_id: "lab", name: "Lab PC" }),
  ];

  test("groups Outposts by Base and Rover, newest first", () => {
    const result = buildFleetView({
      bases,
      now_ms: NOW,
      outposts: [
        {
          outpost_id: "c1",
          title: "Fix CSV",
          rover_id: "ember",
          base_id: "studio",
          status: "active",
          updated_at: ISO(NOW - 1000),
        },
        {
          outpost_id: "c2",
          title: "Research",
          rover_id: "scout",
          rover_name: "Scout",
          base_id: "studio",
          status: "done",
          updated_at: ISO(NOW - 500),
        },
        {
          outpost_id: "c3",
          title: "Docs",
          rover_id: "ember",
          base_id: "lab",
          status: "waiting",
          updated_at: ISO(NOW - 2000),
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.total_outposts).toBe(3);
    expect(result.value.clustered).toBe(false);
    expect(result.value.clusters).toEqual([]);
    expect(result.value.bases.map((b) => b.base.base_id)).toEqual([
      "lab",
      "studio",
    ]);
    const studio = result.value.bases[1];
    const lab = result.value.bases[0];
    expect(studio).toBeDefined();
    expect(lab).toBeDefined();
    if (!studio || !lab) return;
    expect(studio.total_outposts).toBe(2);
    expect(studio.rovers.map((r) => r.rover_id)).toEqual(["ember", "scout"]);
    expect(studio.rovers[0]?.outposts[0]?.outpost_id).toBe("c1");
    expect(studio.rovers[1]?.outposts[0]?.title).toBe("Research");
    expect(lab.total_outposts).toBe(1);
    expect(lab.rovers[0]?.outposts[0]?.status).toBe("waiting");
  });

  test("caps group lists and clusters above 200 Outposts", () => {
    const outposts = Array.from({ length: 60 }, (_, i) => ({
      outpost_id: `c${i}`,
      title: `Outpost ${i}`,
      rover_id: "ember",
      base_id: "studio",
      status: "active" as const,
      updated_at: ISO(NOW - i),
    }));
    const capped = buildFleetView({ bases, outposts, now_ms: NOW });
    expect(capped.ok).toBe(true);
    if (capped.ok) {
      const group = capped.value.bases[1]?.rovers[0];
      expect(group?.count).toBe(60);
      expect(group?.outposts).toHaveLength(FLEET_GROUP_LIMIT);
      expect(group?.truncated).toBe(60 - FLEET_GROUP_LIMIT);
    }
    const clustered = buildFleetView({
      bases,
      now_ms: NOW,
      outposts: Array.from({ length: FLEET_CLUSTER_THRESHOLD + 1 }, (_, i) => ({
        outpost_id: `c${i}`,
        rover_id: "ember",
        base_id: "studio",
        status: "active" as const,
        updated_at: ISO(NOW - i),
      })),
    });
    expect(clustered.ok).toBe(true);
    if (clustered.ok) {
      expect(clustered.value.clustered).toBe(true);
      expect(clustered.value.clusters).toEqual([
        {
          base_id: "studio",
          rover_id: "ember",
          count: FLEET_CLUSTER_THRESHOLD + 1,
        },
      ]);
    }
  });

  test("sanitizes text and rejects invalid Fleet input", () => {
    const result = buildFleetView({
      bases,
      now_ms: NOW,
      outposts: [
        {
          outpost_id: "c1",
          title: " <b>Hi\u0007 ",
          rover_id: "ember",
          base_id: "studio",
          status: "done",
          updated_at: ISO(NOW),
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.bases[1]?.rovers[0]?.outposts[0]?.title).toBe("b Hi");
    }
    const good = {
      bases,
      now_ms: NOW,
      outposts: [
        {
          outpost_id: "c1",
          rover_id: "ember",
          base_id: "studio",
          status: "done" as const,
          updated_at: ISO(NOW),
        },
      ],
    };
    const goodOutpost = good.outposts[0];
    if (!goodOutpost) return;
    expect(
      buildFleetView({
        ...good,
        outposts: [{ ...goodOutpost, base_id: "nope" }],
      }),
    ).toEqual({ ok: false, error: "A fleet Outpost record is invalid." });
    expect(
      buildFleetView({
        ...good,
        outposts: [goodOutpost, goodOutpost],
      }),
    ).toEqual({ ok: false, error: "Fleet Outpost ids must be unique." });
    expect(
      buildFleetView({
        ...good,
        outposts: [{ ...goodOutpost, rover_id: "Bad Id" }],
      }),
    ).toEqual({ ok: false, error: "A fleet Outpost record is invalid." });
    expect(buildFleetView(null as never)).toEqual({
      ok: false,
      error: "Fleet view input is invalid.",
    });
  });
});
