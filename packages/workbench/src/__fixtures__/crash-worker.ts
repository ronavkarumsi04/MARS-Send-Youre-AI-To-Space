import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RequestContext } from "@mars/contracts";
import { openRuntimeSession } from "@mars/execution";
import { loadModelRegistry } from "@mars/providers";
import { createTaskStore } from "@mars/tasks";
import { createLocalWorkspaceProvider } from "@mars/workspaces";
import { createWorkbenchHost } from "../host";

// Subprocess fixture for host-crash.test.ts. No cleanup can run at a crash point.
const [root, phase] = process.argv.slice(2);
if (!root || !phase) throw new Error("Missing crash fixture arguments");
const resume = phase === "resume" || phase === "confirm";
const scope = { owner_id: "owner", project_id: "project" };
const context = (): RequestContext => ({
  schema_version: 1,
  scope,
  request_id: randomUUID(),
});
const store = await createTaskStore({ rootDir: join(root, "tasks") });
const workspace = await createLocalWorkspaceProvider({
  rootDir: join(root, "workspaces"),
  sourceRoot: join(root, "source"),
  artifacts: store.artifacts,
});
const crash = () => process.kill(process.pid, "SIGKILL");
const done = Promise.withResolvers<void>();
let requests = 0;
const api = await createWorkbenchHost({
  scope,
  workspaceLabel: "offline",
  canExecute: false,
  stateRoot: join(root, "host"),
  store,
  registry: await loadModelRegistry({ cwd: root, home: root, env: {} }),
  workspace: {
    ...workspace,
    async collect(...args) {
      if (phase === "published") crash();
      return workspace.collect(...args);
    },
    cwd: workspace.workspacePath,
    async reopen(ctx, id) {
      const ref = await workspace.discover(ctx, id);
      if (!ref) throw new Error("Lost workspace");
      return ref;
    },
    async write(...args) {
      await workspace.write(...args);
      await appendFile(join(root, "writes"), `${args[2]}\n`);
      if (phase === "during") crash();
    },
  },
  async runtimeFactory(options) {
    const runtime = await openRuntimeSession({
      ...options,
      async fetch(_url, init) {
        requests++;
        if (phase === "after" && requests === 2) crash();
        if (resume && requests === 1)
          await writeFile(join(root, "history"), String(init?.body));
        // Even if a provider reissues the first call with a new ID, only
        // the next distinct write may reach the workspace on recovery.
        const path =
          requests === 1
            ? "first.txt"
            : resume && requests === 2
              ? "second.txt"
              : null;
        const delta = path
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: phase + requests,
                  type: "function",
                  function: {
                    name: "mars_write",
                    arguments: JSON.stringify({ path, content: "ok" }),
                  },
                },
              ],
            }
          : { content: "Finished." };
        return new Response(
          [
            "data: " +
              JSON.stringify({ choices: [{ delta, finish_reason: null }] }),
            "data: " +
              JSON.stringify({
                choices: [
                  { delta: {}, finish_reason: path ? "tool_calls" : "stop" },
                ],
                usage: { prompt_tokens: 50, completion_tokens: 12 },
              }),
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    return {
      ...runtime,
      async run(instruction) {
        const outcome = await runtime.run(instruction);
        if (phase === "final" && outcome.status === "completed") crash();
        return outcome;
      },
      async dispose() {
        await runtime.dispose();
        done.resolve();
      },
    };
  },
});
if (resume) {
  if (phase === "confirm")
    await api.steer(
      context(),
      "task",
      "Verified first write. Continue with second.",
    );
  const paused = await api.inspect(context(), "task");
  if (paused.status !== "paused") throw new Error("Expected crash recovery");
  await api.resume(
    context(),
    "task",
    paused.revision,
    paused.recovery === "review_required" ? true : undefined,
  );
} else {
  await api.create(context(), {
    schema_version: 1,
    scope,
    task_id: "task",
    session_id: "session",
    revision: 0,
    request: "Write two files",
    acceptance_criteria: ["Files exist"],
    budget: {
      max_tokens: 200000,
      max_duration_ms: 120000,
      max_usd: 0,
      max_depth: 0,
      max_concurrency: 1,
    },
    status: "pending",
    specialist_revision: null,
    artifacts: [],
  });
  await api.start(context(), {
    task_id: "task",
    expected_revision: 0,
    approvals: { read: true, write: true, execute: false },
  });
}
await done.promise;
const task = await api.inspect(context(), "task");
const results = [];
for await (const event of store.events(context(), "task")) {
  if (event.producer !== "@mars/workbench") continue;
  const payload = JSON.parse(
    new TextDecoder().decode(
      await store.artifacts.get(context(), event.payload),
    ),
  );
  if (payload.operation === "runtime.result") results.push(payload.status);
}
await writeFile(join(root, "results"), results.join(","));
await writeFile(join(root, "status"), task.status);
await api.close();
await workspace.close();
await store.close();
