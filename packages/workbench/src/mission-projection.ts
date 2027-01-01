/**
 * Mission Map host projection (M1).
 *
 * A pure, read-only projection built from the append-only task events. It
 * never writes, never calls a provider and never fetches anything: the caller
 * passes the ordered events for one Outpost (`outpostId` == `task_id`).
 *
 * Wire events (`EventEnvelope`) carry only a reference to their JSON payload
 * artifact. A host-side caller may attach the decoded payload as `detail`
 * (task snapshot, task changes, execution observation, tool operation
 * record). Without `detail` the projection still works from envelope fields
 * alone and uses fixed labels; it never invents fields, metrics or costs.
 *
 * Rebuilds always start from events alone: `projectMissionGraph(outpostId,
 * collectAllEvents(...))` equals the incremental graph. Unknown event types
 * are ignored. Every label is untrusted text and is sanitized and bounded.
 */

import type { EventEnvelope } from "@mars/contracts";

export type MissionNodeKind =
  | "user"
  | "outpost"
  | "rover"
  | "drone"
  | "base"
  | "tool"
  | "model_route"
  | "artifact"
  | "check"
  | "approval"
  | "answer";

export type MissionStatus =
  | "done"
  | "active"
  | "waiting"
  | "failed"
  | "stopped";

export interface MissionNode {
  id: string;
  kind: MissionNodeKind;
  label: string;
  sub: string;
  layer: number;
  born: number;
  status: MissionStatus;
}

export interface MissionTokens {
  input: number;
  output: number;
}

export interface MissionFlow {
  id: string;
  from: string;
  to: string;
  label: string;
  meta: string;
  born: number;
  status?: MissionStatus;
  durationMs?: number;
  tokens?: MissionTokens;
  costUsd?: number;
}

export interface MissionGraph {
  outpostId: string;
  steps: string[];
  nodes: MissionNode[];
  flows: MissionFlow[];
}

export interface MissionEventPage {
  events: EventEnvelope[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** An event envelope with an optional decoded payload artifact. */
export type MissionEvent = EventEnvelope & { detail?: unknown };

export type MissionPageResult =
  | { ok: true; page: MissionEventPage }
  | { ok: false; error: string };

export type MissionCollectResult =
  | { ok: true; events: EventEnvelope[]; pages: number }
  | { ok: false; error: string };

export type MissionPollResult =
  | { ok: true; added: number; graph: MissionGraph | null }
  | { ok: false; error: string };

/**
 * Cursor-paged read contract, matching `tasks.events`: earliest events after
 * `afterEventId` in order. Callers resume from the last returned id until a
 * page is empty.
 */
export interface MissionEventSource {
  eventsAfter(
    outpostId: string,
    afterEventId: string | null,
    limit: number,
  ): Promise<EventEnvelope[]> | EventEnvelope[];
}

export const MAX_MISSION_PAGE_SIZE = 1000;
export const MAX_MISSION_COLLECT_EVENTS = 100_000;

const MAX_LABEL = 80;
const MAX_SUB = 120;
const MAX_STEP = 160;

const L_INPUT = 0;
const L_ROVER = 1;
const L_DRONE = 2;
const L_TOOL = 3;
const L_ARTIFACT = 4;
const L_ANSWER = 5;

/**
 * Bound untrusted record text for display. Drops control characters and
 * markup-ish tokens (`<`, `>`, backtick, braces, ampersand, backslash),
 * collapses whitespace and truncates to `max` characters.
 */
export function sanitizeMissionText(value: string, max: number): string {
  let out = "";
  for (const ch of Array.from(value.normalize("NFC"))) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += " ";
      continue;
    }
    if (
      ch === "<" ||
      ch === ">" ||
      ch === "`" ||
      ch === "{" ||
      ch === "}" ||
      ch === "&" ||
      ch === "\\"
    ) {
      out += " ";
      continue;
    }
    out += ch;
  }
  out = out.replace(/\s+/g, " ").trim();
  const chars = Array.from(out);
  if (chars.length > max) {
    return `${chars
      .slice(0, Math.max(0, max - 1))
      .join("")
      .trimEnd()}…`;
  }
  return out;
}

function clean(value: string | undefined, max: number): string {
  return sanitizeMissionText(value ?? "", max);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function idPart(raw: string, fallback: string, max = 48): string {
  const safe = raw
    .replace(/[^A-Za-z0-9._:-]+/g, "-")
    .replace(/^[-.:]+/, "")
    .replace(/[-.:]+$/, "")
    .slice(0, max);
  return safe.length > 0 ? safe : fallback;
}

function normalizeStatus(raw: string | undefined): MissionStatus | null {
  switch ((raw ?? "").toLowerCase()) {
    case "completed":
    case "complete":
    case "done":
    case "succeeded":
    case "success":
    case "pass":
    case "passed":
      return "done";
    case "failed":
    case "failure":
    case "error":
    case "fail":
      return "failed";
    case "cancelled":
    case "canceled":
    case "stopped":
    case "stale":
      return "stopped";
    case "pending":
    case "paused":
    case "waiting":
    case "queued":
      return "waiting";
    case "running":
    case "active":
    case "in_progress":
    case "started":
      return "active";
    default:
      return null;
  }
}

function answerSub(status: MissionStatus): string {
  switch (status) {
    case "done":
      return "Final reply";
    case "active":
      return "In progress";
    case "waiting":
      return "Waiting";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

function tokenUsage(usage: EventEnvelope["usage"]): MissionTokens | undefined {
  if (!usage) return undefined;
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined;
  return { input: Math.max(0, input), output: Math.max(0, output) };
}

function usageCost(usage: EventEnvelope["usage"]): number | undefined {
  if (!usage) return undefined;
  const cost = usage.cost_usd;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
    return undefined;
  }
  return cost;
}

/**
 * Project one Outpost's events into a Mission Map graph.
 *
 * Deterministic: the same ordered events always give the same graph. Node
 * layout layers run left to right: request and Outpost, Rover and model
 * route, Drones, tools/checks/approvals, artifacts, answer. Every flow points
 * forward, so the graph is a DAG. `steps[0]` is the baseline; step `k` is a
 * plain sentence, and each item's `born` is the first step where it appears.
 */
export function projectMissionGraph(
  outpostId: string,
  events: readonly MissionEvent[],
): MissionGraph {
  const nodes: MissionNode[] = [];
  const byId = new Map<string, MissionNode>();
  const flows: MissionFlow[] = [];
  const flowIds = new Set<string>();
  const steps: string[] = ["Outpost opened."];
  const seenEvents = new Set<string>();
  const lastStatus: { current: MissionStatus | null } = { current: null };
  let processed = 0;

  const safeOutpostId = clean(outpostId, 60) || "Outpost";

  const ensure = (
    id: string,
    kind: MissionNodeKind,
    label: string,
    sub: string,
    layer: number,
    born: number,
    status: MissionStatus,
  ): MissionNode => {
    const existing = byId.get(id);
    if (existing) return existing;
    const node: MissionNode = {
      id,
      kind,
      label,
      sub,
      layer,
      born: Math.max(0, Math.min(born, steps.length - 1)),
      status,
    };
    nodes.push(node);
    byId.set(id, node);
    return node;
  };

  const tick = (note: string): number => {
    steps.push(sanitizeMissionText(note, MAX_STEP) || "Step recorded.");
    return steps.length - 1;
  };

  const attachUsage = (
    flow: MissionFlow | undefined,
    usage: EventEnvelope["usage"],
  ): void => {
    if (!flow || !usage) return;
    const tokens = tokenUsage(usage);
    if (tokens) flow.tokens = tokens;
    const cost = usageCost(usage);
    if (cost !== undefined) flow.costUsd = cost;
  };

  const addFlow = (
    id: string,
    from: string,
    to: string,
    label: string,
    meta: string,
    born: number,
    status?: MissionStatus,
  ): MissionFlow | undefined => {
    if (from === to) return undefined;
    if (!byId.has(from) || !byId.has(to)) return undefined;
    if (flowIds.has(id)) return undefined;
    const fromNode = byId.get(from);
    const toNode = byId.get(to);
    if (!fromNode || !toNode) return undefined;
    const flow: MissionFlow = {
      id,
      from,
      to,
      label: clean(label, 32) || "flow",
      meta: clean(meta, MAX_SUB),
      born: Math.max(
        Math.min(born, steps.length - 1),
        fromNode.born,
        toNode.born,
      ),
      ...(status === undefined ? {} : { status }),
    };
    flows.push(flow);
    flowIds.add(id);
    return flow;
  };

  const recordStatus = (raw: string | undefined): void => {
    const status = normalizeStatus(raw);
    if (status) lastStatus.current = status;
  };

  const addArtifact = (
    ref: Record<string, unknown> | null,
    born: number,
  ): void => {
    if (!ref) return;
    const artifactId = str(ref.artifact_id);
    if (!artifactId) return;
    const id = `artifact-${idPart(artifactId, "artifact")}`;
    if (byId.has(id)) return;
    const label = clean(artifactId, 60) || "Artifact";
    const mediaType = clean(str(ref.media_type) ?? "", 60) || "Record";
    ensure(id, "artifact", label, mediaType, L_ARTIFACT, born, "done");
    const from = byId.has("rover") ? "rover" : "outpost";
    addFlow(
      `f-artifact-${idPart(artifactId, "a")}`,
      from,
      id,
      "writes",
      mediaType,
      born,
    );
  };

  // The Outpost node always exists (step 0). With no events it is the whole map.
  const root = ensure(
    "outpost",
    "outpost",
    "Outpost",
    safeOutpostId,
    L_INPUT,
    0,
    "waiting",
  );

  for (const ev of events) {
    if (typeof ev.event_id !== "string" || ev.event_id.length === 0) continue;
    if (seenEvents.has(ev.event_id)) continue;
    seenEvents.add(ev.event_id);

    const detail = asRecord(ev.detail);
    const producer =
      clean(typeof ev.producer === "string" ? ev.producer : "", 60) || "record";
    const safeEventId = idPart(ev.event_id, "event");

    switch (ev.event_type) {
      case "task.created": {
        const request = clean(str(detail?.request), MAX_SUB);
        const s = tick(
          request
            ? `You sent the request: ${request}`
            : "You sent the request.",
        );
        ensure(
          "input",
          "user",
          "Your request",
          request || "Task opened",
          L_INPUT,
          s,
          "done",
        );
        if (request) root.sub = request;
        if (!byId.has("rover")) {
          const model = clean(str(detail?.requested_model_id), 60);
          ensure(
            "rover",
            "rover",
            "Rover",
            model || producer,
            L_ROVER,
            s,
            "active",
          );
          addFlow("f-asks", "input", "rover", "asks", "", s);
        }
        recordStatus(str(detail?.status));
        const artifacts = detail?.artifacts;
        if (Array.isArray(artifacts)) {
          for (const item of artifacts) addArtifact(asRecord(item), s);
        }
        processed++;
        break;
      }

      case "task.updated": {
        if (str(detail?.change) === "steered") {
          const s = tick("You steered the task.");
          addFlow(
            `f-steer-${safeEventId}`,
            "input",
            "rover",
            "steers",
            clean(str(detail?.instruction), MAX_LABEL),
            s,
          );
          processed++;
          break;
        }
        const changes = asRecord(detail?.changes);
        const rawStatus =
          str(changes?.status) ??
          str(detail?.task_status) ??
          str(detail?.status);
        const statusWord = rawStatus ? clean(rawStatus, 24) : "";
        const s = tick(
          statusWord ? `Task is now ${statusWord}.` : "Task updated.",
        );
        if (rawStatus) recordStatus(rawStatus);
        const changedArtifacts = changes?.artifacts;
        if (Array.isArray(changedArtifacts)) {
          for (const item of changedArtifacts) addArtifact(asRecord(item), s);
        }
        processed++;
        break;
      }

      case "execution.observed": {
        const upstream = asRecord(detail?.upstream);
        const entryIds = Array.isArray(upstream?.entry_ids)
          ? upstream.entry_ids
          : [];
        const entry = str(entryIds[0]);
        const kindRaw = str(detail?.kind) ?? "";
        const summary = str(detail?.summary);
        const kindText = clean(kindRaw, 60);
        const label = clean(summary, 60) || kindText || "Execution";
        const sub =
          [kindText, clean(producer, 50)].filter(Boolean).join(" · ") ||
          "Execution record";
        const running =
          /start|begin/i.test(kindRaw) &&
          !/end|finish|complete|result/i.test(kindRaw);
        const status: MissionStatus = running ? "active" : "done";
        const s = tick(`Execution: ${label}.`);

        // The real versions[0] names the upstream runtime route that answered.
        const version = Array.isArray(ev.versions)
          ? asRecord(ev.versions[0])
          : null;
        if (version) {
          const component = clean(str(version.component), 40);
          const revision = clean(str(version.revision), 40);
          if (component) {
            const routeId = `route-${idPart(component, "route", 32)}`;
            if (!byId.has(routeId)) {
              ensure(
                routeId,
                "model_route",
                component,
                revision || "Runtime route",
                L_ROVER,
                s,
                "active",
              );
              addFlow(
                `f-route-${idPart(component, "r", 32)}`,
                "rover",
                routeId,
                "routes via",
                component,
                s,
              );
            }
          }
        }

        const toolId = `tool-${idPart(entry ?? ev.event_id, "tool")}`;
        const existing = byId.get(toolId);
        if (existing) {
          existing.status = status;
          existing.sub = sub;
          if (summary) existing.label = label;
        } else {
          ensure(toolId, "tool", label, sub, L_TOOL, s, status);
          const from = byId.has("rover") ? "rover" : "outpost";
          const flow = addFlow(
            `f-runs-${safeEventId}`,
            from,
            toolId,
            "uses",
            label,
            s,
            status,
          );
          attachUsage(flow, ev.usage);
        }
        processed++;
        break;
      }

      case "tool.completed": {
        const op = str(detail?.operation) ?? "";
        if (op === "child.result") {
          const childRaw =
            str(detail?.child_task_id) ??
            str(detail?.child_agent_id) ??
            ev.event_id;
          const childState = str(detail?.status) ?? "";
          const status: MissionStatus = normalizeStatus(childState) ?? "active";
          const model = clean(str(detail?.model_id), 40);
          const label =
            clean(str(detail?.role_label), 60) ||
            clean(str(detail?.child_agent_id), 60) ||
            "Drone";
          const sub =
            clean(childState, 40) || (model ? `model ${model}` : "Reported");
          const s = tick(`${label}: ${sub}.`);
          const droneId = `drone-${idPart(childRaw, "child")}`;
          const existing = byId.get(droneId);
          if (existing) {
            existing.status = status;
            existing.sub = sub;
            if (existing.label === "Drone") existing.label = label;
          } else {
            ensure(droneId, "drone", label, sub, L_DRONE, s, status);
            const from = byId.has("rover") ? "rover" : "outpost";
            const flow = addFlow(
              `f-start-${idPart(childRaw, "child")}`,
              from,
              droneId,
              "starts",
              model,
              s,
              status,
            );
            attachUsage(flow, ev.usage);
          }
          processed++;
          break;
        }
        if (op === "watch.evidence") {
          const record = asRecord(detail?.record) ?? detail;
          const verdict = (
            str(record?.verdict) ??
            str(detail?.verdict) ??
            ""
          ).toLowerCase();
          const contract = str(record?.contract_id) ?? str(detail?.contract_id);
          const status = normalizeStatus(verdict) ?? "waiting";
          const sub =
            clean(
              [verdict || "recorded", contract ?? ""]
                .filter(Boolean)
                .join(" · "),
              60,
            ) || "recorded";
          const label = "Verification";
          const s = tick(`${label}: ${verdict || "recorded"}.`);
          const checkId = `check-${idPart(str(record?.event_id) ?? ev.event_id, "check")}`;
          const existing = byId.get(checkId);
          if (existing) {
            existing.status = status;
            existing.sub = sub;
          } else {
            ensure(checkId, "check", label, sub, L_TOOL, s, status);
            const from = byId.has("rover") ? "rover" : "outpost";
            const flow = addFlow(
              `f-check-${safeEventId}`,
              from,
              checkId,
              "runs",
              sub,
              s,
              status,
            );
            attachUsage(flow, ev.usage);
          }
          processed++;
          break;
        }
        if (op === "runtime.result") {
          const raw = str(detail?.status);
          const s = tick(
            raw ? `Runtime finished: ${clean(raw, 24)}.` : "Runtime finished.",
          );
          if (raw) recordStatus(raw);
          processed++;
          break;
        }
        // Other operation records (graph.build, graph.query, patch.exported,
        // workspace.checkpoint, hook.completed, or a future operation) are
        // tool steps named by their real operation string.
        const label = clean(op, 48) || "Tool completed";
        const s = tick(`Tool completed: ${label}.`);
        const toolId = `tool-${safeEventId}`;
        const existing = byId.get(toolId);
        if (existing) {
          existing.status = "done";
        } else {
          ensure(toolId, "tool", label, clean(producer, 60), L_TOOL, s, "done");
          const from = byId.has("rover") ? "rover" : "outpost";
          const flow = addFlow(
            `f-uses-${safeEventId}`,
            from,
            toolId,
            "uses",
            label,
            s,
            "done",
          );
          attachUsage(flow, ev.usage);
        }
        processed++;
        break;
      }

      case "research.proposed": {
        const sub = clean(
          str(detail?.query) ?? str(detail?.summary) ?? producer,
          MAX_LABEL,
        );
        const s = tick("Research proposed.");
        const toolId = `tool-${safeEventId}`;
        ensure(
          toolId,
          "tool",
          "Research",
          sub || "Research record",
          L_TOOL,
          s,
          "waiting",
        );
        const from = byId.has("rover") ? "rover" : "outpost";
        addFlow(
          `f-research-${safeEventId}`,
          from,
          toolId,
          "proposes",
          sub,
          s,
          "waiting",
        );
        processed++;
        break;
      }

      case "research.stale": {
        const s = tick("A research result is stale.");
        const sources = Array.isArray(ev.source_event_ids)
          ? ev.source_event_ids
          : [];
        for (const sourceId of sources) {
          if (typeof sourceId !== "string") continue;
          const node = byId.get(`tool-${idPart(sourceId, "x")}`);
          if (node && node.kind === "tool") node.status = "stopped";
        }
        processed++;
        break;
      }

      case "memory.revised":
      case "skill.revised": {
        const memory = ev.event_type === "memory.revised";
        const label = memory ? "Memory revised" : "Skill revised";
        const sub = clean(str(detail?.summary) ?? producer, MAX_LABEL);
        const s = tick(`${label}.`);
        const toolId = `tool-${safeEventId}`;
        ensure(toolId, "tool", label, sub || label, L_TOOL, s, "done");
        const from = byId.has("rover") ? "rover" : "outpost";
        addFlow(
          `f-revised-${safeEventId}`,
          from,
          toolId,
          memory ? "updates memory" : "updates skill",
          sub,
          s,
          "done",
        );
        processed++;
        break;
      }

      case "evaluation.completed": {
        const verdict = (
          str(detail?.verdict) ??
          str(detail?.status) ??
          ""
        ).toLowerCase();
        const status = normalizeStatus(verdict) ?? "done";
        const s = tick(`Evaluation: ${verdict || "recorded"}.`);
        const checkId = `check-${safeEventId}`;
        ensure(
          checkId,
          "check",
          "Evaluation",
          clean(verdict || producer, 60) || "recorded",
          L_TOOL,
          s,
          status,
        );
        const from = byId.has("rover") ? "rover" : "outpost";
        const flow = addFlow(
          `f-eval-${safeEventId}`,
          from,
          checkId,
          "runs",
          verdict,
          s,
          status,
        );
        attachUsage(flow, ev.usage);
        processed++;
        break;
      }

      case "training.updated": {
        const raw = str(detail?.status) ?? "";
        const status = normalizeStatus(raw) ?? "waiting";
        const s = tick(`Training: ${raw ? clean(raw, 24) : "updated"}.`);
        const toolId = `tool-${safeEventId}`;
        ensure(
          toolId,
          "tool",
          "Training",
          clean(raw || producer, 60) || "Training update",
          L_TOOL,
          s,
          status,
        );
        const from = byId.has("rover") ? "rover" : "outpost";
        addFlow(
          `f-train-${safeEventId}`,
          from,
          toolId,
          "trains",
          raw,
          s,
          status,
        );
        processed++;
        break;
      }

      case "promotion.decided": {
        const decision = (
          str(detail?.decision) ??
          str(detail?.status) ??
          ""
        ).toLowerCase();
        const status: MissionStatus = /reject|deny|fail/.test(decision)
          ? "failed"
          : /defer|pending|wait/.test(decision)
            ? "waiting"
            : "done";
        const s = tick(`Promotion: ${decision || "decided"}.`);
        const approvalId = `approval-${safeEventId}`;
        ensure(
          approvalId,
          "approval",
          "Promotion",
          clean(decision || producer, 60) || "decided",
          L_TOOL,
          s,
          status,
        );
        const from = byId.has("rover") ? "rover" : "outpost";
        addFlow(
          `f-promo-${safeEventId}`,
          from,
          approvalId,
          "asks",
          decision,
          s,
          status,
        );
        processed++;
        break;
      }

      default:
        // Unknown event types are ignored: no nodes, no flows, no steps.
        break;
    }
  }

  if (processed > 0) {
    const answerStatus: MissionStatus = lastStatus.current ?? "active";
    const s = tick("The Outpost recorded its answer.");
    ensure(
      "answer",
      "answer",
      "Answer",
      answerSub(answerStatus),
      L_ANSWER,
      s,
      answerStatus,
    );

    const drones = nodes.filter((n) => n.kind === "drone");
    const artifacts = nodes.filter((n) => n.kind === "artifact");
    const checks = nodes.filter((n) => n.kind === "check");
    const lastCheck = checks.length > 0 ? checks[checks.length - 1] : undefined;
    for (const d of drones) {
      addFlow(
        `f-report-${d.id}`,
        d.id,
        "answer",
        "reports",
        "",
        s,
        answerStatus,
      );
    }
    for (const a of artifacts) {
      addFlow(
        `f-return-${a.id}`,
        a.id,
        "answer",
        "returns",
        "",
        s,
        answerStatus,
      );
    }
    if (lastCheck) {
      addFlow(
        "f-verify",
        lastCheck.id,
        "answer",
        "verifies",
        "",
        s,
        answerStatus,
      );
    }
    if (drones.length === 0 && artifacts.length === 0 && !lastCheck) {
      const tools = nodes.filter((n) => n.kind === "tool");
      const lastTool = tools.length > 0 ? tools[tools.length - 1] : undefined;
      const from = lastTool?.id ?? (byId.has("rover") ? "rover" : "outpost");
      addFlow("f-return", from, "answer", "returns", "", s, answerStatus);
    }

    root.status = answerStatus;
    const roverNode = byId.get("rover");
    if (roverNode) {
      roverNode.status =
        answerStatus === "done" ||
        answerStatus === "failed" ||
        answerStatus === "stopped"
          ? answerStatus
          : "active";
    }
    for (const node of nodes) {
      if (node.kind === "model_route") {
        node.status =
          answerStatus === "done"
            ? "done"
            : answerStatus === "failed"
              ? "failed"
              : "active";
      }
    }
  } else {
    root.status = "waiting";
  }

  return { outpostId, steps, nodes, flows };
}

function pageLimit(pageSize: number): number {
  const n = Number.isFinite(pageSize)
    ? Math.trunc(pageSize)
    : MAX_MISSION_PAGE_SIZE;
  return Math.min(MAX_MISSION_PAGE_SIZE, Math.max(1, n));
}

/**
 * Read one cursor page of events for an Outpost. Fails closed on a page that
 * is not an array, exceeds the requested limit, holds an event for another
 * task, repeats an id, or echoes the cursor. Callers continue from
 * `page.nextCursor` until `page.events` is empty (a host may return fewer
 * events than `limit` because of a byte cap and still have more).
 */
export async function pageMissionEvents(
  source: MissionEventSource,
  outpostId: string,
  afterEventId: string | null,
  pageSize: number,
): Promise<MissionPageResult> {
  const limit = pageLimit(pageSize);
  let raw: unknown;
  try {
    raw = await source.eventsAfter(outpostId, afterEventId, limit);
  } catch {
    return { ok: false, error: "Mission event source failed." };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: "Mission event source returned an invalid page.",
    };
  }
  if (raw.length > limit) {
    return {
      ok: false,
      error: "Mission event page exceeded the requested limit.",
    };
  }
  const events: EventEnvelope[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const record = asRecord(item);
    if (!record) return { ok: false, error: "Mission event page is invalid." };
    const eventId = str(record.event_id);
    if (!eventId) return { ok: false, error: "Mission event page is invalid." };
    const ev = item as EventEnvelope;
    if (ev.task_id !== outpostId) {
      return { ok: false, error: "Mission event belongs to another Outpost." };
    }
    if (afterEventId !== null && eventId === afterEventId) {
      return { ok: false, error: "Mission event cursor did not advance." };
    }
    if (seen.has(eventId)) {
      return {
        ok: false,
        error: "Mission event page contains a duplicate event.",
      };
    }
    seen.add(eventId);
    events.push(ev);
  }
  const last = events.length > 0 ? events[events.length - 1] : undefined;
  const nextCursor = last ? last.event_id : null;
  return {
    ok: true,
    page: { events, nextCursor, hasMore: events.length === limit },
  };
}

/**
 * Read every event for an Outpost by paging until an empty page. Fails closed
 * on a repeated id or when `maxEvents` would be exceeded.
 */
export async function collectAllEvents(
  source: MissionEventSource,
  outpostId: string,
  maxEvents: number = MAX_MISSION_COLLECT_EVENTS,
): Promise<MissionCollectResult> {
  const cap = Number.isFinite(maxEvents)
    ? Math.max(1, Math.trunc(maxEvents))
    : MAX_MISSION_COLLECT_EVENTS;
  const events: EventEnvelope[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const res = await pageMissionEvents(
      source,
      outpostId,
      cursor,
      MAX_MISSION_PAGE_SIZE,
    );
    if (!res.ok) return { ok: false, error: res.error };
    pages++;
    if (res.page.events.length === 0) return { ok: true, events, pages };
    for (const ev of res.page.events) {
      if (seen.has(ev.event_id)) {
        return { ok: false, error: "Mission event stream repeated an event." };
      }
      if (events.length >= cap) {
        return { ok: false, error: "Mission event limit exceeded." };
      }
      seen.add(ev.event_id);
      events.push(ev);
    }
    cursor = res.page.nextCursor;
    if (pages > cap + 1) {
      return { ok: false, error: "Mission event paging did not settle." };
    }
  }
}

export interface MissionLiveSession {
  /** Read new pages since the last cursor and call `onGraph` when events arrived. */
  poll(): Promise<MissionPollResult>;
  stop(): void;
  isStopped(): boolean;
  error(): string | null;
  events(): readonly EventEnvelope[];
  graph(): MissionGraph;
}

/**
 * Follow-mode helper for one Outpost. Read-only: it pages new events after
 * its cursor, appends them once, and calls `onGraph` with a freshly projected
 * graph when the event list grows. If the source restarts and returns an id
 * that was already seen, the session fails closed: it never duplicates an
 * event and leaves the last graph intact.
 */
export function liveMissionSession(
  outpostId: string,
  source: MissionEventSource,
  onGraph: (graph: MissionGraph) => void,
): MissionLiveSession {
  const events: EventEnvelope[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let failed: string | null = null;
  let stopped = false;

  const currentGraph = (): MissionGraph =>
    projectMissionGraph(outpostId, events);

  return {
    async poll(): Promise<MissionPollResult> {
      if (stopped) return { ok: false, error: "Mission session is stopped." };
      if (failed) return { ok: false, error: failed };
      const before = events.length;
      let pages = 0;
      for (;;) {
        const res = await pageMissionEvents(
          source,
          outpostId,
          cursor,
          MAX_MISSION_PAGE_SIZE,
        );
        if (stopped) return { ok: false, error: "Mission session is stopped." };
        if (!res.ok) return { ok: false, error: res.error };
        if (res.page.events.length === 0) break;
        const fresh: EventEnvelope[] = [];
        for (const ev of res.page.events) {
          if (seen.has(ev.event_id)) {
            failed = "Mission event stream replayed an earlier event.";
            return { ok: false, error: failed };
          }
          fresh.push(ev);
        }
        if (events.length + fresh.length > MAX_MISSION_COLLECT_EVENTS) {
          failed = "Mission event limit exceeded.";
          return { ok: false, error: failed };
        }
        for (const ev of fresh) {
          seen.add(ev.event_id);
          events.push(ev);
        }
        cursor = res.page.nextCursor;
        pages++;
        if (pages > MAX_MISSION_COLLECT_EVENTS) {
          failed = "Mission event paging did not settle.";
          return { ok: false, error: failed };
        }
      }
      const added = events.length - before;
      if (added === 0) return { ok: true, added: 0, graph: null };
      const graph = currentGraph();
      try {
        onGraph(graph);
      } catch {
        // Listener errors never corrupt the session or the stored events.
      }
      return { ok: true, added, graph };
    },
    stop(): void {
      stopped = true;
    },
    isStopped(): boolean {
      return stopped || failed !== null;
    },
    error(): string | null {
      return failed;
    },
    events(): readonly EventEnvelope[] {
      return events;
    },
    graph(): MissionGraph {
      return currentGraph();
    },
  };
}
