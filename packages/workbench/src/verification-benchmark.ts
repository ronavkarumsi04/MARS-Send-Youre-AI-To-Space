import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Task } from "@mars/contracts";
import { createTaskStore } from "@mars/tasks";
import { createLocalWorkspaceProvider } from "@mars/workspaces";
import {
  budget,
  context,
  createStubRunner,
} from "../../workspaces/tests/helpers";
import { HostCheckDefinitionSchema } from "./host-checks";
import {
  freezeRequiredChecks,
  type VerificationHost,
  verifyCandidate,
} from "./host-verification";

const root = await mkdtemp(join(tmpdir(), "mars-verification-benchmark-"));
const median = (values: number[]) => {
  const middle = [...values].sort((a, b) => a - b)[
    Math.floor(values.length / 2)
  ];
  assert.ok(middle !== undefined);
  return middle.toFixed(2);
};
try {
  const sourceRoot = join(root, "source");
  for (let index = 0; index < 400; index++) {
    const path = join(
      sourceRoot,
      `group-${index % 20}`,
      `sub-${index % 4}`,
      `file-${index}.txt`,
    );
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      Buffer.alloc(64 * (1 + (index % 32)), 65 + (index % 26)),
    );
  }
  await mkdir(join(sourceRoot, "node_modules"));
  await writeFile(join(sourceRoot, "node_modules", "ignored"), "ignored");
  await writeFile(join(sourceRoot, ".env"), "fake-secret");
  await symlink(".env", join(sourceRoot, "linked"));
  const store = await createTaskStore({ rootDir: join(root, "tasks") });
  try {
    const provider = await createLocalWorkspaceProvider({
      sourceRoot,
      rootDir: join(root, "workspaces"),
      artifacts: store.artifacts,
      sandbox: createStubRunner(async () => {
        await Bun.sleep(60);
        return undefined;
      }),
    });
    try {
      const checks = Array.from({ length: 4 }, (_, index) =>
        HostCheckDefinitionSchema.parse({
          id: `test-${index}`,
          label: `Test ${index}`,
          argv: ["true"],
        }),
      );
      const required = await freezeRequiredChecks(
        [
          ...checks.map((check) => ({
            kind: "host_test" as const,
            check_id: check.id,
          })),
          { kind: "file_content", path: "answer.txt", content: "candidate\n" },
          {
            kind: "file_content",
            path: "group-0/sub-0/file-0.txt",
            content: "A".repeat(64),
          },
        ],
        checks,
        true,
      );
      const reopen = async (ctx: typeof context, id: string) => {
        const workspace = await provider.discover(ctx, id);
        if (!workspace) throw new Error("Benchmark workspace not found");
        return workspace;
      };
      const host: VerificationHost = {
        scope: context.scope,
        store,
        checks,
        workspace: {
          reopen,
          diff: provider.diff,
          read: provider.read,
          runCheck: provider.runCheck,
        },
      };
      const openMs: number[] = [];
      const coldMs: number[] = [];
      const warmMs: number[] = [];
      for (let sample = 0; sample < 7; sample++) {
        const task: Task = await store.create(context, {
          schema_version: 1,
          task_id: `bench-task-${sample}`,
          session_id: `bench-session-${sample}`,
          scope: context.scope,
          revision: 0,
          request: "Verify benchmark candidate",
          acceptance_criteria: ["Checks pass"],
          budget,
          status: "pending",
          specialist_revision: null,
          artifacts: [],
        });
        const start = performance.now();
        const workspace = await provider.prepare(context, task.task_id);
        openMs.push(performance.now() - start);
        const skipped = await provider.skipped(context, workspace);
        assert.equal(
          skipped.find((entry) => entry.path === ".env")?.reason,
          "ignored-secret",
        );
        assert.equal(
          skipped.find((entry) => entry.path === "linked")?.reason,
          "symlink",
        );
        await assert.rejects(
          provider.read(context, workspace, "node_modules/ignored"),
        );
        await provider.write(
          context,
          workspace,
          "answer.txt",
          await store.artifacts.put(
            context,
            new TextEncoder().encode("candidate\n"),
            "text/plain",
          ),
        );
        for (const [phase, samples] of [
          ["cold", coldMs],
          ["warm", warmMs],
        ] as const) {
          const start = performance.now();
          const result = await verifyCandidate(
            host,
            task,
            { sessionId: `${task.session_id}-${phase}` },
            required,
            "",
          );
          samples.push(performance.now() - start);
          assert.equal(result?.verdict, "passed", JSON.stringify(result));
          assert.ok(result?.patch_sha256);
        }
      }
      console.log("7 samples; median elapsed ms");
      console.log(`Workspace creation: ${median(openMs)} ms`);
      console.log(`Cold verification:  ${median(coldMs)} ms`);
      console.log(`Warm verification:  ${median(warmMs)} ms`);
    } finally {
      await provider.close();
    }
  } finally {
    await store.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
