import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  RequiredCheck,
  VerificationCheckLogs,
  WorkspaceRef,
} from "@mars/contracts";
import { createTaskStore } from "@mars/tasks";
import type { CheckRunResult } from "@mars/workspaces";
import { budget, context } from "../../workspaces/tests/helpers";
import { HostCheckDefinitionSchema } from "./host-checks";
import {
  freezeRequiredChecks,
  patchSha256,
  type VerificationHost,
  verificationRecords,
  verifyCandidate,
} from "./host-verification";
import type { DiffResult } from "./protocol";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mars-check-cache-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const store = await createTaskStore({ rootDir: join(root, "tasks") });
  cleanup.push(() => store.close());
  const task = await store.create(context, {
    schema_version: 1,
    task_id: "verify-task",
    session_id: "verify-session",
    scope: context.scope,
    revision: 0,
    request: "Run protected checks",
    acceptance_criteria: ["Check passes"],
    budget,
    status: "pending",
    specialist_revision: null,
    artifacts: [],
  });
  const source = join(root, "protected.txt");
  await writeFile(source, "original protected bytes");
  const checks = ["first", "second"].map((id) =>
    HostCheckDefinitionSchema.parse({
      id,
      label: id,
      argv: [id],
      protected_files: [{ path: "protected.txt", source }],
    }),
  );
  const state = {
    ref: { provider: "test", workspace_id: "workspace", revision: "r1" },
    after: undefined as WorkspaceRef | undefined,
    diff: {
      files: [{ path: "app.txt", status: "added", patch: "first patch" }],
    } as DiffResult | null,
    reads: 0,
    runs: [] as string[],
    run: async (_id: string): Promise<Partial<CheckRunResult>> => ({}),
  };
  let reopens = 0;
  let attempts = 0;
  const host: VerificationHost = {
    scope: context.scope,
    store,
    checks,
    scrubOutput: async (_context, _task, output) => output,
    workspace: {
      async reopen() {
        return {
          ...(++reopens % 2 === 0 && state.after ? state.after : state.ref),
        };
      },
      async diff() {
        if (!state.diff) throw new Error("Patch unavailable");
        return state.diff;
      },
      async read() {
        state.reads++;
        return store.artifacts.put(
          context,
          new TextEncoder().encode("answer"),
          "text/plain",
        );
      },
      async runCheck(_context, workspace, request) {
        const id = request.argv[0] ?? "";
        state.runs.push(id);
        return {
          workspace,
          exit_code: 0,
          stdout: new TextEncoder().encode(`log ${id}`),
          stderr: new Uint8Array(),
          timed_out: false,
          cancelled: false,
          ...(await state.run(id)),
        };
      },
    },
  };
  const freeze = (requested: readonly RequiredCheck[]) =>
    freezeRequiredChecks(requested, checks, true);
  const verify = (requested: readonly RequiredCheck[]) => {
    reopens = 0;
    return verifyCandidate(
      host,
      task,
      { sessionId: `attempt-${++attempts}` },
      requested,
      "",
    );
  };
  const records = async () => {
    const logs = new Map<string, VerificationCheckLogs>();
    return {
      records: await verificationRecords(host, context, task.task_id, logs),
      logs,
    };
  };
  return { root, source, checks, state, host, freeze, verify, records };
}

const first = { kind: "host_test", check_id: "first" } as const;
const file = {
  kind: "file_content",
  path: "app.txt",
  content: "answer",
} as const;

test("overlapping checks retain manifest order for results, reasons and persisted log tails", async () => {
  const f = await fixture();
  const secondStarted = Promise.withResolvers<void>();
  const finished: string[] = [];
  f.state.run = async (id) => {
    if (id === "first") {
      await Promise.race([
        secondStarted.promise,
        Bun.sleep(1500).then(() => {
          throw new Error("Checks did not overlap");
        }),
      ]);
    } else {
      finished.push(id);
      secondStarted.resolve();
      return { exit_code: 2 };
    }
    finished.push(id);
    return { exit_code: 1 };
  };
  const required = await f.freeze([
    first,
    file,
    { kind: "host_test", check_id: "second" },
  ]);
  const result = await f.verify(required);
  expect(finished).toEqual(["second", "first"]);
  expect(result?.checks.map((check) => check.path)).toEqual([
    "first",
    "app.txt",
    "second",
  ]);
  expect(result?.reasons).toEqual([
    "Host check first exited 1",
    "Host check second exited 2",
  ]);
  const { logs } = await f.records();
  expect(logs.get("attempt-1")?.checks).toEqual([
    { check_index: 0, output_tail: "log first" },
    { check_index: 2, output_tail: "log second" },
  ]);
});

test("reuses definitive results by exact inputs and records a fresh patch-bound verdict and logs", async () => {
  const f = await fixture();
  f.state.run = async () => ({ exit_code: 1, output_truncated: true });
  const required = await f.freeze([first, file]);
  const cold = await f.verify(required);
  const warm = await f.verify(required);
  expect(f.state.runs).toEqual(["first"]);
  expect(f.state.reads).toBe(1);
  expect(warm?.verdict).toBe("failed");
  expect(warm?.run_id).not.toBe(cold?.run_id);
  expect(warm?.patch_sha256).toBe(
    patchSha256({ files: [{ patch: "first patch" }] }),
  );
  expect(warm?.check_manifest_sha256).toBe(cold?.check_manifest_sha256);
  const evidence = await f.records();
  expect(evidence.records).toHaveLength(2);
  expect(evidence.logs.get("attempt-2")?.checks).toEqual([
    { check_index: 0, output_tail: "log first", capture_truncated: true },
  ]);

  const changedInput = await f.freeze([
    { ...first, timeout_ms: 1000 },
    { ...file, content: "new expectation" },
  ]);
  await f.verify(changedInput);
  expect(f.state.runs).toHaveLength(2);
  expect(f.state.reads).toBe(2);
  f.state.diff = {
    files: [{ path: "app.txt", status: "added", patch: "different patch" }],
  };
  const changedPatch = await f.verify(required);
  expect(changedPatch?.patch_sha256).not.toBe(warm?.patch_sha256);
  expect(f.state.runs).toHaveLength(3);
  f.state.ref = { ...f.state.ref, revision: "r2" };
  await f.verify(required);
  expect(f.state.runs).toHaveLength(4);
});

test("re-resolves protected files and checks path ownership before a cache hit", async () => {
  const f = await fixture();
  const required = await f.freeze([first]);
  expect((await f.verify(required))?.verdict).toBe("passed");
  f.state.diff = {
    files: [{ path: "protected.txt", status: "added", patch: "first patch" }],
  };
  const owned = await f.verify(required);
  expect(owned?.verdict).toBe("failed");
  expect(owned?.reasons[0]).toContain("Candidate changed paths owned");
  f.state.diff = {
    files: [{ path: "app.txt", status: "added", patch: "first patch" }],
  };
  await writeFile(f.source, "changed protected bytes");
  expect((await f.verify(required))?.reasons).toEqual([
    "Host check first changed since launch",
  ]);
  expect(f.state.runs).toHaveLength(1);
  const updated = await f.freeze([first]);
  expect((await f.verify(updated))?.verdict).toBe("passed");
  expect(f.state.runs).toHaveLength(2);
});

test("never reuses inconclusive checks or results for unreadable patches and rechecks the candidate", async () => {
  const f = await fixture();
  const required = await f.freeze([first]);
  f.state.run = async () => ({ timed_out: true, exit_code: 124 });
  expect((await f.verify(required))?.verdict).toBe("inconclusive");
  f.state.run = async () => {
    throw Object.assign(new Error("offline"), { code: "sandbox_unavailable" });
  };
  expect((await f.verify(required))?.reasons).toEqual([
    "Sandbox unavailable for host check first",
  ]);
  f.state.run = async () => ({});
  expect((await f.verify(required))?.verdict).toBe("passed");
  f.state.after = { ...f.state.ref, revision: "r2" };
  expect((await f.verify(required))?.reasons).toEqual([
    "Workspace revision changed while checks were running",
  ]);
  expect(f.state.runs).toHaveLength(3);
  f.state.after = undefined;
  f.state.diff = null;
  expect((await f.verify(required))?.verdict).toBe("inconclusive");
  expect((await f.verify(required))?.patch_sha256).toBeUndefined();
  expect(f.state.runs).toHaveLength(5);
});

test("does not reuse check results when a read-only mount can change independently", async () => {
  const f = await fixture();
  f.checks[0]?.readonly_mounts.push({
    path: "deps",
    source: f.root,
    sha256: "a".repeat(64),
  });
  const required = await f.freeze([first]);
  expect((await f.verify(required))?.verdict).toBe("passed");
  expect((await f.verify(required))?.verdict).toBe("passed");
  expect(f.state.runs).toHaveLength(2);
});

test("a provider with ambient command inputs opts out of host test reuse", async () => {
  const f = await fixture();
  f.host.workspace.cacheHostTestResults = false;
  const required = await f.freeze([first, file]);
  expect((await f.verify(required))?.verdict).toBe("passed");
  expect((await f.verify(required))?.verdict).toBe("passed");
  expect(f.state.runs).toHaveLength(2);
  expect(f.state.reads).toBe(1);
});

test("no required checks creates no verdict or cache work", async () => {
  const f = await fixture();
  expect(await f.verify([])).toBeNull();
  expect(f.state.runs).toEqual([]);
  expect((await f.records()).records).toEqual([]);
});
