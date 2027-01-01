import { createHash } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  ArtifactRef,
  EventEnvelope,
  PatchExport,
  RequestContext,
  Scope,
  Task,
} from "@mars/contracts";
import type {
  ArtifactData,
  CreateOptions,
  DescribeOptions,
  DescribeResult,
  DiffResult,
  EvidenceResult,
  ExportParams,
  InspectResult,
} from "./protocol";
import {
  serveWorkbench,
  WorkbenchError,
  type WorkbenchOperations,
} from "./server";

/**
 * A small, in-memory workbench host for local development and end-to-end
 * checks (desktop bridge X0/X1). It serves the same frozen RPC surface as
 * `serveWorkbench`, with a handful of demo tasks whose artifacts and events
 * are self-consistent. It is not a real agent runtime and never calls a model.
 */

/** Obviously fake demo token: 49 URL-safe characters, never a real secret. */
export const DEMO_TOKEN = "demo_workbench_token_not_a_real_secret_0123456789";

export const DEMO_SCOPE: Scope = {
  owner_id: "demo-owner",
  project_id: "demo-project",
};

const DEMO_TIME_MS = Date.parse("2026-11-01T12:00:00.000Z");
const WORKSPACE = { workspace_id: "demo-workspace", provider: "demo" } as const;

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function artifactRef(
  artifactId: string,
  data: string,
  mediaType = "text/plain",
): ArtifactRef {
  const bytes = Buffer.from(data, "utf8");
  return {
    artifact_id: artifactId,
    sha256: sha256Hex(bytes),
    media_type: mediaType,
    byte_length: bytes.length,
  };
}

const PARSER_BEFORE = [
  "export function parseCsv(input: string): string[][] {",
  '  return input.split("\\n").map((line) => line.split(","));',
  "}",
  "",
].join("\n");

const PARSER_FIX = [
  "export function parseCsv(input: string): string[][] {",
  "  const rows: string[][] = [];",
  "  let row: string[] = [];",
  '  let cell = "";',
  "  let quoted = false;",
  "  for (let i = 0; i < input.length; i++) {",
  "    const char = input[i];",
  "    if (quoted) {",
  "      if (char === '\"' && input[i + 1] === '\"') { cell += '\"'; i++; }",
  "      else if (char === '\"') quoted = false;",
  "      else cell += char;",
  "    } else if (char === '\"') quoted = true;",
  '    else if (char === ",") { row.push(cell); cell = ""; }',
  '    else if (char === "\\n") { row.push(cell); rows.push(row); row = []; cell = ""; }',
  '    else if (char !== "\\r") cell += char;',
  "  }",
  "  if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }",
  "  return rows;",
  "}",
  "",
].join("\n");

const PATCH_TEXT = [
  "--- a/src/csv.ts",
  "+++ b/src/csv.ts",
  "@@ -1,3 +1,5 @@",
  " export function parseCsv(input: string): string[][] {",
  '-  return input.split("\\n").map((line) => line.split(","));',
  "+  // Parse quoted fields, escaped quotes and embedded newlines.",
  "+  // (demo patch; the full parser is in the artifact)",
  " }",
  "",
].join("\n");

const PARSER_REF = artifactRef(
  "artifact-parser-fix",
  PARSER_FIX,
  "text/x-typescript",
);
const PATCH_REF = artifactRef("artifact-csv-patch", PATCH_TEXT, "text/x-diff");
const EMPTY_REF = artifactRef("artifact-event-payload", "", "application/json");
const BEFORE_REF = artifactRef(
  "artifact-csv-before",
  PARSER_BEFORE,
  "text/x-typescript",
);

function clone<T>(value: T): T {
  return structuredClone(value);
}

function budget(maxTokens = 10_000) {
  return {
    max_tokens: maxTokens,
    max_usd: 0,
    max_duration_ms: 60_000,
    max_depth: 0,
    max_concurrency: 1,
  };
}

/** A local error shaped like one the server maps to a fixed RPC error code. */
class CodedError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "CodedError";
  }
}

function normalizeScope(scope: Scope): Scope {
  return {
    owner_id: scope.owner_id,
    project_id: scope.project_id,
    ...(scope.workspace_id === undefined
      ? {}
      : { workspace_id: scope.workspace_id }),
  };
}

interface DemoTaskSpec {
  task: Task;
  events: Array<{
    eventType: EventEnvelope["event_type"];
    payload: ArtifactRef;
  }>;
}

function demoTaskSpecs(scope: Scope): DemoTaskSpec[] {
  const completed: Task = {
    schema_version: 1,
    task_id: "task-csv-parser",
    session_id: "session-csv-parser",
    scope,
    revision: 2,
    request: "Fix quoted-newline CSV parser bug",
    acceptance_criteria: ["The parser tests pass for quoted newlines"],
    budget: budget(),
    status: "completed",
    specialist_revision: null,
    artifacts: [clone(PARSER_REF)],
  };
  const pending: Task = {
    schema_version: 1,
    task_id: "task-release-notes",
    session_id: "session-release-notes",
    scope,
    revision: 0,
    request: "Summarize the release notes draft",
    acceptance_criteria: ["A short summary lists the main changes"],
    budget: budget(4_000),
    status: "pending",
    specialist_revision: null,
    artifacts: [],
  };
  const running: Task = {
    schema_version: 1,
    task_id: "task-docs-audit",
    session_id: "session-docs-audit",
    scope,
    revision: 1,
    request: "Audit the setup guide for missing steps",
    acceptance_criteria: ["Every setup step is listed in order"],
    budget: budget(8_000),
    status: "running",
    specialist_revision: null,
    artifacts: [],
  };
  return [
    {
      task: completed,
      events: [
        { eventType: "task.created", payload: EMPTY_REF },
        { eventType: "execution.observed", payload: BEFORE_REF },
        { eventType: "tool.completed", payload: PATCH_REF },
        { eventType: "task.updated", payload: PARSER_REF },
      ],
    },
    {
      task: pending,
      events: [{ eventType: "task.created", payload: EMPTY_REF }],
    },
    {
      task: running,
      events: [
        { eventType: "task.created", payload: EMPTY_REF },
        { eventType: "execution.observed", payload: EMPTY_REF },
        { eventType: "tool.completed", payload: EMPTY_REF },
      ],
    },
  ];
}

export function createDemoOperations(scopeInput: Scope): WorkbenchOperations {
  const scope = normalizeScope(scopeInput);
  const specs = demoTaskSpecs(scope);
  const tasks = new Map<string, Task>();
  const events = new Map<string, EventEnvelope[]>();
  const artifacts = new Map<string, Uint8Array>();
  const launchKeys = new Map<string, string>();
  const steers = new Map<string, string[]>();
  let clockTick = 0;

  artifacts.set(PARSER_REF.artifact_id, Buffer.from(PARSER_FIX, "utf8"));
  artifacts.set(PATCH_REF.artifact_id, Buffer.from(PATCH_TEXT, "utf8"));
  artifacts.set(BEFORE_REF.artifact_id, Buffer.from(PARSER_BEFORE, "utf8"));

  function eventFor(
    task: Task,
    eventType: EventEnvelope["event_type"],
    payload: ArtifactRef,
  ): EventEnvelope {
    const list = events.get(task.task_id) ?? [];
    const last = list.at(-1);
    clockTick += 1;
    return {
      schema_version: 1,
      event_id: `${task.task_id}-ev-${list.length + 1}`,
      scope: clone(task.scope),
      session_id: task.session_id,
      task_id: task.task_id,
      occurred_at: new Date(DEMO_TIME_MS + clockTick * 1_000).toISOString(),
      event_type: eventType,
      parent_event_id: last ? last.event_id : null,
      run_id: `run-${task.task_id}`,
      producer: "demo-host",
      versions: [{ component: "demo-host", revision: "1" }],
      payload: clone(payload),
      source_event_ids: [],
      access: "private",
    };
  }

  function appendEvent(
    task: Task,
    eventType: EventEnvelope["event_type"],
    payload: ArtifactRef = EMPTY_REF,
  ): EventEnvelope {
    const event = eventFor(task, eventType, payload);
    const list = events.get(task.task_id) ?? [];
    list.push(event);
    events.set(task.task_id, list);
    return event;
  }

  for (const spec of specs) {
    tasks.set(spec.task.task_id, spec.task);
    events.set(spec.task.task_id, []);
    for (const item of spec.events) {
      appendEvent(spec.task, item.eventType, item.payload);
    }
  }

  function requireTask(taskId: string): Task {
    const task = tasks.get(taskId);
    if (!task) throw new WorkbenchError("not_found");
    return task;
  }

  function workspaceRef(task: Task) {
    return {
      workspace_id: WORKSPACE.workspace_id,
      provider: WORKSPACE.provider,
      revision: String(task.revision),
    };
  }

  function isTerminal(task: Task): boolean {
    return (
      task.status === "completed" ||
      task.status === "cancelled" ||
      task.status === "failed"
    );
  }

  return {
    scope,

    async describe(_options?: DescribeOptions): Promise<DescribeResult> {
      return {
        scope: clone(scope),
        workspaceLabel: "Demo workbench",
        capabilities: { execute: false, checkpoint: true },
      };
    },

    async create(
      _context: RequestContext,
      task: Task,
      options?: CreateOptions,
    ): Promise<Task> {
      if (
        task.scope.owner_id !== scope.owner_id ||
        task.scope.project_id !== scope.project_id ||
        task.scope.workspace_id !== scope.workspace_id
      )
        throw new WorkbenchError("forbidden");
      const launchKey = options?.launch_key;
      if (launchKey !== undefined) {
        const existing = launchKeys.get(launchKey);
        if (existing !== undefined) return clone(requireTask(existing));
      }
      if (tasks.has(task.task_id)) throw new WorkbenchError("conflict");
      const stored = clone(task);
      tasks.set(stored.task_id, stored);
      events.set(stored.task_id, []);
      steers.set(stored.task_id, []);
      if (launchKey !== undefined) launchKeys.set(launchKey, stored.task_id);
      appendEvent(stored, "task.created");
      return clone(stored);
    },

    async list(_context: RequestContext): Promise<Task[]> {
      return [...tasks.values()].map(clone);
    },

    async inspect(
      _context: RequestContext,
      taskId: string,
    ): Promise<InspectResult> {
      return clone(requireTask(taskId));
    },

    async start(
      _context: RequestContext,
      params: { task_id: string; expected_revision: number },
    ): Promise<Task> {
      const task = requireTask(params.task_id);
      if (task.revision !== params.expected_revision)
        throw new WorkbenchError("conflict");
      if (task.status !== "pending" && task.status !== "paused")
        throw new WorkbenchError("conflict");
      task.status = "running";
      task.revision += 1;
      appendEvent(task, "task.updated");
      return clone(task);
    },

    async resume(
      _context: RequestContext,
      taskId: string,
      revision: number,
    ): Promise<Task> {
      const task = requireTask(taskId);
      if (task.revision !== revision || task.status !== "paused")
        throw new WorkbenchError("conflict");
      task.status = "running";
      task.revision += 1;
      appendEvent(task, "task.updated");
      return clone(task);
    },

    async steer(
      _context: RequestContext,
      taskId: string,
      instruction: string,
    ): Promise<void> {
      const task = requireTask(taskId);
      if (isTerminal(task)) throw new WorkbenchError("conflict");
      const list = steers.get(taskId) ?? [];
      list.push(instruction);
      steers.set(taskId, list);
      task.revision += 1;
      appendEvent(task, "task.updated");
    },

    async cancel(_context: RequestContext, taskId: string): Promise<void> {
      const task = requireTask(taskId);
      if (isTerminal(task)) throw new WorkbenchError("conflict");
      task.status = "cancelled";
      task.revision += 1;
      appendEvent(task, "task.updated");
    },

    async events(
      _context: RequestContext,
      taskId: string,
      cursor?: string,
    ): Promise<EventEnvelope[]> {
      requireTask(taskId);
      const list = events.get(taskId) ?? [];
      if (cursor === undefined) return clone(list);
      const index = list.findIndex((event) => event.event_id === cursor);
      if (index < 0) throw new CodedError("unknown_cursor");
      return clone(list.slice(index + 1));
    },

    async artifact(
      _context: RequestContext,
      taskId: string,
      ref: ArtifactRef,
    ): Promise<ArtifactData> {
      const task = requireTask(taskId);
      const known = task.artifacts.find(
        (item) =>
          item.artifact_id === ref.artifact_id && item.sha256 === ref.sha256,
      );
      const bytes = known ? artifacts.get(known.artifact_id) : undefined;
      if (!known || !bytes) throw new WorkbenchError("not_found");
      return {
        data_base64: Buffer.from(bytes).toString("base64"),
        media_type: known.media_type,
      };
    },

    async diff(_context: RequestContext, taskId: string): Promise<DiffResult> {
      const task = requireTask(taskId);
      return task.task_id === "task-csv-parser"
        ? {
            files: [
              { path: "src/csv.ts", status: "modified", patch: PATCH_TEXT },
            ],
          }
        : { files: [] };
    },

    async evidence(
      _context: RequestContext,
      taskId: string,
      _includeHostVerification?: boolean,
    ): Promise<EvidenceResult> {
      const task = requireTask(taskId);
      return {
        task_revision: task.revision,
        workspace: workspaceRef(task),
        diff_sha256: PATCH_REF.sha256,
        verify_records: [],
      };
    },

    async checkpoint(
      _context: RequestContext,
      taskId: string,
    ): Promise<{
      checkpoint_id: string;
      workspace: { workspace_id: string; provider: string; revision: string };
      artifact: ArtifactRef;
    }> {
      const task = requireTask(taskId);
      return {
        checkpoint_id: `checkpoint-${task.task_id}`,
        workspace: workspaceRef(task),
        artifact: clone(PARSER_REF),
      };
    },

    async verification(_context: RequestContext, taskId: string) {
      requireTask(taskId);
      return {
        candidate: null,
        state: "unverified" as const,
        record: null,
        reasons: [],
        records: [],
      };
    },

    async export(
      _context: RequestContext,
      params: ExportParams,
    ): Promise<PatchExport> {
      const task = requireTask(params.task_id);
      if (
        String(task.revision) !== params.expected_revision ||
        PATCH_REF.sha256 !== params.expected_patch_sha256
      )
        throw new WorkbenchError("conflict");
      return {
        candidate: {
          workspace_id: WORKSPACE.workspace_id,
          provider: WORKSPACE.provider,
          revision: String(task.revision),
        },
        patch_sha256: PATCH_REF.sha256,
        artifact: clone(PATCH_REF),
        files: 1,
        verification: "unverified",
        verified: false,
        verdict_run_id: null,
        round_trip: {
          status: "unavailable",
          reason: "The demo host does not reconstruct patches.",
        },
        unsupported: [],
      };
    },

    async restore(
      _context: RequestContext,
      taskId: string,
      _checkpointId: string,
      _revision: string,
    ) {
      const task = requireTask(taskId);
      return workspaceRef(task);
    },
  };
}

export interface DemoHostOptions {
  port?: number;
  token?: string;
  connectionPath?: string;
  scope?: Scope;
}

export interface DemoHost {
  server: ReturnType<typeof serveWorkbench>;
  url: string;
  token: string;
  scope: Scope;
  connectionPath?: string;
  stop(): Promise<void>;
}

/**
 * Starts the demo host on loopback (`127.0.0.1`) and, when `connectionPath`
 * is given, writes a 0600 `connection.json` that local clients can read.
 * `stop()` closes the server and removes the connection file it wrote.
 */
export async function startDemoHost(
  options: DemoHostOptions = {},
): Promise<DemoHost> {
  const token = options.token ?? DEMO_TOKEN;
  const scope = normalizeScope(options.scope ?? DEMO_SCOPE);
  const server = serveWorkbench({
    api: createDemoOperations(scope),
    token,
    port: options.port ?? 0,
  });
  const port = server.port;
  if (port === undefined) {
    await server.stop(true);
    throw new Error("The demo host did not bind a port.");
  }
  const url = `http://127.0.0.1:${port}`;
  let wroteConnection = false;
  if (options.connectionPath !== undefined) {
    try {
      await mkdir(dirname(options.connectionPath), { recursive: true });
      const body = JSON.stringify({
        schema_version: 1,
        url,
        token,
        scope,
      });
      await writeFile(options.connectionPath, body, { mode: 0o600 });
      await chmod(options.connectionPath, 0o600);
      wroteConnection = true;
    } catch (error) {
      await server.stop(true).catch(() => {});
      throw error;
    }
  }
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await server.stop(true);
    } finally {
      if (wroteConnection && options.connectionPath !== undefined) {
        await rm(options.connectionPath, { force: true }).catch(() => {});
      }
    }
  };
  return {
    server,
    url,
    token,
    scope,
    ...(options.connectionPath === undefined
      ? {}
      : { connectionPath: options.connectionPath }),
    stop,
  };
}
