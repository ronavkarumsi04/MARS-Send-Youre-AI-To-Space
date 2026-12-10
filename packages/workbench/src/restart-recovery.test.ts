import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { Task } from "@mars/contracts";
import { MarsClient } from "../../../apps/vscode/src/client";
import { HttpRpcTransport } from "../../../apps/vscode/src/rpc";
import type { Gate, WorkerMessage } from "./restart-recovery-worker";

const task = {
  schema_version: 1,
  task_id: "restart-task",
  session_id: "client-session",
  scope: { owner_id: "restart-owner", project_id: "restart-project" },
  revision: 0,
  request: "/fixture",
  acceptance_criteria: ["Keep the original task."],
  budget: {
    max_tokens: 24000,
    max_usd: 0,
    max_duration_ms: 60000,
    max_depth: 0,
    max_concurrency: 1,
  },
  status: "pending",
  specialist_revision: null,
  artifacts: [],
} satisfies Task;
const approvals = { read: true, write: false, execute: false };
const initial =
  "Expanded instruction.\n\nAcceptance criteria:\n- Keep the original task.";
const continuation = "Continue the task from the saved session.";
const workerPath = join(import.meta.dir, "restart-recovery-worker.ts");

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function stateDirectory() {
  const base = await mkdtemp(join(tmpdir(), "mars-restart-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, "source"));
  await writeFile(join(base, "source", "hello.txt"), "persisted workspace\n");
  return base;
}

async function start(base: string, gate: Gate) {
  const child = Bun.spawn([process.execPath, workerPath, base, gate], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const lines = createInterface({
    input: Readable.fromWeb(
      child.stdout as unknown as Parameters<typeof Readable.fromWeb>[0],
    ),
  });
  const abort = new AbortController();
  cleanup.push(async () => {
    abort.abort();
    child.kill("SIGKILL");
    lines.close();
    await child.exited;
  });
  async function at<G extends WorkerMessage["gate"]>(point: G) {
    const [line] = await Promise.race([
      once(lines, "line", { signal: abort.signal }),
      child.exited.then((code) => {
        throw new Error(`Workbench exited with ${code} before ${point}`);
      }),
    ]);
    const message = JSON.parse(line) as WorkerMessage;
    expect(message.gate).toBe(point);
    return message as Extract<WorkerMessage, { gate: G }>;
  }
  await at("ready");
  const { token, url } = JSON.parse(
    await readFile(join(base, "state", "connection.json"), "utf8"),
  ) as { token: string; url: string };
  const client = new MarsClient(
    new HttpRpcTransport({
      rpcUrl: `${url}/v1/rpc`,
      getToken: async () => token,
    }),
  );
  await client.describe();
  return {
    client,
    at,
    async stop() {
      child.stdin.end();
      expect(await child.exited).toBe(0);
    },
    async crash() {
      child.kill("SIGKILL");
      expect(await child.exited).toBe(137);
    },
  };
}

function assertTools(model: Extract<WorkerMessage, { gate: "model" }>) {
  expect(model.approvals).toEqual(approvals);
  expect(model.tools).toContain("mars_read");
  expect(model.tools).not.toContain("mars_write");
  expect(model.tools).not.toContain("mars_execute");
}

async function inspectReplay(
  client: MarsClient,
  before: Awaited<ReturnType<MarsClient["events"]>>,
  status: "paused" | "failed",
  recovered: boolean,
) {
  const last = before.at(-1);
  if (!last) throw new Error("Missing event cursor");
  const suffix = await client.events(task.task_id, last.event_id);
  const end = suffix.at(-1);
  if (!end) throw new Error("Missing restart events");
  const all = [...before, ...suffix];
  expect(new Set(all.map(({ event_id }) => event_id)).size).toBe(all.length);
  expect(await client.events(task.task_id, undefined)).toEqual(all);
  expect(await client.events(task.task_id, end.event_id)).toEqual([]);
  const transitions = await Promise.all(
    suffix
      .filter(({ event_type }) => event_type === "task.updated")
      .map(async ({ payload }) => {
        const artifact = await client.artifact(task.task_id, payload);
        return JSON.parse(new TextDecoder().decode(artifact.bytes));
      }),
  );
  expect(transitions).toEqual(
    expect.arrayContaining([
      expect.objectContaining(
        recovered
          ? { change: "recovered", status }
          : {
              change: "updated",
              changes: { status: { from: "running", to: status } },
            },
      ),
    ]),
  );
}

test("clean process restart preserves the task, session, cursor, checkpoint bytes and approvals", async () => {
  const base = await stateDirectory();
  const first = await start(base, "model");
  await first.client.create(task);
  const model = first.at("model");
  const running = await first.client.start(task.task_id, {
    expectedRevision: 0,
    approvals,
  });
  const original = await model;
  assertTools(original);
  const checkpoint = await first.client.checkpoint(task.task_id);
  const artifact = await first.client.artifact(
    task.task_id,
    checkpoint.artifact,
  );
  expect(artifact.bytes.byteLength).toBeGreaterThan(0);
  const events = await first.client.events(task.task_id, undefined);
  await first.stop();

  const second = await start(base, "resumed");
  const paused = await second.client.inspect(task.task_id);
  expect(paused).toMatchObject({
    ...running,
    status: "paused",
    revision: running.revision + 1,
  });
  await inspectReplay(second.client, events, "paused", false);
  expect(
    await second.client.artifact(task.task_id, checkpoint.artifact),
  ).toEqual(artifact);
  const resumedModel = second.at("model");
  await second.client.resume(task.task_id, paused.revision);
  const resumed = await resumedModel;
  expect(resumed.journal).toBe(original.journal);
  expect(resumed.session).toBe(original.session);
  expect(resumed.users).toEqual([initial, continuation]);
  assertTools(resumed);
  await second.stop();
}, 30_000);

test.skipIf(process.platform === "win32")(
  "SIGKILL before session binding recovers a failed task, not a resumable pause",
  async () => {
    const base = await stateDirectory();
    const first = await start(base, "initializing");
    await first.client.create(task);
    const entered = first.at("initializing");
    const starting = first.client
      .start(task.task_id, { expectedRevision: 0, approvals })
      .catch((error: unknown) => error);
    await entered;
    expect((await first.client.inspect(task.task_id)).status).toBe("running");
    const events = await first.client.events(task.task_id, undefined);
    await first.crash();
    await starting;

    const second = await start(base, "resumed");
    expect((await second.client.inspect(task.task_id)).status).toBe("failed");
    await inspectReplay(second.client, events, "failed", true);
    await second.stop();
  },
  30_000,
);

for (const gate of ["before-turn", "model"] as const) {
  test.skipIf(process.platform === "win32")(
    `SIGKILL at ${gate} recovers the bound session and delivers the initial instruction exactly once`,
    async () => {
      const base = await stateDirectory();
      const first = await start(base, gate);
      await first.client.create(task);
      const entered = first.at(gate);
      const running = await first.client.start(task.task_id, {
        expectedRevision: 0,
        approvals,
      });
      const original = await entered;
      const events = await first.client.events(task.task_id, undefined);
      await first.crash();

      const second = await start(base, "resumed");
      const paused = await second.client.inspect(task.task_id);
      expect(paused).toMatchObject({
        ...running,
        status: "paused",
        revision: running.revision + 1,
      });
      await inspectReplay(second.client, events, "paused", true);
      const resumedModel = second.at("model");
      await second.client.resume(task.task_id, paused.revision);
      const resumed = await resumedModel;
      assertTools(resumed);
      if (original.gate === "model") {
        expect(original.users).toEqual([initial]);
        expect(resumed.session).toBe(original.session);
        expect(resumed.journal).toBe(original.journal);
        expect(resumed.users).toEqual([initial, continuation]);
      } else {
        expect(resumed.users).toEqual([initial]);
      }
      await second.stop();

      if (gate === "before-turn") {
        const third = await start(base, "resumed");
        const again = await third.client.inspect(task.task_id);
        const next = third.at("model");
        await third.client.resume(task.task_id, again.revision);
        expect((await next).users).toEqual([initial, continuation]);
        await third.stop();
      }
    },
    30_000,
  );
}
