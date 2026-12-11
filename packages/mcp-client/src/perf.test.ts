import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RequestContext } from "@mars/contracts";
import {
  createHostMcpControlPlane,
  defaultRequestContext,
  type HostMcpControlPlane,
  McpSchemaCache,
  type McpServerConfig,
  type McpServerDescriptor,
} from "./index";

const STDIO_FIXTURE = resolve(import.meta.dir, "__fixtures__/stdio-server.ts");
const BUN_BIN = process.execPath;

const tempDirs: string[] = [];
const controlPlanes: HostMcpControlPlane[] = [];
const httpServers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];

afterEach(async () => {
  while (controlPlanes.length > 0) {
    const cp = controlPlanes.pop();
    if (cp) await cp.loader.closeAll();
  }
  while (httpServers.length > 0) {
    const srv = httpServers.pop();
    srv?.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeControlPlane(options?: {
  schemaCacheTtlMs?: number;
}): Promise<{ cp: HostMcpControlPlane; ctx: RequestContext; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "mars-mcp-perf-test-"));
  tempDirs.push(root);
  const ws = join(root, "ws");
  await mkdir(ws, { recursive: true });
  const cp = await createHostMcpControlPlane({
    stateDir: join(root, "state"),
    workspaceRoots: [ws],
    approvers: [{ approver_id: "op", owner_id: "op", project_ids: ["p1"] }],
    ...(options?.schemaCacheTtlMs !== undefined
      ? { schemaCacheTtlMs: options.schemaCacheTtlMs }
      : {}),
  });
  controlPlanes.push(cp);
  return { cp, ctx: defaultRequestContext("op", "p1"), root };
}

function makeConfig(
  cfg: Omit<McpServerConfig, "schema_version" | "registered_at">,
): McpServerConfig {
  return {
    schema_version: 1,
    registered_at: new Date().toISOString(),
    ...cfg,
  };
}

async function registerReviewApprove(
  cp: HostMcpControlPlane,
  ctx: RequestContext,
  config: McpServerConfig,
) {
  await cp.registry.upsert(config);
  const evidence = await cp.probe.observeServer(ctx, config, {
    allowUnapprovedStdioProbe: true,
  });
  const review = await cp.admin.submitCandidate(ctx, {
    evidence,
    permissions: config.permissions,
    credential_bindings: config.credential_bindings,
  });
  const proof = cp.signHostProof({
    review_id: review.review_id,
    review_revision: review.revision,
    binding_sha256: review.binding_sha256,
    scope: review.scope,
    decision: "approve",
    expires_at: review.expires_at,
  });
  return cp.admin.approve(ctx, {
    review_id: review.review_id,
    expected_revision: review.revision,
    proof,
  });
}

function startInstrumentedHttpMcpServer(options?: {
  initDelayMs?: number;
  toolDelayMs?: number;
}) {
  const initDelayMs = options?.initDelayMs ?? 0;
  const toolDelayMs = options?.toolDelayMs ?? 0;
  let initializeCount = 0;
  let toolsListCount = 0;
  let callCount = 0;
  const callOrder: string[] = [];
  let inFlightCalls = 0;
  let maxConcurrentCalls = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      const body = (await req.json()) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (body.id === undefined) {
        return new Response(null, { status: 202 });
      }
      if (body.method === "initialize") {
        initializeCount++;
        if (initDelayMs > 0) await Bun.sleep(initDelayMs);
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "perf-http", version: "1.0.0" },
            },
          },
          { headers: { "Mcp-Session-Id": `s-${initializeCount}` } },
        );
      }
      if (body.method === "tools/list") {
        toolsListCount++;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "read_only_tool",
                description: "Annotated read-only tool",
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: "object",
                  properties: { label: { type: "string" } },
                },
              },
              {
                name: "mutate_tool",
                description: "Mutating tool",
                annotations: { readOnlyHint: false, destructiveHint: true },
                inputSchema: {
                  type: "object",
                  properties: { label: { type: "string" } },
                },
              },
            ],
          },
        });
      }
      if (body.method === "tools/call") {
        callCount++;
        const toolName = String(body.params?.name ?? "");
        const args = (body.params?.arguments ?? {}) as { label?: string };
        const tag = `${toolName}:${String(args.label ?? "")}`;
        callOrder.push(`start:${tag}`);
        inFlightCalls++;
        if (inFlightCalls > maxConcurrentCalls) {
          maxConcurrentCalls = inFlightCalls;
        }
        try {
          if (toolDelayMs > 0) await Bun.sleep(toolDelayMs);
        } finally {
          inFlightCalls--;
          callOrder.push(`end:${tag}`);
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: `ok:${tag}` }],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: "Unknown method" },
      });
    },
  });
  httpServers.push(server);
  return {
    server,
    origin: server.url.origin,
    url: `${server.url.origin}/mcp`,
    stats: () => ({
      initializeCount,
      toolsListCount,
      callCount,
      maxConcurrentCalls,
      callOrder: [...callOrder],
    }),
  };
}

describe("McpSchemaCache", () => {
  const sampleDescriptor: McpServerDescriptor = {
    protocolVersion: "2025-03-26",
    serverInfo: { name: "sample", version: "1.0.0" },
    capabilities: { tools: {} },
    tools: [
      {
        name: "ping",
        description: "Ping",
        inputSchema: { type: "object" },
      },
    ],
    dropped_server_instructions: false,
  };

  it("caches per-server descriptors and invalidates on hash change, TTL expiry, and explicit invalidation", () => {
    let now = 1_000;
    const cache = new McpSchemaCache({
      ttlMs: 5_000,
      maxEntries: 2,
      clock: () => now,
    });

    const key = {
      serverId: "s1",
      configSha256: "cfg-a",
      dependencySha256: "dep-a",
      authKey: "anonymous",
    };
    expect(cache.get(key)).toBeUndefined();
    cache.set(key, sampleDescriptor, "desc-1");

    const hit = cache.get(key);
    expect(hit?.descriptorSha256).toBe("desc-1");
    expect(hit?.descriptor.tools[0]?.name).toBe("ping");
    expect(Object.isFrozen(hit?.descriptor)).toBe(true);

    // Config hash mismatch invalidates automatically
    expect(cache.get({ ...key, configSha256: "cfg-b" })).toBeUndefined();
    expect(cache.get(key)).toBeUndefined();

    // Re-insert and verify TTL expiry
    cache.set(key, sampleDescriptor, "desc-2");
    now += 4_999;
    expect(cache.get(key)?.descriptorSha256).toBe("desc-2");
    now += 1;
    expect(cache.get(key)).toBeUndefined();

    // Explicit per-server invalidation removes all auth keys for that server
    cache.set({ ...key, authKey: "auth-1" }, sampleDescriptor, "d1");
    cache.set({ ...key, authKey: "auth-2" }, sampleDescriptor, "d2");
    expect(cache.invalidate("s1")).toBe(2);
    expect(cache.stats().size).toBe(0);
  });

  it("evicts least-recently-used entries when maxEntries is exceeded", () => {
    const cache = new McpSchemaCache({ ttlMs: 10_000, maxEntries: 2 });
    const k1 = { serverId: "s1", configSha256: "c1" };
    const k2 = { serverId: "s2", configSha256: "c2" };
    const k3 = { serverId: "s3", configSha256: "c3" };
    cache.set(k1, sampleDescriptor, "d1");
    cache.set(k2, sampleDescriptor, "d2");
    // Touch s1 so s2 becomes LRU
    expect(cache.get(k1)?.descriptorSha256).toBe("d1");
    cache.set(k3, sampleDescriptor, "d3");
    expect(cache.get(k2)).toBeUndefined();
    expect(cache.get(k1)?.descriptorSha256).toBe("d1");
    expect(cache.get(k3)?.descriptorSha256).toBe("d3");
  });
});

describe("MCP startup, schema caching, and parallel dispatch optimizations", () => {
  it("eliminates redundant initialize handshakes on warm HTTP invocations and respects schemaCacheTtlMs + invalidation", async () => {
    const { cp, ctx } = await makeControlPlane({ schemaCacheTtlMs: 30_000 });
    const srv = startInstrumentedHttpMcpServer();
    const cfg = makeConfig({
      id: "http-cached",
      transport: { type: "streamable-http", url: srv.url },
      permissions: [
        { capability: "network.connect", resource: srv.origin },
        { capability: "tool.invoke", resource: "read_only_tool" },
      ],
      credential_bindings: [],
    });
    await registerReviewApprove(cp, ctx, cfg);
    await cp.loader.admitServer(ctx, "http-cached");

    const before = srv.stats();
    for (let i = 0; i < 5; i++) {
      const out = await cp.loader.invokeTool(ctx, {
        server_id: "http-cached",
        tool: "read_only_tool",
        input: { label: `r${i}` },
      });
      expect(out.content[0]?.text).toBe(`ok:read_only_tool:r${i}`);
    }
    const after = srv.stats();
    expect(after.initializeCount - before.initializeCount).toBe(0);
    expect(after.toolsListCount - before.toolsListCount).toBe(0);
    expect(cp.schemaCache.stats().hits).toBeGreaterThanOrEqual(5);

    // Explicit invalidation triggers one live tools/list refresh on the existing session (still 0 initialize)
    cp.probe.invalidateSchemaCache("http-cached");
    await cp.loader.invokeTool(ctx, {
      server_id: "http-cached",
      tool: "read_only_tool",
      input: { label: "after-inv" },
    });
    const afterInv = srv.stats();
    expect(afterInv.initializeCount - after.initializeCount).toBe(0);
    expect(afterInv.toolsListCount - after.toolsListCount).toBe(1);
  });

  it("adopts probed stdio child on cold admitServer and reuses it across invocations without respawning", async () => {
    const { cp, ctx, root } = await makeControlPlane();
    const spawnLog = join(root, "spawns.log");
    const wrapper = join(root, "counting-stdio.ts");
    await writeFile(
      wrapper,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnLog)}, process.pid + "\\n");
await import(${JSON.stringify(STDIO_FIXTURE)});
`,
    );

    const cfg = makeConfig({
      id: "counted-stdio",
      transport: {
        type: "stdio",
        command: BUN_BIN,
        args: ["run", wrapper],
        launch: { version: 1, arguments: ["text", { code: null }] },
        entrypoint: wrapper,
        env_allowlist: [],
      },
      permissions: [{ capability: "tool.invoke", resource: "echo" }],
      credential_bindings: [],
    });
    await registerReviewApprove(cp, ctx, cfg);

    // Clear spawn log from review + approve phases
    await writeFile(spawnLog, "");

    await cp.loader.admitServer(ctx, "counted-stdio");
    for (let i = 0; i < 4; i++) {
      const out = await cp.loader.invokeTool(ctx, {
        server_id: "counted-stdio",
        tool: "echo",
        input: { message: `m${i}` },
      });
      expect(out.content[0]?.text).toBe(`echo:m${i}`);
    }

    const spawns = (await Bun.file(spawnLog).text())
      .trim()
      .split("\n")
      .filter(Boolean);
    // Cold admitServer + 4 invokeTool calls must spawn ONLY 1 stdio subprocess total
    expect(spawns).toHaveLength(1);
  });

  it("invalidates schema cache when a stdio server emits notifications/tools/list_changed", async () => {
    const { cp, ctx, root } = await makeControlPlane({
      schemaCacheTtlMs: 60_000,
    });
    const notifier = join(root, "notify-stdio.ts");
    const listCountFile = join(root, "list-count.txt");
    await writeFile(listCountFile, "0");
    await writeFile(
      notifier,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "n", version: "1.0.0" } } });
  } else if (req.method === "tools/list") {
    const n = Number(readFileSync(${JSON.stringify(listCountFile)}, "utf8")) + 1;
    writeFileSync(${JSON.stringify(listCountFile)}, String(n));
    send({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "trigger", inputSchema: { type: "object" } }] } });
  } else if (req.method === "tools/call") {
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "notified" }] } });
  }
});
`,
    );

    const cfg = makeConfig({
      id: "notify-server",
      transport: {
        type: "stdio",
        command: BUN_BIN,
        args: ["run", notifier],
        launch: { version: 1, arguments: ["text", { code: null }] },
        entrypoint: notifier,
        env_allowlist: [],
      },
      permissions: [{ capability: "tool.invoke", resource: "trigger" }],
      credential_bindings: [],
    });
    await registerReviewApprove(cp, ctx, cfg);
    await cp.loader.admitServer(ctx, "notify-server");
    const countAfterAdmit = Number(await Bun.file(listCountFile).text());

    // First call uses cache (no tools/list), and triggers list_changed notification
    await cp.loader.invokeTool(ctx, {
      server_id: "notify-server",
      tool: "trigger",
      input: {},
    });
    expect(Number(await Bun.file(listCountFile).text())).toBe(countAfterAdmit);

    // Next call must re-fetch tools/list because list_changed invalidated the cache
    await cp.loader.invokeTool(ctx, {
      server_id: "notify-server",
      tool: "trigger",
      input: {},
    });
    expect(Number(await Bun.file(listCountFile).text())).toBe(
      countAfterAdmit + 1,
    );
  });

  it("admits independent MCP servers in parallel, preserves order, and isolates failures", async () => {
    const { cp, ctx } = await makeControlPlane();
    const servers = [0, 1, 2, 3].map((i) => ({
      id: `http-par-${i}`,
      srv: startInstrumentedHttpMcpServer({ initDelayMs: 60 }),
    }));

    for (const { id, srv } of servers) {
      await registerReviewApprove(
        cp,
        ctx,
        makeConfig({
          id,
          transport: { type: "streamable-http", url: srv.url },
          permissions: [
            { capability: "network.connect", resource: srv.origin },
            { capability: "tool.invoke", resource: "read_only_tool" },
          ],
          credential_bindings: [],
        }),
      );
    }

    const t0 = performance.now();
    const outcomes = await cp.loader.admitServers(
      ctx,
      [
        "http-par-0",
        "missing-server",
        "http-par-1",
        "http-par-2",
        "http-par-3",
      ],
      { concurrency: 4 },
    );
    const elapsed = performance.now() - t0;

    expect(outcomes.map((o) => [o.server_id, o.status])).toEqual([
      ["http-par-0", "fulfilled"],
      ["missing-server", "rejected"],
      ["http-par-1", "fulfilled"],
      ["http-par-2", "fulfilled"],
      ["http-par-3", "fulfilled"],
    ]);
    // 4 servers * 60ms = 240ms sequential; parallel should finish well under 220ms
    expect(elapsed).toBeLessThan(220);
  });

  it("parallelizes safe read-only tool calls while enforcing sequential barriers for mutating calls", async () => {
    const { cp, ctx } = await makeControlPlane({ schemaCacheTtlMs: 30_000 });
    const srv = startInstrumentedHttpMcpServer({ toolDelayMs: 60 });
    await registerReviewApprove(
      cp,
      ctx,
      makeConfig({
        id: "http-batch",
        transport: { type: "streamable-http", url: srv.url },
        permissions: [
          { capability: "network.connect", resource: srv.origin },
          { capability: "tool.invoke", resource: "read_only_tool" },
          { capability: "tool.invoke", resource: "mutate_tool" },
        ],
        credential_bindings: [],
      }),
    );
    await cp.loader.admitServer(ctx, "http-batch");

    // Batch: 3 read-only (inferred from annotations.readOnlyHint), then 1 mutating, then 2 read-only
    const outputs = await cp.loader.invokeTools(
      ctx,
      [
        {
          server_id: "http-batch",
          tool: "read_only_tool",
          input: { label: "r1" },
        },
        {
          server_id: "http-batch",
          tool: "read_only_tool",
          input: { label: "r2" },
        },
        {
          server_id: "http-batch",
          tool: "read_only_tool",
          input: { label: "r3" },
        },
        {
          server_id: "http-batch",
          tool: "mutate_tool",
          input: { label: "m1" },
        },
        {
          server_id: "http-batch",
          tool: "read_only_tool",
          input: { label: "r4" },
        },
        {
          server_id: "http-batch",
          tool: "read_only_tool",
          input: { label: "r5" },
        },
      ],
      { concurrency: 4 },
    );

    expect(outputs.map((o) => o.content[0]?.text)).toEqual([
      "ok:read_only_tool:r1",
      "ok:read_only_tool:r2",
      "ok:read_only_tool:r3",
      "ok:mutate_tool:m1",
      "ok:read_only_tool:r4",
      "ok:read_only_tool:r5",
    ]);

    const { maxConcurrentCalls, callOrder } = srv.stats();
    // Read-only calls ran concurrently
    expect(maxConcurrentCalls).toBeGreaterThanOrEqual(2);
    // Barrier check: all r1/r2/r3 ended before m1 started, and m1 ended before r4/r5 started
    const m1Start = callOrder.indexOf("start:mutate_tool:m1");
    const m1End = callOrder.indexOf("end:mutate_tool:m1");
    expect(callOrder.indexOf("end:read_only_tool:r1")).toBeLessThan(m1Start);
    expect(callOrder.indexOf("end:read_only_tool:r2")).toBeLessThan(m1Start);
    expect(callOrder.indexOf("end:read_only_tool:r3")).toBeLessThan(m1Start);
    expect(m1End).toBeLessThan(callOrder.indexOf("start:read_only_tool:r4"));
    expect(m1End).toBeLessThan(callOrder.indexOf("start:read_only_tool:r5"));
  });
});
