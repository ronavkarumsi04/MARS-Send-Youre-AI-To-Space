import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { EventEnvelope, Scope, Task } from "@mars/contracts";
import { MarsClient } from "../../../apps/vscode/src/client";
import { HttpRpcTransport } from "../../../apps/vscode/src/rpc";
import {
  serveWorkbench,
  WorkbenchError,
  type WorkbenchOperations,
} from "./server";

const token = "test_workbench_token_not_a_real_secret_123456";
const scope: Scope = { owner_id: "owner", project_id: "project" };
const context = { schema_version: 1, scope, request_id: "request-1" };
const artifact = {
  artifact_id: "artifact",
  sha256: createHash("sha256").update("").digest("hex"),
  media_type: "text/plain",
  byte_length: 0,
};
const workspace = {
  workspace_id: "isolated",
  provider: "test",
  revision: "r1",
};
const checkpoint = { checkpoint_id: "checkpoint", workspace, artifact };
const evidenceRecord = {
  event_id: "evidence-1",
  verdict: "pass" as const,
  assurance: "isolated_local" as const,
  verified: true,
  contract_id: "contract",
  recorded_at: "2026-11-01T12:00:00.000Z",
  workspace_id: workspace.workspace_id,
  workspace_revision: "r1",
  diff_sha256: "a".repeat(64),
  stale: false,
};
const evidence = {
  task_revision: 0,
  workspace,
  diff_sha256: "a".repeat(64),
  verify_records: [evidenceRecord],
};
const task: Task = {
  schema_version: 1,
  task_id: "task",
  session_id: "session",
  scope,
  revision: 0,
  request: "Update the fixture",
  acceptance_criteria: ["The tests pass"],
  budget: {
    max_tokens: 10_000,
    max_usd: 0,
    max_duration_ms: 10_000,
    max_depth: 0,
    max_concurrency: 1,
  },
  status: "pending",
  specialist_revision: null,
  artifacts: [],
};
const servers: ReturnType<typeof serveWorkbench>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

test("event backlogs page by serialized bytes and count, preserving cursor progress without duplicates or skips", async () => {
  const backlog: EventEnvelope[] = Array.from(
    { length: 10500 },
    (_, index) => ({
      schema_version: 1,
      event_id: `event-${index}`,
      scope,
      session_id: "session",
      task_id: "task",
      occurred_at: "2026-11-01T12:00:00.000Z",
      event_type: "execution.observed",
      parent_event_id: index ? `event-${index - 1}` : null,
      run_id: "run",
      producer: index < 2 ? "界".repeat(700000) : "fixture",
      versions: [{ component: "fixture", revision: "1" }],
      payload: artifact,
      source_event_ids: [],
      access: "private",
    }),
  );
  const { url } = fixture({
    async events(_context, _taskId, cursor) {
      return backlog.slice(
        cursor === undefined ? 0 : Number(cursor.slice(6)) + 1,
      );
    },
  });
  const client = new MarsClient(
    new HttpRpcTransport({ rpcUrl: url, getToken: async () => token }),
  );
  await client.describe();
  const received: string[] = [];
  let pages = 0;
  while (true) {
    const page = await client.events("task", received.at(-1));
    expect(
      Buffer.byteLength(JSON.stringify({ result: page })),
    ).toBeLessThanOrEqual(4 * 1024 * 1024);
    if (page.length === 0) break;
    if (pages === 0) expect(page).toHaveLength(1);
    expect(page.length).toBeLessThanOrEqual(1000);
    pages++;
    received.push(...page.map((event) => event.event_id));
    if (pages > 20) throw new Error("Cursor did not advance");
  }
  expect(pages).toBeGreaterThan(2);
  expect(received).toEqual(backlog.map((event) => event.event_id));
});

test("an individually oversized event fails closed rather than silently skipping it", async () => {
  const { send } = fixture({
    async events() {
      return [
        {
          schema_version: 1,
          event_id: "large-event",
          scope,
          session_id: "session",
          task_id: "task",
          occurred_at: "2026-11-01T12:00:00.000Z",
          event_type: "execution.observed",
          parent_event_id: null,
          run_id: "run",
          producer: "x".repeat(4 * 1024 * 1024),
          versions: [{ component: "fixture", revision: "1" }],
          payload: artifact,
          source_event_ids: [],
          access: "private",
        },
      ];
    },
  });
  const response = await send({
    method: "tasks.events",
    context,
    params: { task_id: "task" },
  });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ error: { code: "too_large" } });
});

function fixture(overrides: Partial<WorkbenchOperations> = {}) {
  const calls: string[] = [];
  const api: WorkbenchOperations = {
    scope,
    async describe() {
      calls.push("describe");
      return {
        scope,
        workspaceLabel: "fixture",
        capabilities: { execute: false, checkpoint: true },
      };
    },
    async create(_context, input) {
      calls.push("create");
      return input;
    },
    async list() {
      calls.push("list");
      return [task];
    },
    async inspect() {
      calls.push("inspect");
      return task;
    },
    async start() {
      calls.push("start");
      return { ...task, status: "running", revision: 1 };
    },
    async resume() {
      calls.push("resume");
      return { ...task, status: "running", revision: 3 };
    },
    async steer() {
      calls.push("steer");
    },
    async cancel() {
      calls.push("cancel");
    },
    async events() {
      calls.push("events");
      return [];
    },
    async artifact() {
      calls.push("artifact");
      return { data_base64: "", media_type: "text/plain" };
    },
    async diff() {
      calls.push("diff");
      return { files: [] };
    },
    async evidence() {
      calls.push("evidence");
      return evidence;
    },
    async checkpoint() {
      calls.push("checkpoint");
      return checkpoint;
    },
    async verification() {
      calls.push("verification");
      return {
        candidate: null,
        state: "unverified" as const,
        record: null,
        reasons: [],
        records: [],
      };
    },
    async export() {
      calls.push("export");
      throw new Error("fixture: export is not exercised here");
    },
    async restore() {
      calls.push("restore");
      return workspace;
    },
    ...overrides,
  };
  const server = serveWorkbench({ api, token, port: 0 });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}/v1/rpc`;
  const send = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  return { server, api, calls, url, send };
}

test("execution prewarm dispatches only a scoped request with empty params", async () => {
  let calls = 0;
  const { send } = fixture({
    async prewarmExecution() {
      calls++;
    },
  });
  const request = { method: "execution.prewarm", context, params: {} };
  expect(
    (await send({ ...request, params: { prompt: "ignored" } })).status,
  ).toBe(400);
  expect(
    (
      await send({
        ...request,
        context: { ...context, scope: { ...scope, project_id: "other" } },
      })
    ).status,
  ).toBe(403);
  expect(calls).toBe(0);
  const response = await send(request);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ result: null });
  expect(calls).toBe(1);
});

test("bot session RPC strictly dispatches catalogs, folder changes, and launch selections", async () => {
  const now = "2026-11-01T12:00:00.000Z";
  const folder = {
    folder_id: "folder",
    bot_id: "bot",
    name: "Work",
    icon: "folder",
    sort_order: 0,
    created_at: now,
    updated_at: now,
  };
  const { send } = fixture({
    async listModels() {
      return { default_model_id: null, models: [] };
    },
    async list() {
      return [
        {
          ...task,
          created_by_kind: "bot",
          created_by_bot_id: "bot",
          folder_id: "folder",
          requested_model_id: "model",
          requested_skill_ids: ["skill"],
          title: "Bot task",
          updated_at: now,
        },
      ];
    },
    async listFolders(_, bot) {
      return bot === "bot" ? [folder] : [];
    },
    async createFolder(_, input) {
      const {
        name,
        bot_id,
        icon = folder.icon,
        sort_order = folder.sort_order,
      } = input;
      return { ...folder, name, bot_id, icon, sort_order };
    },
    async updateFolder(_, _id, patch) {
      const {
        name = folder.name,
        icon = folder.icon,
        sort_order = folder.sort_order,
      } = patch;
      return { ...folder, name, icon, sort_order };
    },
    async reorderFolders(_, _bot, ids) {
      return ids.includes(folder.folder_id) ? [folder] : [];
    },
    async deleteFolder() {},
    async assignTaskFolder(_, _id, folder_id) {
      return { ...task, folder_id };
    },
    async create(_, input) {
      return input;
    },
    async start(_, input) {
      expect(input.skill_ids).toEqual(["selected"]);
      return { ...task, status: "running", revision: 1 };
    },
  });
  const call = async (method: string, params: unknown) => {
    const response = await send({ method, context, params });
    expect(response.status).toBe(200);
    return (await response.json()).result;
  };
  expect(await call("models.list", {})).toEqual({
    default_model_id: null,
    models: [],
  });
  expect(await call("tasks.list", {})).toEqual([task]);
  expect(
    await call("tasks.list", { include_session_metadata: true }),
  ).toMatchObject([
    {
      created_by_kind: "bot",
      created_by_bot_id: "bot",
      title: "Bot task",
      updated_at: now,
    },
  ]);
  expect(await call("folders.list", { bot_id: "bot" })).toEqual([folder]);
  expect(
    await call("folders.create", { bot_id: "bot", name: " Work " }),
  ).toEqual(folder);
  expect(
    await call("folders.update", { folder_id: "folder", icon: "🚀" }),
  ).toMatchObject({ icon: "🚀" });
  expect(
    await call("folders.reorder", { bot_id: "bot", folder_ids: ["folder"] }),
  ).toEqual([folder]);
  expect(
    await call("folders.assign_session", { task_id: "task", folder_id: null }),
  ).toMatchObject({ folder_id: null });
  expect(await call("folders.delete", { folder_id: "folder" })).toEqual({
    deleted: true,
  });
  expect(
    await call("tasks.create", {
      task,
      created_by_kind: "bot",
      created_by_bot_id: "bot",
      folder_id: "folder",
      model_id: "model",
      skill_ids: ["skill"],
    }),
  ).toMatchObject({
    created_by_kind: "bot",
    created_by_bot_id: "bot",
    folder_id: "folder",
    requested_model_id: "model",
    requested_skill_ids: ["skill"],
  });
  expect(
    await call("tasks.start", {
      task_id: "task",
      expected_revision: 0,
      approvals: { read: true, write: false, execute: false },
      skill_ids: ["selected"],
    }),
  ).toMatchObject({ status: "running" });
  expect(
    (
      await send({
        method: "folders.update",
        context,
        params: { folder_id: "folder", icon: "<script>" },
      })
    ).status,
  ).toBe(400);
});

test("loopback RPC requires authentication even for describe and never reflects tokens", async () => {
  const { send, calls, server } = fixture();
  expect(server.hostname).toBe("127.0.0.1");
  for (const authorization of [
    "",
    "Bearer wrong",
    `Basic ${token}`,
    `Bearer ${token}x`,
  ]) {
    const result = await send(
      { method: "workbench.describe", params: {} },
      { authorization },
    );
    expect(result.status).toBe(401);
    expect(await result.text()).not.toContain(token);
  }
  expect(calls).toEqual([]);
  const ok = await send({ method: "workbench.describe", params: {} });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({
    result: { workspaceLabel: "fixture" },
  });
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect(ok.headers.has("access-control-allow-origin")).toBe(false);
});

test("paid model descriptions require an explicit opt-in on the wire", async () => {
  const rates = [
    {
      model_id: "paid",
      provider_id: "fixture",
      input_per_million_usd: 3,
      output_per_million_usd: 15,
    },
  ];
  const { send } = fixture({
    async describe(options) {
      return {
        scope,
        workspaceLabel: "fixture",
        capabilities: { execute: false, checkpoint: true },
        ...(options?.include_paid_models ? { paid_models: rates } : {}),
      };
    },
  });
  const legacy = await (
    await send({ method: "workbench.describe", params: {} })
  ).json();
  expect("paid_models" in legacy.result).toBe(false);
  const priced = await send({
    method: "workbench.describe",
    params: { include_paid_models: true },
  });
  expect(priced.status).toBe(200);
  expect((await priced.json()).result.paid_models).toEqual(rates);
});

test("RPC rejects browser origins, rebind hosts, query strings and other HTTP routes", async () => {
  const { send, url, calls } = fixture();
  const body = { method: "workbench.describe", params: {} };
  expect(
    (await send(body, { origin: "https://attacker.invalid" })).status,
  ).toBe(403);
  expect((await send(body, { origin: "null" })).status).toBe(403);
  expect(
    (await send(body, { host: `attacker.invalid:${new URL(url).port}` }))
      .status,
  ).toBe(403);
  expect((await fetch(url)).status).toBe(404);
  expect(
    (await fetch(`${url}?token=${token}`, { method: "POST" })).status,
  ).toBe(404);
  expect(calls).toEqual([]);
});

test("RPC validates strict method, params, context and initial task state before dispatch", async () => {
  const { send, calls, url } = fixture();
  const invalid = [
    null,
    [],
    {},
    { method: "shell.execute", params: {} },
    { method: "tasks.list", params: {} },
    { method: "tasks.list", context, params: { arbitrary: true } },
    {
      method: "tasks.list",
      context: { ...context, schema_version: 2 },
      params: {},
    },
    {
      method: "tasks.start",
      context,
      params: {
        task_id: "task",
        expected_revision: 0,
        approvals: { read: true, write: true, execute: "yes" },
      },
    },
    {
      method: "tasks.create",
      context,
      params: { task: { ...task, status: "completed" } },
    },
    {
      method: "tasks.create",
      context,
      params: { task: { ...task, revision: 1 } },
    },
    {
      method: "tasks.create",
      context,
      params: { task: { ...task, artifacts: [artifact] } },
    },
    {
      method: "tasks.create",
      context,
      params: { task: { ...task, specialist_revision: "pretend-trained" } },
    },
  ];
  for (const value of invalid) expect((await send(value)).status).toBe(400);
  const raw = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: "{",
  });
  expect(raw.status).toBe(400);
  expect(calls).toEqual([]);
});

test("RPC fixes scope to its host binding, including omitted workspace scope", async () => {
  const { send, calls } = fixture();
  const other = { ...scope, owner_id: "other" };
  expect(
    (
      await send({
        method: "tasks.list",
        context: { ...context, scope: other },
        params: {},
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await send({
        method: "tasks.list",
        context: { ...context, scope: { ...scope, workspace_id: "another" } },
        params: {},
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await send({
        method: "tasks.create",
        context,
        params: { task: { ...task, scope: other } },
      })
    ).status,
  ).toBe(403);
  expect(calls).toEqual([]);
});

test("desktop clients see interruption metadata and only a literal review acknowledgement reaches resume", async () => {
  const paused = { ...task, status: "paused" as const, revision: 2 };
  const recovered = { ...paused, recovery: "review_required" as const };
  const reviews: (true | undefined)[] = [];
  const { send } = fixture({
    async list() {
      return [recovered];
    },
    async inspect() {
      return recovered;
    },
    async resume(_context, _id, _revision, review) {
      reviews.push(review);
      if (!review) throw new WorkbenchError("conflict");
      return { ...task, status: "running", revision: 3 };
    },
  });
  for (const method of ["tasks.list", "tasks.inspect"]) {
    const params = method === "tasks.list" ? {} : { task_id: "task" };
    const legacy = await send({ method, context, params });
    expect(await legacy.json()).toEqual({
      result: method === "tasks.list" ? [paused] : paused,
    });
    const desktop = await send({
      method,
      context,
      params: { ...params, include_session_metadata: true },
    });
    expect(await desktop.json()).toEqual({
      result: method === "tasks.list" ? [recovered] : recovered,
    });
  }
  const resume = (params: object) =>
    send({
      method: "tasks.resume",
      context,
      params: { task_id: "task", expected_revision: 2, ...params },
    });
  expect((await resume({})).status).toBe(409);
  expect((await resume({ reviewed_interruption: "true" })).status).toBe(400);
  expect((await resume({ reviewed_interruption: true })).status).toBe(200);
  expect(reviews).toEqual([undefined, true]);
});

test("all frozen client methods dispatch and return contract-shaped result envelopes", async () => {
  const { send, calls } = fixture();
  const methods: [string, unknown][] = [
    ["tasks.create", { task }],
    ["tasks.list", {}],
    ["tasks.inspect", { task_id: "task" }],
    [
      "tasks.start",
      {
        task_id: "task",
        expected_revision: 0,
        approvals: { read: true, write: true, execute: false },
        model_id: "free",
      },
    ],
    ["tasks.resume", { task_id: "task", expected_revision: 2 }],
    ["tasks.steer", { task_id: "task", instruction: "Run tests" }],
    ["tasks.cancel", { task_id: "task" }],
    ["tasks.events", { task_id: "task", after_event_id: "cursor" }],
    ["tasks.artifact", { task_id: "task", artifact }],
    ["tasks.diff", { task_id: "task" }],
    ["tasks.evidence", { task_id: "task" }],
    ["tasks.checkpoint", { task_id: "task" }],
    [
      "tasks.restore",
      { task_id: "task", checkpoint_id: "checkpoint", expected_revision: "r1" },
    ],
  ];
  for (const [method, params] of methods) {
    const response = await send({ method, context, params });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toHaveProperty("result");
    expect(body).not.toHaveProperty("error");
    if (method === "tasks.steer" || method === "tasks.cancel")
      expect(body).toEqual({ result: null });
  }
  expect(calls).toEqual(methods.map(([name]) => name.split(".")[1] as string));
});

test("RPC maps conflicts but sanitizes arbitrary provider and filesystem failures", async () => {
  const { send } = fixture({
    async inspect() {
      throw Object.assign(new Error(`/host/private ${token}`), {
        code: "stale_revision",
      });
    },
  });
  const conflict = await send({
    method: "tasks.inspect",
    context,
    params: { task_id: "task" },
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: "conflict" } });
  const failed = fixture({
    async list() {
      throw new Error(`/host/private ${token}`);
    },
  });
  const response = await failed.send({
    method: "tasks.list",
    context,
    params: {},
  });
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).not.toContain(token);
  expect(body).not.toContain("/host/private");
  const denied = fixture({
    async list() {
      throw new WorkbenchError("forbidden");
    },
  });
  expect(
    (await denied.send({ method: "tasks.list", context, params: {} })).status,
  ).toBe(403);
});

test("RPC rejects malformed service results and bounds responses", async () => {
  const bad = fixture({
    async list() {
      return [{ ...task, status: "invented" }] as unknown as Task[];
    },
  });
  expect(
    (await bad.send({ method: "tasks.list", context, params: {} })).status,
  ).toBe(500);
  const huge = fixture({
    async diff() {
      return {
        files: [
          {
            path: "file.txt",
            status: "added",
            patch: "+".repeat(4 * 1024 * 1024),
          },
        ],
      };
    },
  });
  expect(
    (
      await huge.send({
        method: "tasks.diff",
        context,
        params: { task_id: "task" },
      })
    ).status,
  ).toBe(413);
});

test("tasks.create forwards launch_key only when present and rejects malformed keys", async () => {
  const seen: unknown[] = [];
  const { send } = fixture({
    async create(_context, input, options) {
      seen.push(options);
      return input;
    },
  });
  expect(
    (await send({ method: "tasks.create", context, params: { task } })).status,
  ).toBe(200);
  expect(
    (
      await send({
        method: "tasks.create",
        context,
        params: { task, launch_key: "chat-msg_42" },
      })
    ).status,
  ).toBe(200);
  expect(seen).toEqual([undefined, { launch_key: "chat-msg_42" }]);
  for (const launch_key of ["", "bad key", "k".repeat(129), 7]) {
    const response = await send({
      method: "tasks.create",
      context,
      params: { task, launch_key },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid_request" },
    });
  }
  expect(seen).toHaveLength(2);
});

test("tasks.evidence never lets a forged verified verdict or a stale-shaped lie reach the wire", async () => {
  const forged = fixture({
    async evidence() {
      return {
        ...evidence,
        verify_records: [{ ...evidenceRecord, verdict: "fail" as const }],
      };
    },
  });
  const response = await forged.send({
    method: "tasks.evidence",
    context,
    params: { task_id: "task" },
  });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({
    error: { code: "internal_error", message: "Workbench operation failed." },
  });
  const unbound = fixture({
    async evidence() {
      return {
        ...evidence,
        verify_records: [
          { ...evidenceRecord, workspace_revision: null, stale: true },
        ],
      };
    },
  });
  const ok = await unbound.send({
    method: "tasks.evidence",
    context,
    params: { task_id: "task" },
  });
  expect(ok.status).toBe(200);
  const dirty = fixture({
    async evidence() {
      throw Object.assign(new Error("Workspace was modified"), {
        code: "workspace_modified",
      });
    },
  });
  const conflict = await dirty.send({
    method: "tasks.evidence",
    context,
    params: { task_id: "task" },
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: "conflict" } });
});

test("RPC bounds request bodies without dispatch", async () => {
  const { send, calls } = fixture();
  const response = await send({
    method: "tasks.steer",
    context,
    params: { task_id: "task", instruction: "x".repeat(600 * 1024) },
  });
  expect(response.status).toBe(413);
  expect(calls).toEqual([]);
});

test("RPC refuses weak tokens and invalid ports", () => {
  const { api } = fixture();
  expect(() => serveWorkbench({ api, token: "short" })).toThrow();
  expect(() => serveWorkbench({ api, token, port: -1 })).toThrow();
  expect(() => serveWorkbench({ api, token, port: 65_536 })).toThrow();
});

test("RPC refuses cross-scope, duplicate and wrong-identity backend results", async () => {
  const other = { ...task, scope: { ...scope, owner_id: "another" } };
  const cases: [Partial<WorkbenchOperations>, string, unknown][] = [
    [
      {
        async list() {
          return [other];
        },
      },
      "tasks.list",
      {},
    ],
    [
      {
        async list() {
          return [task, task];
        },
      },
      "tasks.list",
      {},
    ],
    [
      {
        async inspect() {
          return { ...task, task_id: "wrong" };
        },
      },
      "tasks.inspect",
      { task_id: "task" },
    ],
    [
      {
        async create() {
          return { ...task, session_id: "wrong" };
        },
      },
      "tasks.create",
      { task },
    ],
    [
      {
        async describe() {
          return {
            scope: other.scope,
            workspaceLabel: "fixture",
            capabilities: { execute: false, checkpoint: true },
          };
        },
      },
      "workbench.describe",
      {},
    ],
  ];
  for (const [overrides, method, params] of cases) {
    const { send } = fixture(overrides);
    const response = await send({
      method,
      ...(method === "workbench.describe" ? {} : { context }),
      params,
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("another");
  }
});

test("the actual VS Code typed client interoperates with every RPC over loopback HTTP", async () => {
  const { url, calls } = fixture();
  const client = new MarsClient(
    new HttpRpcTransport({ rpcUrl: url, getToken: async () => token }),
  );
  expect((await client.describe()).scope).toEqual(scope);
  expect(await client.create(task)).toEqual(task);
  expect(await client.list()).toEqual([task]);
  expect(await client.inspect("task")).toEqual(task);
  expect(
    (
      await client.start("task", {
        expectedRevision: 0,
        approvals: { read: true, write: true, execute: false },
      })
    ).status,
  ).toBe("running");
  expect((await client.resume("task", 2)).revision).toBe(3);
  await client.steer("task", "Run tests");
  await client.cancel("task");
  expect(await client.events("task", undefined)).toEqual([]);
  expect((await client.artifact("task", artifact)).bytes.byteLength).toBe(0);
  expect(await client.diff("task")).toEqual({ files: [] });
  expect(await client.evidence("task")).toEqual(evidence);
  expect(await client.checkpoint("task")).toEqual(checkpoint);
  expect(await client.restore("task", checkpoint, "r1")).toEqual(workspace);
  expect(calls).toEqual([
    "describe",
    "create",
    "list",
    "inspect",
    "start",
    "resume",
    "steer",
    "cancel",
    "events",
    "artifact",
    "diff",
    "evidence",
    "checkpoint",
    "restore",
  ]);
});

test("memory proposal RPC methods are additive, validated and scope-checked", async () => {
  const proposal = {
    proposal_id: "p1",
    scope,
    source: "background_review:s:r",
    operations: [
      {
        operation: "add" as const,
        entry: {
          entry_id: "e1",
          scope,
          target: "project" as const,
          fact: "Run bun test",
          revision: 0,
          source_event_ids: ["review:r"],
          observed_at: "2026-01-01T00:00:00.000Z",
          verified_at: null,
          supersedes: null,
          deleted: false,
        },
      },
    ],
    rationale: "Lesson",
    expected_revision: 0,
    status: "pending" as const,
    task_id: "task",
    submitted_at: "2026-01-01T00:00:00.000Z",
  };
  const seen: unknown[] = [];
  const { send } = fixture({
    async memoryProposals(_, params) {
      seen.push(["list", params]);
      return [proposal];
    },
    async acceptMemoryProposal(_, params) {
      seen.push(["accept", params]);
      return { ...proposal, status: "accepted", resolved_by: "alice" };
    },
    async rejectMemoryProposal(_, params) {
      seen.push(["reject", params]);
      return { ...proposal, status: "rejected", reason: params.reason };
    },
    async revertMemoryProposal(_, params) {
      seen.push(["revert", params]);
      // A host answering for the wrong proposal is an internal error, never relayed.
      return params.proposal_id === "p1"
        ? { ...proposal, status: "reverted", reverted_revision: 2 }
        : proposal;
    },
  });
  const call = async (method: string, params: unknown) => {
    const response = await send({ method, context, params });
    return { status: response.status, body: await response.json() };
  };
  expect(await call("memory.proposals.list", { task_id: "task" })).toEqual({
    status: 200,
    body: { result: [proposal] },
  });
  expect(
    (
      await call("memory.proposals.accept", {
        proposal_id: "p1",
        resolved_by: "alice",
      })
    ).body.result.status,
  ).toBe("accepted");
  expect(
    (
      await call("memory.proposals.reject", {
        proposal_id: "p1",
        reason: "noise",
      })
    ).body.result.reason,
  ).toBe("noise");
  expect(
    (
      await call("memory.proposals.revert", {
        proposal_id: "p1",
        expected_revision: 1,
      })
    ).body.result.reverted_revision,
  ).toBe(2);
  expect(
    (
      await call("memory.proposals.revert", {
        proposal_id: "p2",
        expected_revision: 1,
      })
    ).status,
  ).toBe(500);
  // The list filter is enforced on the way out too.
  expect(
    (await call("memory.proposals.list", { status: "accepted" })).status,
  ).toBe(500);
  for (const [method, params] of [
    ["memory.proposals.list", { status: "maybe" }],
    ["memory.proposals.accept", { proposal_id: "p1", extra: true }],
    ["memory.proposals.reject", { proposal_id: "p1" }],
    ["memory.proposals.revert", { proposal_id: "p1" }],
    ["memory.proposals.revert", { proposal_id: "p1", expected_revision: -1 }],
  ] as const)
    expect((await call(method, params)).status).toBe(400);
  expect(seen).toHaveLength(6);
});

test("memory proposal RPC methods answer unavailable when the host has no memory owner", async () => {
  const { send } = fixture();
  const response = await send({
    method: "memory.proposals.list",
    context,
    params: {},
  });
  expect(response.status).toBe(503);
});

test("skill RPC methods are validated and answer unavailable without a skill store", async () => {
  const proposal = {
    proposal_id: "p1",
    source: "background_review:s:r1",
    review_id: "r1",
    rationale: "Lesson",
    status: "pending" as const,
    operations: [{ op: "create" as const, name: "triage", content: "Do it." }],
    gate: {
      required: true,
      cleared: false,
      summary: "none yet",
      latest: null,
    },
  };
  const skill = {
    name: "triage",
    status: "active" as const,
    pinned: false,
    content: "Do it.",
    use_count: 0,
    last_activity: 0,
    outcomes: null,
  };
  const seen: unknown[] = [];
  const { send } = fixture({
    async skills() {
      return [skill];
    },
    async skillProposals(_, params) {
      seen.push(["list", params]);
      return [proposal];
    },
    async acceptSkillProposal(_, params) {
      seen.push(["accept", params]);
      return params.proposal_id === "p1"
        ? { ...proposal, status: "accepted" }
        : proposal;
    },
    async rejectSkillProposal(_, params) {
      seen.push(["reject", params]);
      return { ...proposal, status: "rejected", reason: params.reason };
    },
    async undoSkillReview(_, params) {
      seen.push(["undo", params]);
      return { undone: 2 };
    },
  });
  const call = async (method: string, params: unknown) => {
    const response = await send({ method, context, params });
    return { status: response.status, body: await response.json() };
  };
  expect((await call("skills.list", {})).body).toEqual({ result: [skill] });
  expect((await call("skills.proposals.list", {})).body).toEqual({
    result: [proposal],
  });
  expect(
    (
      await call("skills.proposals.accept", {
        proposal_id: "p1",
        without_gate_reason: "no model key",
      })
    ).body.result.status,
  ).toBe("accepted");
  expect(
    (await call("skills.proposals.reject", { proposal_id: "p1", reason: "no" }))
      .body.result.reason,
  ).toBe("no");
  expect(
    (await call("skills.reviews.undo", { review_id: "r1" })).body.result,
  ).toEqual({ undone: 2 });
  // A host answering for another proposal, or outside the list filter, is an internal error.
  expect(
    (await call("skills.proposals.accept", { proposal_id: "p2" })).status,
  ).toBe(500);
  expect(
    (await call("skills.proposals.list", { status: "accepted" })).status,
  ).toBe(500);
  for (const [method, params] of [
    ["skills.list", { extra: true }],
    ["skills.proposals.list", { status: "maybe" }],
    ["skills.proposals.accept", { proposal_id: "p1", without_gate_reason: "" }],
    ["skills.proposals.reject", { proposal_id: "p1" }],
    ["skills.reviews.undo", {}],
  ] as const)
    expect((await call(method, params)).status).toBe(400);
  expect(seen).toHaveLength(6);

  const bare = fixture();
  const response = await bare.send({
    method: "skills.list",
    context,
    params: {},
  });
  expect(response.status).toBe(503);
});
