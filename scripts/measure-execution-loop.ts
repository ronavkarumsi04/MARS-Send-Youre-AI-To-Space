import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModelRegistry } from "../packages/providers/src/index";

// Pass the absolute path to a dependency-installed baseline checkout to compare.
const args = Bun.argv.slice(2);
const readsOnly = args.includes("--reads-only");
const source = args.find((arg) => arg !== "--reads-only") ?? "..";
const { openRuntimeSession, boundPatchSummary } = (await import(
  new URL(`${source}/packages/execution/src/runtime.ts`, import.meta.url).href
)) as typeof import("../packages/execution/src/runtime");
const { searchWorkspaceTree } = (await import(
  new URL(`${source}/packages/workspaces/src/search.ts`, import.meta.url).href
)) as typeof import("../packages/workspaces/src/search");
const { context, makeFixture } = (await import(
  new URL(`${source}/packages/workspaces/tests/helpers.ts`, import.meta.url)
    .href
)) as typeof import("../packages/workspaces/tests/helpers");

const root = await mkdtemp(join(tmpdir(), "mars-loop-bench-"));
const cwd = join(root, "workspace");
const home = join(root, "home");
const samples = 9;
const pauseMs = 20;
const paths = ["first", "second", "third", "fourth"];
const streamDeltas = Array.from(
  { length: 2_000 },
  (_, index) => `Stream chunk ${index}: 日本語🙂. `,
);
const calls = paths.map((path, index) => ({
  index,
  id: `call_${index}`,
  type: "function",
  function: { name: "mars_read", arguments: JSON.stringify({ path }) },
}));

function event(delta: object) {
  return `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`;
}

function response(deltas: string, finish: string) {
  const usage = { prompt_tokens: 50, completion_tokens: 12 };
  const end = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }], usage })}\n\n`;
  return new Response(`${deltas}${end}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

async function measure(label: string, batch: number, run: () => unknown) {
  await run();
  const timings = [];
  for (let sample = 0; sample < samples; sample++) {
    const start = performance.now();
    for (let iteration = 0; iteration < batch; iteration++) await run();
    timings.push((performance.now() - start) / batch);
  }
  timings.sort((a, b) => a - b);
  console.log(
    `${label}: ${timings[4]?.toFixed(3)} ms/op (median of ${samples})`,
  );
}

try {
  await mkdir(cwd);
  await mkdir(join(home, ".mars"), { recursive: true });
  const env = { MARS_BENCH_KEY: "fixture-key-not-real" };
  await writeFile(
    join(home, ".mars", "models.json"),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "fixture",
          kind: "openai-compatible",
          baseUrl: "https://fixture.invalid/v1",
          apiKeyEnv: "MARS_BENCH_KEY",
        },
      ],
      models: [
        {
          id: "fixture/stub",
          providerId: "fixture",
          model: "stub",
          capabilities: {
            tools: true,
            vision: false,
            contextWindow: 1_000_000,
          },
          pricing: { free: true },
          maxOutputTokens: 16_384,
        },
      ],
      routes: { default: ["fixture/stub"] },
      policy: { allowPaid: false },
    }),
  );
  const registry = await loadModelRegistry({ cwd, home, env });
  const streamed = streamDeltas.map((content) => event({ content })).join("");
  const run = async (reads: boolean) => {
    let turn = 0;
    const session = await openRuntimeSession({
      task: {
        schema_version: 1,
        task_id: crypto.randomUUID(),
        session_id: crypto.randomUUID(),
        scope: { owner_id: "fixture", project_id: "fixture" },
        revision: 0,
        request: "Measure execution.",
        acceptance_criteria: ["Return the fixture response."],
        budget: {
          max_tokens: 240_000,
          max_usd: 0,
          max_duration_ms: 60_000,
          max_depth: 0,
          max_concurrency: 1,
        },
        status: "pending",
        specialist_revision: null,
        artifacts: [],
      },
      cwd,
      stateDir: join(root, "state"),
      registry,
      env,
      approvals: { read: true, write: false, execute: false },
      tools: {
        async read(path) {
          await Bun.sleep(pauseMs);
          return Buffer.from(path);
        },
        async write() {
          throw new Error("Unexpected write");
        },
        async execute() {
          throw new Error("Unexpected execute");
        },
        async stop() {},
      },
      fetch: async () =>
        !reads
          ? response(streamed, "stop")
          : turn++ === 0
            ? response(event({ tool_calls: calls }), "tool_calls")
            : response(event({ content: "Done." }), "stop"),
    });
    try {
      const result = await session.run("Measure execution.");
      if (
        result.status !== "completed" ||
        result.content !== (reads ? "Done." : streamDeltas.join("")) ||
        (reads && turn !== 2)
      ) {
        const journal = session.journalSnapshot().entries as {
          message?: {
            role: string;
            stopReason?: string;
            errorMessage?: string;
          };
        }[];
        const last = journal.findLast(
          (entry) => entry.message?.role === "assistant",
        )?.message;
        throw new Error(
          `Unexpected benchmark outcome: ${result.status} ${result.error ?? ""} ${last?.stopReason ?? ""} ${last?.errorMessage ?? ""}`,
        );
      }
    } finally {
      await session.dispose();
    }
  };
  const wideLine = `needle ${"日本語🙂".repeat(60)}\n`;
  await writeFile(join(cwd, "matches.txt"), wideLine.repeat(200));
  const summary = "A /日本語/🙂.txt\n".repeat(150_000);
  await measure("Session + 4 mock reads (20 ms each)", 1, () => run(true));
  if (!readsOnly) {
    await measure("Session + 2,000 streamed text deltas", 1, () => run(false));
    await measure("Workspace search (200 matches, capped output)", 5, () =>
      searchWorkspaceTree(cwd, { pattern: "needle", max_matches: 200 }),
    );
    await measure("Bound UTF-8 patch summary (~3.2 MB)", 20, () =>
      boundPatchSummary(summary),
    );
    const f = await makeFixture();
    try {
      const artifact = await f.artifacts.put(
        context,
        Buffer.from("updated\n"),
        "text/plain",
      );
      await f.provider.write(context, f.workspace, "tracked.txt", artifact);
      const workspace = await f.provider.discover(context, "task-test");
      if (!workspace) throw new Error("Workspace fixture disappeared");
      await measure("Verify workspace patch round trip", 3, async () => {
        const patch = await f.provider.exportPatch(context, workspace);
        if (patch.round_trip.status !== "passed")
          throw new Error(String(patch.round_trip.reason));
      });
    } finally {
      await f.close();
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
