import type { EventEnvelope, Task } from "@mars/contracts";

/**
 * D1: Drone tree projection (ROADMAP §7, R and D phases).
 *
 * A read-only view of delegated child sessions under one Outpost task.
 * It reads plain host records (Task rows and their events) and never creates,
 * changes or retries work. `stop` calls the caller's existing cancel path with
 * the child task id that is already stored on the record.
 */

export type DroneStatus = "running" | "waiting" | "done" | "failed" | "stopped";

export interface DroneView {
  /** Stable id of this Drone row (the child task id). */
  drone_id: string;
  /** The Outpost task id this child belongs to. */
  outpost_id: string;
  /** Child session id when it differs from the child task id. */
  child_session_id?: string;
  child_task_id: string;
  name: string;
  /** Exact child request text, trimmed and bounded for display. Plain text only. */
  brief: string;
  model?: string;
  status: DroneStatus;
  /** Short factual progress line from the latest event or the status. */
  progress: string;
  started_at: string;
  updated_at: string;
}

/**
 * One delegated child record. `parentTaskId` wins when present; otherwise the
 * parent is read from the host child task id shape `<outpost>.child.<agent>`
 * (see `host.ts` `childTaskId`).
 */
export interface DroneChild {
  task: Task;
  parentTaskId?: string;
  /** Display prompt when the record keeps one apart from `task.request`. */
  prompt?: string;
  /** Short role or label, for example a reviewer label. */
  label?: string;
  startedAt?: string;
  updatedAt?: string;
}

export interface DroneSource {
  outpostTaskId: string;
  children: DroneChild[];
}

export interface DroneStopResult {
  drone_id: string;
  ok: boolean;
  cancelled_task_id?: string;
  error?: string;
}

export type DroneCancel = (childTaskId: string) => Promise<void>;

export const MAX_BRIEF_CHARS = 500;
export const MAX_NAME_CHARS = 40;
export const MAX_NAME_WORDS = 6;
export const DRONE_NAME_FALLBACK = "Drone";
export const STOP_INACTIVE_MESSAGE = "This Drone is not running or waiting.";
export const STOP_FAILED_MESSAGE = "The host did not cancel this Drone.";
export const UNKNOWN_DRONE_MESSAGE = "Unknown Drone.";

/** Every host task status maps to exactly one Drone status. */
const STATUS_BY_TASK: Record<Task["status"], DroneStatus> = {
  pending: "waiting",
  running: "running",
  paused: "waiting",
  completed: "done",
  failed: "failed",
  cancelled: "stopped",
};

const STATUS_LABEL: Record<DroneStatus, string> = {
  running: "Running",
  waiting: "Waiting",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

/** Plain progress words per host event type. No percentages, no payload text. */
const PROGRESS_BY_EVENT: Record<string, string> = {
  "task.created": "Queued",
  "task.updated": "Updated",
  "execution.observed": "Working",
  "tool.completed": "Tool finished",
  "research.proposed": "Research proposed",
  "research.stale": "Research is stale",
  "memory.revised": "Memory revised",
  "skill.revised": "Skill revised",
  "evaluation.completed": "Evaluation finished",
  "training.updated": "Training updated",
  "promotion.decided": "Promotion decided",
};

function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars
    .slice(0, Math.max(1, max - 1))
    .join("")
    .trimEnd()}…`;
}

/** Map a host task status to the Drone status shown in the Outpost. */
export function mapTaskStatus(status: Task["status"]): DroneStatus {
  return STATUS_BY_TASK[status];
}

/** Short display label for a Drone status. */
export function droneStatusLabel(status: DroneStatus): string {
  return STATUS_LABEL[status];
}

/** True while a Drone can still be stopped (running or waiting). */
export function isActiveDrone(status: DroneStatus): boolean {
  return status === "running" || status === "waiting";
}

/** Trim and bound the brief for display. The text stays literal plain text. */
export function normalizeBrief(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  return truncateChars(trimmed, MAX_BRIEF_CHARS);
}

function childLabelAndBrief(child: DroneChild | Task): {
  label: string;
  brief: string;
} {
  if ("task" in child) {
    return {
      label: child.label ?? child.task.title ?? "",
      brief: child.prompt ?? child.task.request,
    };
  }
  return { label: child.title ?? "", brief: child.request };
}

/** Short name: the record label when present, else the first words of the brief. */
export function droneName(child: DroneChild | Task): string {
  const { label, brief } = childLabelAndBrief(child);
  const cleanLabel = label.trim();
  if (cleanLabel.length > 0) return truncateChars(cleanLabel, MAX_NAME_CHARS);
  const words = brief.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return DRONE_NAME_FALLBACK;
  const short = words.slice(0, MAX_NAME_WORDS).join(" ");
  return truncateChars(short, MAX_NAME_CHARS);
}

/**
 * The Outpost a child record belongs to: the explicit parent link first, then
 * the host child task id shape `<outpost>.child.<agent>`. A bot session with
 * no link is not placed under any Outpost here.
 */
export function parentOutpostOf(child: DroneChild): string | null {
  const explicit = child.parentTaskId?.trim();
  if (explicit) return explicit;
  const id = child.task.task_id;
  const marker = ".child.";
  const index = id.indexOf(marker);
  if (index > 0) return id.slice(0, index);
  return null;
}

/** Short progress line from the latest event and the status. Never invents a percent. */
export function droneProgress(
  latestEvent: Pick<EventEnvelope, "event_type"> | undefined,
  status: DroneStatus,
): string {
  if (status === "done" || status === "failed" || status === "stopped") {
    return STATUS_LABEL[status];
  }
  if (!latestEvent) return STATUS_LABEL[status];
  return PROGRESS_BY_EVENT[latestEvent.event_type] ?? "Updated";
}

function earliestEvent(
  events: readonly EventEnvelope[],
): EventEnvelope | undefined {
  let best: EventEnvelope | undefined;
  for (const event of events) {
    if (!best || event.occurred_at < best.occurred_at) best = event;
  }
  return best;
}

function latestEvent(
  events: readonly EventEnvelope[],
): EventEnvelope | undefined {
  let best: EventEnvelope | undefined;
  for (const event of events) {
    if (!best || event.occurred_at >= best.occurred_at) best = event;
  }
  return best;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toDroneView(
  outpostTaskId: string,
  child: DroneChild,
  eventsByTask: ReadonlyMap<string, readonly EventEnvelope[]>,
): DroneView {
  const task = child.task;
  const events = eventsByTask.get(task.task_id) ?? [];
  const first = earliestEvent(events);
  const last = latestEvent(events);
  const status = mapTaskStatus(task.status);
  const startedAt =
    child.startedAt ?? first?.occurred_at ?? task.updated_at ?? "";
  const updatedAt =
    child.updatedAt ?? last?.occurred_at ?? task.updated_at ?? startedAt;
  const model = task.requested_model_id;
  const view: DroneView = {
    drone_id: task.task_id,
    outpost_id: outpostTaskId,
    child_task_id: task.task_id,
    name: droneName(child),
    brief: normalizeBrief(child.prompt ?? task.request),
    status,
    progress: droneProgress(last, status),
    started_at: startedAt,
    updated_at: updatedAt,
  };
  if (task.session_id !== task.task_id) {
    view.child_session_id = task.session_id;
  }
  if (model) view.model = model;
  return view;
}

function projectChildren(
  outpostTaskId: string,
  children: readonly DroneChild[],
  eventsByTask: ReadonlyMap<string, readonly EventEnvelope[]> = new Map(),
): DroneView[] {
  if (!outpostTaskId.trim()) return [];
  const seen = new Set<string>();
  const drones: DroneView[] = [];
  for (const child of children) {
    if (parentOutpostOf(child) !== outpostTaskId) continue;
    const id = child.task.task_id;
    if (seen.has(id)) continue;
    seen.add(id);
    drones.push(toDroneView(outpostTaskId, child, eventsByTask));
  }
  drones.sort(
    (a, b) =>
      compareText(a.started_at, b.started_at) ||
      compareText(a.drone_id, b.drone_id),
  );
  return drones;
}

/** Read-only Drone list for one Outpost. Identical input gives identical output. */
export function projectDroneTree(
  outpostTaskId: string,
  children: readonly Task[],
  eventsByTask: ReadonlyMap<string, readonly EventEnvelope[]> = new Map(),
): DroneView[] {
  return projectChildren(
    outpostTaskId,
    children.map((task) => ({ task })),
    eventsByTask,
  );
}

/** Same projection from records that carry a parent link, label or display prompt. */
export function projectDroneTreeFromSource(
  source: DroneSource,
  eventsByTask: ReadonlyMap<string, readonly EventEnvelope[]> = new Map(),
): DroneView[] {
  return projectChildren(source.outpostTaskId, source.children, eventsByTask);
}

/**
 * Stop one Drone through the caller's existing cancel path. Calls `cancel`
 * once with the stored child task id. A Drone that is not active is not sent.
 */
export async function stopDrone(
  drone: DroneView,
  cancel: DroneCancel,
): Promise<DroneStopResult> {
  if (!isActiveDrone(drone.status)) {
    return {
      drone_id: drone.drone_id,
      ok: false,
      error: STOP_INACTIVE_MESSAGE,
    };
  }
  try {
    await cancel(drone.child_task_id);
    return {
      drone_id: drone.drone_id,
      ok: true,
      cancelled_task_id: drone.child_task_id,
    };
  } catch {
    // Fixed message: never echo host errors, which may carry internal text.
    return {
      drone_id: drone.drone_id,
      ok: false,
      error: STOP_FAILED_MESSAGE,
    };
  }
}

/** Stop every running or waiting Drone of one Outpost, one at a time. */
export async function stopAllDrones(
  outpostTaskId: string,
  drones: readonly DroneView[],
  cancel: DroneCancel,
): Promise<DroneStopResult[]> {
  const results: DroneStopResult[] = [];
  for (const drone of drones) {
    if (drone.outpost_id !== outpostTaskId) continue;
    if (!isActiveDrone(drone.status)) continue;
    results.push(await stopDrone(drone, cancel));
  }
  return results;
}

export interface DroneTreeView {
  outpost_id: string;
  drones: DroneView[];
  can_stop_all: boolean;
  /** Present only when a cancel path was supplied. */
  stop?: (droneId: string) => Promise<DroneStopResult>;
  /** Present only when a cancel path was supplied. */
  stopAll?: () => Promise<DroneStopResult[]>;
}

/** Projection plus optional stop actions for a UI or RPC caller. Pure unless a stop is called. */
export function droneTreeView(
  outpostTaskId: string,
  children: readonly Task[],
  eventsByTask: ReadonlyMap<string, readonly EventEnvelope[]> = new Map(),
  cancel?: DroneCancel,
): DroneTreeView {
  const drones = projectDroneTree(outpostTaskId, children, eventsByTask);
  const view: DroneTreeView = {
    outpost_id: outpostTaskId,
    drones,
    can_stop_all: drones.some((drone) => isActiveDrone(drone.status)),
  };
  if (cancel) {
    const cancelPath = cancel;
    view.stop = (droneId: string) => {
      const drone = drones.find((entry) => entry.drone_id === droneId);
      if (!drone || drone.outpost_id !== outpostTaskId) {
        return Promise.resolve({
          drone_id: droneId,
          ok: false,
          error: UNKNOWN_DRONE_MESSAGE,
        });
      }
      return stopDrone(drone, cancelPath);
    };
    view.stopAll = () => stopAllDrones(outpostTaskId, drones, cancelPath);
  }
  return view;
}
