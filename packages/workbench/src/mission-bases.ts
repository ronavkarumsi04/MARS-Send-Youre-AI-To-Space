import type { BasePolicy } from "./bases/types";
import {
  type MissionFlow,
  type MissionGraph,
  type MissionStatus,
  sanitizeMissionText,
} from "./mission-projection";
import { validTimeMs } from "./time";

/**
 * M2: Bases layer on the Mission Map, Base health and latency, and the
 * Fleet view (ROADMAP §4).
 *
 * The layer is a read-only projection: it adds Base nodes and "ran on" edges
 * for flows that have a host run record. It never writes, never invents a
 * latency, and marks an unknown or stale Base honestly.
 */

export const MISSION_BASES_SCHEMA = "mars.mission-bases/v1";
export const BASE_STALE_MS = 15_000;
export const BASE_SLOW_LATENCY_MS = 500;
export const MAX_BASE_LAYER_BASES = 200;
export const MAX_BASE_LAYER_RUNS = 2000;
export const MAX_FLEET_OUTPOSTS = 5000;
export const FLEET_CLUSTER_THRESHOLD = 200;
export const FLEET_GROUP_LIMIT = 50;

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ROVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export type BaseHealthState = "online" | "degraded" | "offline" | "unknown";
export type BaseKind = "this_computer" | "computer" | "colab";

export interface BaseHealthRecord {
  base_id: string;
  name: string;
  online: boolean;
  kind?: BaseKind;
  policy?: BasePolicy;
  last_seen_at?: string;
  latency_ms?: number;
}

export interface BaseHealth {
  id: string;
  base_id: string;
  label: string;
  sub: string;
  state: BaseHealthState;
  online: boolean;
  kind?: BaseKind;
  policy?: BasePolicy;
  last_seen_at?: string;
  latency_ms?: number;
}

export interface BaseRunRecord {
  run_id: string;
  flow_id: string;
  base_id: string;
  status?: MissionStatus;
  duration_ms?: number;
  latency_ms?: number;
}

export interface MissionBaseEdge {
  id: string;
  base_id: string;
  base_node_id: string;
  flow_id: string;
  from: string;
  to: string;
  label: "ran on";
  status?: MissionStatus;
  duration_ms?: number;
}

export interface MissionBaseFlow {
  flow_id: string;
  base_id: string;
  base_node_id: string;
  to: string;
}

export interface MissionBaseLayer {
  bases: BaseHealth[];
  edges: MissionBaseEdge[];
  flows: MissionBaseFlow[];
}

export type MissionBasesResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const POLICIES: readonly BasePolicy[] = ["read_only", "read_write", "full"];
const KINDS: readonly BaseKind[] = ["this_computer", "computer", "colab"];
const STATUSES: readonly MissionStatus[] = [
  "done",
  "active",
  "waiting",
  "failed",
  "stopped",
];

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function baseNodeId(baseId: string): string {
  return `base-${baseId}`;
}

function stateLabel(state: BaseHealthState): string {
  switch (state) {
    case "online":
      return "Online";
    case "degraded":
      return "Degraded";
    case "offline":
      return "Offline";
    case "unknown":
      return "Unknown";
  }
}

function buildBaseHealth(
  record: BaseHealthRecord,
  nowMs: number,
): MissionBasesResult<BaseHealth> {
  if (
    !record ||
    typeof record !== "object" ||
    typeof record.base_id !== "string" ||
    !ID_RE.test(record.base_id) ||
    typeof record.name !== "string" ||
    record.name.trim().length === 0 ||
    record.name.length > 200 ||
    typeof record.online !== "boolean"
  ) {
    return { ok: false, error: "A Base health record is invalid." };
  }
  if (record.kind !== undefined && !KINDS.includes(record.kind)) {
    return { ok: false, error: "A Base health record has an invalid kind." };
  }
  if (record.policy !== undefined && !POLICIES.includes(record.policy)) {
    return { ok: false, error: "A Base health record has an invalid policy." };
  }
  let lastSeen: string | undefined;
  if (record.last_seen_at !== undefined) {
    if (
      !isTimestamp(record.last_seen_at) ||
      Date.parse(record.last_seen_at) > nowMs + 1000
    ) {
      return { ok: false, error: "A Base last_seen_at is invalid." };
    }
    lastSeen = record.last_seen_at;
  }
  let latency: number | undefined;
  if (record.latency_ms !== undefined) {
    if (
      typeof record.latency_ms !== "number" ||
      !Number.isFinite(record.latency_ms) ||
      record.latency_ms < 0 ||
      record.latency_ms > 600_000
    ) {
      return { ok: false, error: "A Base latency is invalid." };
    }
    latency = record.latency_ms;
  }

  let state: BaseHealthState;
  if (!record.online) {
    state = "offline";
  } else if (lastSeen === undefined) {
    state = "unknown";
  } else if (nowMs - Date.parse(lastSeen) > BASE_STALE_MS) {
    state = "offline";
  } else if (latency !== undefined && latency > BASE_SLOW_LATENCY_MS) {
    state = "degraded";
  } else {
    state = "online";
  }

  const label = sanitizeMissionText(record.name, 80) || "Base";
  const parts: string[] = [stateLabel(state)];
  if (state === "offline" && lastSeen !== undefined)
    parts.push("last seen stale");
  if (latency !== undefined) parts.push(`${Math.round(latency)} ms`);
  if (record.policy !== undefined) parts.push(record.policy.replace(/_/g, " "));
  return {
    ok: true,
    value: {
      id: baseNodeId(record.base_id),
      base_id: record.base_id,
      label,
      sub: sanitizeMissionText(parts.join(" · "), 120),
      state,
      online: state !== "offline",
      ...(record.kind !== undefined ? { kind: record.kind } : {}),
      ...(record.policy !== undefined ? { policy: record.policy } : {}),
      ...(lastSeen !== undefined ? { last_seen_at: lastSeen } : {}),
      ...(latency !== undefined ? { latency_ms: latency } : {}),
    },
  };
}

/**
 * Project the Bases layer: one Base node per health record, one "ran on"
 * edge per flow with a run record. Runs that name an unknown Base or flow,
 * or two runs for one flow, fail closed.
 */
export function projectMissionBases(input: {
  graph: MissionGraph;
  runs: readonly BaseRunRecord[];
  bases: readonly BaseHealthRecord[];
  now_ms?: number;
}): MissionBasesResult<MissionBaseLayer> {
  if (
    !input ||
    !input.graph ||
    !Array.isArray(input.graph.flows) ||
    !Array.isArray(input.graph.nodes) ||
    !Array.isArray(input.runs) ||
    !Array.isArray(input.bases)
  ) {
    return { ok: false, error: "Mission Bases input is invalid." };
  }
  const nowMs = validTimeMs(input.now_ms ?? Date.now());
  if (nowMs === null) {
    return { ok: false, error: "Time is invalid." };
  }
  if (input.bases.length > MAX_BASE_LAYER_BASES) {
    return { ok: false, error: "Too many Bases." };
  }
  if (input.runs.length > MAX_BASE_LAYER_RUNS) {
    return { ok: false, error: "Too many Base run records." };
  }

  const bases: BaseHealth[] = [];
  const baseIds = new Set<string>();
  for (const record of input.bases) {
    const health = buildBaseHealth(record, nowMs);
    if (!health.ok) return health;
    if (baseIds.has(health.value.base_id)) {
      return { ok: false, error: "Base ids must be unique." };
    }
    baseIds.add(health.value.base_id);
    bases.push(health.value);
  }
  bases.sort((a, b) => a.base_id.localeCompare(b.base_id));

  const flowsById = new Map<string, MissionFlow>();
  const nodeIds = new Set<string>();
  for (const node of input.graph.nodes) {
    if (node && typeof node.id === "string") nodeIds.add(node.id);
  }
  for (const flow of input.graph.flows) {
    if (
      !flow ||
      typeof flow !== "object" ||
      typeof flow.id !== "string" ||
      !ID_RE.test(flow.id) ||
      typeof flow.to !== "string" ||
      !nodeIds.has(flow.to)
    ) {
      return { ok: false, error: "A Mission flow is invalid." };
    }
    if (flowsById.has(flow.id)) {
      return { ok: false, error: "Mission flow ids must be unique." };
    }
    flowsById.set(flow.id, flow);
  }

  const seenRuns = new Set<string>();
  const placement = new Map<string, BaseRunRecord>();
  const seenFlows = new Set<string>();
  for (const run of input.runs) {
    if (
      !run ||
      typeof run !== "object" ||
      typeof run.run_id !== "string" ||
      !ID_RE.test(run.run_id) ||
      typeof run.flow_id !== "string" ||
      !ID_RE.test(run.flow_id) ||
      typeof run.base_id !== "string" ||
      !ID_RE.test(run.base_id)
    ) {
      return { ok: false, error: "A Base run record is invalid." };
    }
    if (seenRuns.has(run.run_id)) {
      return { ok: false, error: "Base run ids must be unique." };
    }
    seenRuns.add(run.run_id);
    if (!baseIds.has(run.base_id)) {
      return { ok: false, error: "A run record names an unknown Base." };
    }
    if (!flowsById.has(run.flow_id)) {
      return { ok: false, error: "A run record names an unknown flow." };
    }
    if (seenFlows.has(run.flow_id)) {
      return { ok: false, error: "A flow can only run on one Base." };
    }
    seenFlows.add(run.flow_id);
    if (run.status !== undefined && !STATUSES.includes(run.status)) {
      return { ok: false, error: "A Base run record has an invalid status." };
    }
    if (
      run.duration_ms !== undefined &&
      (typeof run.duration_ms !== "number" ||
        !Number.isFinite(run.duration_ms) ||
        run.duration_ms < 0)
    ) {
      return { ok: false, error: "A Base run record has an invalid duration." };
    }
    if (
      run.latency_ms !== undefined &&
      (typeof run.latency_ms !== "number" ||
        !Number.isFinite(run.latency_ms) ||
        run.latency_ms < 0)
    ) {
      return { ok: false, error: "A Base run record has an invalid latency." };
    }
    placement.set(run.flow_id, run);
  }

  const edges: MissionBaseEdge[] = [];
  const flows: MissionBaseFlow[] = [];
  for (const flow of input.graph.flows) {
    const run = placement.get(flow.id);
    if (!run) continue;
    const node = baseNodeId(run.base_id);
    edges.push({
      id: `base-edge-${run.run_id}`,
      base_id: run.base_id,
      base_node_id: node,
      flow_id: flow.id,
      from: node,
      to: flow.to,
      label: "ran on",
      ...(run.status !== undefined ? { status: run.status } : {}),
      ...(run.duration_ms !== undefined
        ? { duration_ms: run.duration_ms }
        : {}),
    });
    flows.push({
      flow_id: flow.id,
      base_id: run.base_id,
      base_node_id: node,
      to: flow.to,
    });
  }
  return {
    ok: true,
    value: { bases: clone(bases), edges, flows },
  };
}

export interface FleetOutpostRecord {
  outpost_id: string;
  title?: string;
  rover_id: string;
  rover_name?: string;
  base_id: string;
  status: MissionStatus;
  updated_at: string;
}

export interface FleetOutpostSummary {
  outpost_id: string;
  title: string;
  status: MissionStatus;
  updated_at: string;
}

export interface FleetRoverGroup {
  rover_id: string;
  rover_name: string;
  count: number;
  truncated: number;
  outposts: FleetOutpostSummary[];
}

export interface FleetBaseGroup {
  base: BaseHealth;
  total_outposts: number;
  rovers: FleetRoverGroup[];
}

export interface FleetCluster {
  base_id: string;
  rover_id: string;
  count: number;
}

type RoverBucket = { name: string; outposts: FleetOutpostSummary[] };

export interface FleetView {
  schema_version: 1;
  generated_at: string;
  total_outposts: number;
  clustered: boolean;
  bases: FleetBaseGroup[];
  clusters: FleetCluster[];
}

/**
 * Fleet view: every live and recent Outpost grouped by Base and Rover.
 * Above 200 Outposts the view also returns cluster counts. Unknown Bases,
 * duplicate Outpost ids and invalid fields fail closed.
 */
export function buildFleetView(input: {
  outposts: readonly FleetOutpostRecord[];
  bases: readonly BaseHealthRecord[];
  now_ms?: number;
}): MissionBasesResult<FleetView> {
  if (!input || !Array.isArray(input.outposts) || !Array.isArray(input.bases)) {
    return { ok: false, error: "Fleet view input is invalid." };
  }
  const nowMs = validTimeMs(input.now_ms ?? Date.now());
  if (nowMs === null) {
    return { ok: false, error: "Time is invalid." };
  }
  if (input.bases.length > MAX_BASE_LAYER_BASES) {
    return { ok: false, error: "Too many Bases." };
  }
  if (input.outposts.length > MAX_FLEET_OUTPOSTS) {
    return { ok: false, error: "Too many Outposts." };
  }
  const healthById = new Map<string, BaseHealth>();
  for (const record of input.bases) {
    const health = buildBaseHealth(record, nowMs);
    if (!health.ok) return health;
    if (healthById.has(health.value.base_id)) {
      return { ok: false, error: "Base ids must be unique." };
    }
    healthById.set(health.value.base_id, health.value);
  }
  const seenOutposts = new Set<string>();
  const grouped = new Map<string, Map<string, RoverBucket>>();
  const counts = new Map<string, number>();
  let total = 0;
  for (const outpost of input.outposts) {
    if (
      !outpost ||
      typeof outpost !== "object" ||
      typeof outpost.outpost_id !== "string" ||
      !ID_RE.test(outpost.outpost_id) ||
      typeof outpost.rover_id !== "string" ||
      !ROVER_ID_RE.test(outpost.rover_id) ||
      typeof outpost.base_id !== "string" ||
      !healthById.has(outpost.base_id) ||
      !STATUSES.includes(outpost.status) ||
      !isTimestamp(outpost.updated_at) ||
      (outpost.title !== undefined &&
        (typeof outpost.title !== "string" || outpost.title.length > 500)) ||
      (outpost.rover_name !== undefined &&
        (typeof outpost.rover_name !== "string" ||
          outpost.rover_name.length > 200))
    ) {
      return { ok: false, error: "A fleet Outpost record is invalid." };
    }
    if (seenOutposts.has(outpost.outpost_id)) {
      return { ok: false, error: "Fleet Outpost ids must be unique." };
    }
    seenOutposts.add(outpost.outpost_id);
    total += 1;
    const title = sanitizeMissionText(outpost.title ?? "", 80) || "Outpost";
    const roverName =
      sanitizeMissionText(outpost.rover_name ?? "", 40) || outpost.rover_id;
    let byRover = grouped.get(outpost.base_id);
    if (!byRover) {
      byRover = new Map<string, RoverBucket>();
      grouped.set(outpost.base_id, byRover);
    }
    let rover = byRover.get(outpost.rover_id);
    if (!rover) {
      rover = { name: roverName, outposts: [] };
      byRover.set(outpost.rover_id, rover);
    }
    rover.outposts.push({
      outpost_id: outpost.outpost_id,
      title,
      status: outpost.status,
      updated_at: outpost.updated_at,
    });
    const key = `${outpost.base_id}\u0000${outpost.rover_id}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const baseIds = [...healthById.keys()].sort((a, b) => a.localeCompare(b));
  const bases: FleetBaseGroup[] = [];
  const clusters: FleetCluster[] = [];
  for (const baseId of baseIds) {
    const base = healthById.get(baseId);
    if (!base) continue;
    const byRover = grouped.get(baseId) ?? new Map<string, RoverBucket>();
    const roverIds = [...byRover.keys()].sort((a, b) => a.localeCompare(b));
    const rovers: FleetRoverGroup[] = [];
    let baseTotal = 0;
    for (const roverId of roverIds) {
      const group = byRover.get(roverId);
      if (!group) continue;
      baseTotal += group.outposts.length;
      group.outposts.sort(
        (a, b) =>
          Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
          a.outpost_id.localeCompare(b.outpost_id),
      );
      const shown = group.outposts.slice(0, FLEET_GROUP_LIMIT);
      rovers.push({
        rover_id: roverId,
        rover_name: group.name,
        count: group.outposts.length,
        truncated: Math.max(0, group.outposts.length - shown.length),
        outposts: shown,
      });
      clusters.push({
        base_id: baseId,
        rover_id: roverId,
        count: counts.get(`${baseId}\u0000${roverId}`) ?? group.outposts.length,
      });
    }
    bases.push({ base, total_outposts: baseTotal, rovers });
  }
  const clustered = total > FLEET_CLUSTER_THRESHOLD;
  return {
    ok: true,
    value: {
      schema_version: 1,
      generated_at: new Date(Math.trunc(nowMs)).toISOString(),
      total_outposts: total,
      clustered,
      bases,
      clusters: clustered ? clusters : [],
    },
  };
}
