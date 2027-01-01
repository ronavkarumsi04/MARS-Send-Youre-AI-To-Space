import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef, RequestContext, Scope, Task } from "@mars/contracts";
import { parseConnectionFile } from "@mars/contracts/connection-file";
import {
  createDemoOperations,
  DEMO_TOKEN,
  type DemoHost,
  startDemoHost,
} from "./demo-host";

const scope: Scope = { owner_id: "demo-owner", project_id: "demo-project" };
const context: RequestContext = {
  schema_version: 1,
  scope,
  request_id: "request-1",
};
const hosts: DemoHost[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mars-demo-host-"));
  tempDirs.push(dir);
  return dir;
}

interface RpcEnvelope {
  result?: unknown;
  error?: { code: string; message: string };
}

async function rpc(
  host: DemoHost,
  body: unknown,
  options: { token?: string | null; path?: string; method?: string } = {},
): Promise<{ status: number; body: RpcEnvelope }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (options.token !== null) {
    headers.authorization = `Bearer ${options.token ?? host.token}`;
  }
  const init: RequestInit = {
    method: options.method ?? "POST",
    headers,
    ...(options.method === "GET" ? {} : { body: JSON.stringify(body) }),
  };
  const response = await fetch(`${host.url}${options.path ?? "/v1/rpc"}`, init);
  return {
    status: response.status,
    body: (await response.json()) as RpcEnvelope,
  };
}

const call = (host: DemoHost, method: string, params: unknown) =>
  rpc(host, { method, context, params });

const callResult = async (
  host: DemoHost,
  method: string,
  params: unknown,
): Promise<unknown> => {
  const response = await call(host, method, params);
  expect(response.status).toBe(200);
  expect(Object.keys(response.body)).toEqual(["result"]);
  return response.body.result;
};

function pendingTask(overrides: Partial<Task> = {}): Task {
  return {
    schema_version: 1,
    task_id: "task-new-note",
    session_id: "session-new-note",
    scope,
    revision: 0,
    request: "Write the migration note",
    acceptance_criteria: ["The note lists every migration step"],
    budget: {
      max_tokens: 5_000,
      max_usd: 0,
      max_duration_ms: 30_000,
      max_depth: 0,
      max_concurrency: 1,
    },
    status: "pending",
    specialist_revision: null,
    artifacts: [],
    ...overrides,
  };
}

test("startDemoHost binds an ephemeral loopback port and answers workbench.describe", async () => {
  const host = await startDemoHost();
  hosts.push(host);
  expect(host.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(Number(new URL(host.url).port)).toBeGreaterThan(0);
  expect(host.token).toBe(DEMO_TOKEN);
  expect(host.connectionPath).toBeUndefined();

  const response = await rpc(host, {
    method: "workbench.describe",
    params: {},
  });
  expect(response.status).toBe(200);
  expect(Object.keys(response.body)).toEqual(["result"]);
  expect(response.body.result).toEqual({
    scope,
    workspaceLabel: "Demo workbench",
    capabilities: { execute: false, checkpoint: true },
  });
});

test("requests without a valid bearer token are rejected with 401", async () => {
  const host = await startDemoHost();
  hosts.push(host);
  const missing = await rpc(
    host,
    { method: "workbench.describe", params: {} },
    { token: null },
  );
  expect(missing.status).toBe(401);
  expect(missing.body).toEqual({
    error: {
      code: "unauthorized",
      message: "A valid workbench token is required.",
    },
  });

  const wrong = await rpc(host, {
    method: "tasks.list",
    context,
    params: {},
  });
  expect(wrong.status).toBe(200);

  const bad = await rpc(
    host,
    { method: "tasks.list", context, params: {} },
    { token: "wrong_token_not_a_real_secret_0123456789" },
  );
  expect(bad.status).toBe(401);
  expect(bad.body.error?.code).toBe("unauthorized");
});

test("only POST /v1/rpc is served and unknown methods fail closed", async () => {
  const host = await startDemoHost();
  hosts.push(host);

  const get = await rpc(host, {}, { method: "GET", path: "/v1/rpc" });
  expect(get.status).toBe(404);
  expect(get.body.error?.code).toBe("not_found");

  const other = await rpc(
    host,
    { method: "tasks.list", context, params: {} },
    {
      path: "/other",
    },
  );
  expect(other.status).toBe(404);

  const unknown = await call(host, "demo.nope", {});
  expect(unknown.status).toBe(400);
  expect(unknown.body.error?.code).toBe("invalid_request");
});

test("tasks.list returns the demo tasks and tasks.inspect returns full rows", async () => {
  const host = await startDemoHost();
  hosts.push(host);

  const tasks = (await callResult(host, "tasks.list", {})) as Task[];
  expect(tasks.map((task) => task.task_id)).toEqual([
    "task-csv-parser",
    "task-release-notes",
    "task-docs-audit",
  ]);
  expect(tasks.map((task) => task.status)).toEqual([
    "completed",
    "pending",
    "running",
  ]);
  for (const task of tasks) expect(task.scope).toEqual(scope);

  const inspected = (await callResult(host, "tasks.inspect", {
    task_id: "task-csv-parser",
  })) as Task;
  expect(inspected.status).toBe("completed");
  expect(inspected.artifacts).toHaveLength(1);
  expect(inspected.artifacts[0]?.media_type).toBe("text/x-typescript");

  const missing = await call(host, "tasks.inspect", {
    task_id: "task-does-not-exist",
  });
  expect(missing.status).toBe(404);
  expect(missing.body.error?.code).toBe("not_found");
});

test("tasks.events pages with after_event_id, returns [] at the end, and fails closed on unknown cursors", async () => {
  const host = await startDemoHost();
  hosts.push(host);

  const first = (await callResult(host, "tasks.events", {
    task_id: "task-csv-parser",
  })) as Array<{ event_id: string; event_type: string }>;
  expect(first.map((event) => event.event_id)).toEqual([
    "task-csv-parser-ev-1",
    "task-csv-parser-ev-2",
    "task-csv-parser-ev-3",
    "task-csv-parser-ev-4",
  ]);
  expect(first.map((event) => event.event_type)).toEqual([
    "task.created",
    "execution.observed",
    "tool.completed",
    "task.updated",
  ]);

  const received: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const events = (await callResult(host, "tasks.events", {
      task_id: "task-csv-parser",
      ...(cursor === undefined ? {} : { after_event_id: cursor }),
    })) as Array<{ event_id: string }>;
    if (events.length === 0) break;
    for (const event of events) {
      expect(received).not.toContain(event.event_id);
      expect(event.event_id).not.toBe(cursor);
      received.push(event.event_id);
    }
    cursor = received.at(-1);
  }
  expect(received).toEqual(first.map((event) => event.event_id));

  const empty = await callResult(host, "tasks.events", {
    task_id: "task-csv-parser",
    after_event_id: first.at(-1)?.event_id,
  });
  expect(empty).toEqual([]);

  const bogus = await call(host, "tasks.events", {
    task_id: "task-csv-parser",
    after_event_id: "not-an-event",
  });
  expect(bogus.status).toBe(400);
  expect(bogus.body.error?.code).toBe("invalid_request");

  const missing = await call(host, "tasks.events", { task_id: "task-nope" });
  expect(missing.status).toBe(404);
});

test("tasks.create then tasks.start moves a new pending task to running with the next revision", async () => {
  const host = await startDemoHost();
  hosts.push(host);

  const created = (await callResult(host, "tasks.create", {
    task: pendingTask(),
  })) as Task;
  expect(created).toEqual(pendingTask());
  expect(created.status).toBe("pending");
  expect(created.revision).toBe(0);

  const list = (await callResult(host, "tasks.list", {})) as Task[];
  expect(list.map((task) => task.task_id)).toContain("task-new-note");

  const stale = await call(host, "tasks.start", {
    task_id: "task-new-note",
    expected_revision: 3,
    approvals: { read: true, write: true, execute: false },
  });
  expect(stale.status).toBe(409);
  expect(stale.body.error?.code).toBe("conflict");

  const started = (await callResult(host, "tasks.start", {
    task_id: "task-new-note",
    expected_revision: 0,
    approvals: { read: true, write: true, execute: false },
  })) as Task;
  expect(started.status).toBe("running");
  expect(started.revision).toBe(1);

  const again = await call(host, "tasks.start", {
    task_id: "task-new-note",
    expected_revision: 1,
    approvals: { read: true, write: true, execute: false },
  });
  expect(again.status).toBe(409);

  const events = (await callResult(host, "tasks.events", {
    task_id: "task-new-note",
  })) as Array<{ event_type: string }>;
  expect(events.map((event) => event.event_type)).toEqual([
    "task.created",
    "task.updated",
  ]);

  // A launch key replays the same stored task instead of creating a second one.
  const firstKeyed = (await callResult(host, "tasks.create", {
    task: pendingTask({ task_id: "task-keyed", session_id: "session-keyed" }),
    launch_key: "launch-key-1",
  })) as Task;
  const replayed = (await callResult(host, "tasks.create", {
    task: pendingTask({ task_id: "task-keyed", session_id: "session-keyed" }),
    launch_key: "launch-key-1",
  })) as Task;
  expect(replayed).toEqual(firstKeyed);
  const duplicate = await call(host, "tasks.create", {
    task: pendingTask({ task_id: "task-keyed", session_id: "session-keyed" }),
  });
  expect(duplicate.status).toBe(409);

  for (const bad of [
    {
      method: "tasks.create",
      params: { task: pendingTask({ acceptance_criteria: [] }) },
    },
    {
      method: "tasks.create",
      params: { task: pendingTask({ status: "running" }) },
    },
  ]) {
    const response = await rpc(host, { ...bad, context });
    expect(response.status).toBe(400);
  }
});

test("tasks.steer and tasks.cancel update the task and record events", async () => {
  const host = await startDemoHost();
  hosts.push(host);

  const before = (await callResult(host, "tasks.inspect", {
    task_id: "task-docs-audit",
  })) as Task;
  expect(before.status).toBe("running");

  const steered = await call(host, "tasks.steer", {
    task_id: "task-docs-audit",
    instruction: "Check the Windows steps again.",
  });
  expect(steered.status).toBe(200);
  expect(steered.body).toEqual({ result: null });

  const cancelled = await call(host, "tasks.cancel", {
    task_id: "task-docs-audit",
  });
  expect(cancelled.status).toBe(200);
  expect(cancelled.body).toEqual({ result: null });

  const afterTask = (await callResult(host, "tasks.inspect", {
    task_id: "task-docs-audit",
  })) as Task;
  expect(afterTask.status).toBe("cancelled");
  expect(afterTask.revision).toBe(before.revision + 2);

  const events = (await callResult(host, "tasks.events", {
    task_id: "task-docs-audit",
  })) as Array<{ event_type: string }>;
  expect(events.map((event) => event.event_type)).toEqual([
    "task.created",
    "execution.observed",
    "tool.completed",
    "task.updated",
    "task.updated",
  ]);

  const cancelAgain = await call(host, "tasks.cancel", {
    task_id: "task-docs-audit",
  });
  expect(cancelAgain.status).toBe(409);

  const steerMissing = await call(host, "tasks.steer", {
    task_id: "task-nope",
    instruction: "hello",
  });
  expect(steerMissing.status).toBe(404);

  const cancelCompleted = await call(host, "tasks.cancel", {
    task_id: "task-csv-parser",
  });
  expect(cancelCompleted.status).toBe(409);
});

test("tasks.artifact returns matching bytes and tasks.diff returns the demo patch", async () => {
  const host = await startDemoHost();
  hosts.push(host);

  const task = (await callResult(host, "tasks.inspect", {
    task_id: "task-csv-parser",
  })) as Task;
  const ref = task.artifacts[0] as ArtifactRef;
  const data = (await callResult(host, "tasks.artifact", {
    task_id: "task-csv-parser",
    artifact: ref,
  })) as { data_base64: string; media_type: string };
  const bytes = Buffer.from(data.data_base64, "base64");
  expect(data.media_type).toBe("text/x-typescript");
  expect(bytes.byteLength).toBe(ref.byte_length);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(ref.sha256);
  expect(bytes.toString("utf8")).toContain("parseCsv");

  const wrongHash = await call(host, "tasks.artifact", {
    task_id: "task-csv-parser",
    artifact: { ...ref, sha256: "0".repeat(64) },
  });
  expect(wrongHash.status).toBe(404);

  const pendingArtifact = await call(host, "tasks.artifact", {
    task_id: "task-release-notes",
    artifact: ref,
  });
  expect(pendingArtifact.status).toBe(404);

  const diff = (await callResult(host, "tasks.diff", {
    task_id: "task-csv-parser",
  })) as { files: Array<{ path: string; status: string; patch: string }> };
  expect(diff.files).toHaveLength(1);
  expect(diff.files[0]?.path).toBe("src/csv.ts");
  expect(diff.files[0]?.status).toBe("modified");
  expect(diff.files[0]?.patch).toContain("src/csv.ts");

  const emptyDiff = (await callResult(host, "tasks.diff", {
    task_id: "task-release-notes",
  })) as { files: unknown[] };
  expect(emptyDiff.files).toEqual([]);
});

test("startDemoHost writes a strict 0600 connection file and removes it on stop", async () => {
  const dir = await tempDir();
  const connectionPath = join(dir, "nested", "connection.json");
  const host = await startDemoHost({ connectionPath });
  hosts.push(host);
  expect(host.connectionPath).toBe(connectionPath);

  const info = await stat(connectionPath);
  if (process.platform !== "win32") {
    expect(info.mode & 0o777).toBe(0o600);
  }
  const bytes = new Uint8Array(await readFile(connectionPath));
  const parsed = parseConnectionFile(bytes);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.connection.url).toBe(host.url);
    expect(parsed.connection.token).toBe(host.token);
    expect(parsed.connection.scope).toEqual(scope);
  }
  const raw = JSON.parse(Buffer.from(bytes).toString("utf8"));
  expect(Object.keys(raw).sort()).toEqual([
    "schema_version",
    "scope",
    "token",
    "url",
  ]);
  expect(raw.schema_version).toBe(1);

  await host.stop();
  await expect(stat(connectionPath)).rejects.toThrow();
  // A second stop is harmless.
  await host.stop();
});

test("two demo hosts use different ports and separate task stores", async () => {
  const first = await startDemoHost();
  const second = await startDemoHost();
  hosts.push(first, second);
  expect(first.url).not.toBe(second.url);

  await callResult(first, "tasks.create", {
    task: pendingTask({ task_id: "task-first-only" }),
  });
  const firstList = (await callResult(first, "tasks.list", {})) as Task[];
  const secondList = (await callResult(second, "tasks.list", {})) as Task[];
  expect(firstList.map((task) => task.task_id)).toContain("task-first-only");
  expect(secondList.map((task) => task.task_id)).not.toContain(
    "task-first-only",
  );
});

test("evidence, checkpoint, verification, export and restore return valid results", async () => {
  const host = await startDemoHost();
  hosts.push(host);

  const evidence = (await callResult(host, "tasks.evidence", {
    task_id: "task-csv-parser",
  })) as { task_revision: number; verify_records: unknown[] };
  expect(evidence.task_revision).toBe(2);
  expect(evidence.verify_records).toEqual([]);

  const checkpoint = (await callResult(host, "tasks.checkpoint", {
    task_id: "task-csv-parser",
  })) as {
    checkpoint_id: string;
    workspace: { revision: string };
  };
  expect(checkpoint.checkpoint_id).toBe("checkpoint-task-csv-parser");
  expect(checkpoint.workspace.revision).toBe("2");

  const verification = (await callResult(host, "tasks.verification", {
    task_id: "task-csv-parser",
    include_check_logs: true,
  })) as { state: string; records: unknown[] };
  expect(verification.state).toBe("unverified");
  expect(verification.records).toEqual([]);

  const diff = (await callResult(host, "tasks.diff", {
    task_id: "task-csv-parser",
  })) as { files: Array<{ patch: string }> };
  const patch = diff.files[0]?.patch ?? "";
  const patchSha = createHash("sha256").update(patch).digest("hex");
  const exported = (await callResult(host, "tasks.export", {
    task_id: "task-csv-parser",
    expected_revision: "2",
    expected_patch_sha256: patchSha,
  })) as {
    patch_sha256: string;
    artifact: { sha256: string };
    verified: boolean;
    round_trip: { status: string };
  };
  expect(exported.patch_sha256).toBe(patchSha);
  expect(exported.artifact.sha256).toBe(patchSha);
  expect(exported.verified).toBe(false);
  expect(exported.round_trip.status).toBe("unavailable");

  const staleExport = await call(host, "tasks.export", {
    task_id: "task-csv-parser",
    expected_revision: "2",
    expected_patch_sha256: "0".repeat(64),
  });
  expect(staleExport.status).toBe(409);

  const restored = (await callResult(host, "tasks.restore", {
    task_id: "task-csv-parser",
    checkpoint_id: checkpoint.checkpoint_id,
    expected_revision: "2",
  })) as { workspace_id: string; provider: string; revision: string };
  expect(restored).toEqual({
    workspace_id: "demo-workspace",
    provider: "demo",
    revision: "2",
  });
});

test("createDemoOperations is a plain in-memory API usable without a server", async () => {
  const api = createDemoOperations(scope);
  const described = await api.describe();
  expect(described.scope).toEqual(scope);
  const listed = await api.list(context);
  expect(listed).toHaveLength(3);
  const created = await api.create(context, pendingTask());
  expect(created.task_id).toBe("task-new-note");
  expect(await api.events(context, "task-new-note")).toHaveLength(1);
});
