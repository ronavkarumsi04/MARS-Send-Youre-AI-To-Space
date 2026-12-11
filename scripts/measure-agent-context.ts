import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyPatch } from "../packages/codex-tools/src/apply-patch/apply";
import { createRepositoryMapProvider } from "../packages/context/src";
import type { ModelConfig } from "../packages/contracts/src";
import { applyReplace } from "../packages/execution/src/anchored-edit";
import { createModelBridge } from "../packages/execution/src/model-bridge";
import { loadModelRegistry } from "../packages/providers/src";

const files = {
  "src/a/cache.ts": "export function loadCache() { return 'legacy'; }",
  "src/z/cache.ts": "export function loadCache() { return 'current'; }",
  "src/a/bytes.ts": "export function parseBytes() { return 1; }",
  "src/z/io.ts": "export function io() { return 'ready'; }",
  "src/auth.ts": "export function validateSessionToken() { return true; }",
  "src/test/session.ts": "export function session() { return 'fixture'; }",
};

export async function measureRetrieval() {
  const root = await mkdtemp(join(tmpdir(), "mars-agent-eval-"));
  const provider = createRepositoryMapProvider({
    resolveRoot: async () => ({ root, revision: "eval" }),
  });
  try {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(root, dirname(path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
    const workspace = {
      workspace_id: "eval",
      provider: "local",
      revision: "eval",
    };
    const ranks = [];
    for (const [query, path, symbol] of [
      ["Fix loadCache in src/z/cache.ts", "src/z/cache.ts", "loadCache"],
      ["Locate `io()`", "src/z/io.ts", "io"],
      [
        "Where is the session token validated?",
        "src/auth.ts",
        "validateSessionToken",
      ],
    ] as const) {
      const result = await provider.map(
        {
          schema_version: 1,
          scope: { owner_id: "eval", project_id: "eval", workspace_id: "eval" },
          request_id: "eval",
        },
        { workspace, query, max_output_tokens: 256 },
      );
      const index = result.files.findIndex(
        (file) =>
          file.path === path &&
          file.symbols.some((item) => item.name === symbol),
      );
      ranks.push(index < 0 ? null : index + 1);
    }
    return {
      ranks,
      top1: ranks.filter((rank) => rank === 1).length / ranks.length,
      mrr:
        ranks.reduce<number>((sum, rank) => sum + (rank ? 1 / rank : 0), 0) /
        ranks.length,
    };
  } finally {
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
}

export async function measureEditRecovery() {
  const current = [
    "// header",
    "function limit() {",
    "  return 30;",
    "}",
    "",
  ].join("\n");
  const old = "  return 20;";
  const missed = applyReplace(current, old, "  return 40;");
  const suggested =
    !missed.ok &&
    missed.error.recovery
      .split("\n")
      .find((line) => /^\d+\| {2}return /.test(line))
      ?.replace(/^\d+\|/, "");
  const retry = suggested
    ? applyReplace(current, suggested, "  return 40;")
    : null;
  const replaceRetry =
    retry?.ok === true && retry.text === current.replace("30", "40");

  let contents = current;
  const fs = {
    exists: async () => "file" as const,
    read: async () => contents,
    write: async (_path: string, text: string) => {
      contents = text;
    },
    remove: async () => undefined,
  };
  const patch = (before: string) =>
    `*** Begin Patch\n*** Update File: limits.ts\n@@\n-${before}\n+  return 40;\n*** End Patch`;
  const patchMiss = await applyPatch(patch(old), fs);
  const patchSuggestion =
    !patchMiss.ok &&
    patchMiss.error
      .split("\n")
      .find((line) => /^\s*\d+\| {2}return /.test(line))
      ?.replace(/^\s*\d+\|/, "");
  const patchRetry = Boolean(
    patchSuggestion &&
      (await applyPatch(patch(patchSuggestion), fs)).ok &&
      contents === current.replace("30", "40"),
  );
  contents = "  return 20;\n  return 20;\n";
  const original = contents;
  const conflict = await applyPatch(patch(old), fs);
  const conflictRejected =
    !conflict.ok && contents === original && /ambiguous/i.test(conflict.error);
  return {
    replaceRetry,
    patchRetry,
    conflictRejected,
    success:
      [replaceRetry, patchRetry, conflictRejected].filter(Boolean).length / 3,
  };
}

type Bridge = ReturnType<typeof createModelBridge>;
type BridgeContext = Parameters<Bridge>[1];
const critical = [
  "function reconcileInvoice",
  "AssertionError: expected subtotal",
];
const contextWindow = 6000;

export async function measureCompaction() {
  const env = { MARS_LOCAL_EVAL: "fixture-only" };
  const root = await mkdtemp(join(tmpdir(), "mars-agent-eval-model-"));
  const selected: ModelConfig = {
    id: "eval/stub",
    providerId: "eval",
    model: "stub",
    capabilities: { tools: true, vision: false, contextWindow },
    pricing: { free: true },
  };
  try {
    await mkdir(join(root, ".mars"));
    await writeFile(
      join(root, ".mars", "models.json"),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: "eval",
            kind: "openai-compatible",
            baseUrl: "https://eval.invalid/v1",
            apiKeyEnv: "MARS_LOCAL_EVAL",
          },
        ],
        models: [selected],
      }),
    );
    const registry = await loadModelRegistry({ home: root, cwd: root, env });
    let wire = "";
    const call = createModelBridge({
      registry,
      selected,
      env,
      budget: {
        max_tokens: 50_000,
        max_usd: 0,
        max_duration_ms: 30_000,
        max_depth: 0,
        max_concurrency: 1,
      },
      ledger: {
        deadline: Date.now() + 30_000,
        reserved_tokens: 0,
        reserved_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
      },
      persistLedger: async () => undefined,
      signal: new AbortController().signal,
      fetch: async (_url, init) => {
        wire = String(init?.body ?? "");
        return new Response(
          'data: {"choices":[{"delta":{"content":"Done"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const model: Parameters<Bridge>[0] = {
      id: "stub",
      name: "stub",
      api: "eval",
      provider: "eval",
      identity: { class: "unknown" },
      compat: undefined,
      baseUrl: "https://eval.invalid",
      reasoning: false,
      input: ["text"],
      contextWindow,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    await call(model, benchmarkHistory(model)).result();
    const body = wire ? JSON.parse(wire) : {};
    const retained = critical.filter((fragment) =>
      wire.includes(fragment),
    ).length;
    return {
      dispatched: Boolean(wire),
      retained: retained / critical.length,
      requestBytes: Buffer.byteLength(wire),
      outputReserve: Number(body.max_tokens ?? 0),
      window: contextWindow,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function benchmarkHistory(model: Parameters<Bridge>[0]): BridgeContext {
  const messages: BridgeContext["messages"] = [
    {
      role: "user",
      content: "Fix the invoice totals across these files.",
      timestamp: 0,
    },
  ];
  for (const [index, [name, content]] of [
    [
      "mars_read",
      `10:abcd|export function reconcileInvoice(lines: Line[]) {\n${"  // routine detail\n".repeat(380)}\n}`,
    ],
    [
      "mars_execute",
      JSON.stringify({
        exit_code: 1,
        stdout: "setup noise\n".repeat(650),
        stderr:
          "AssertionError: expected subtotal 30, got 20\n    at tests/invoice.test.ts:31:7",
      }),
    ],
    ["mars_read", "  // inspect unrelated module\n".repeat(300)],
    [
      "mars_execute",
      JSON.stringify({
        exit_code: 0,
        stdout: "success noise\n".repeat(400),
        stderr: "",
      }),
    ],
  ].entries()) {
    if (!name || content === undefined) throw new Error("Invalid fixture");
    const id = `call-${index}`;
    messages.push(
      {
        role: "assistant",
        api: model.api,
        model: model.id,
        provider: model.provider,
        timestamp: index + 1,
        stopReason: "toolUse",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { ...model.cost, total: 0 },
        },
        content: [
          {
            type: "toolCall",
            id,
            name,
            arguments: { path: `file-${index}.ts` },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [{ type: "text", text: content }],
        isError: false,
        timestamp: index + 1,
      },
    );
  }
  return { systemPrompt: ["You are a coding agent."], messages };
}

if (import.meta.main) {
  const [retrieval, edits, compaction] = await Promise.all([
    measureRetrieval(),
    measureEditRecovery(),
    measureCompaction(),
  ]);
  console.log(JSON.stringify({ retrieval, edits, compaction }, null, 2));
}
