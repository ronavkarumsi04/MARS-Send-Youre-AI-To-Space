import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { RequestContext } from "@mars/contracts";
import {
  createHostMcpControlPlane,
  defaultRequestContext,
  type HostMcpControlPlane,
  type McpServerConfig,
} from "./index";

const STDIO_FIXTURE = resolve(import.meta.dir, "__fixtures__/stdio-server.ts");
const BUN_BIN = process.execPath;

interface BenchResult {
  name: string;
  ms: number;
  detail: string;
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

async function registerAndApprove(
  cp: HostMcpControlPlane,
  ctx: RequestContext,
  config: McpServerConfig,
): Promise<void> {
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
  await cp.admin.approve(ctx, {
    review_id: review.review_id,
    expected_revision: review.revision,
    proof,
  });
}

function startDelayedHttpMcpServer(initDelayMs: number, toolDelayMs: number) {
  let initializeCount = 0;
  let toolsListCount = 0;
  let callCount = 0;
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
              serverInfo: { name: "bench-http-mcp", version: "1.0.0" },
            },
          },
          { headers: { "Mcp-Session-Id": `sess-${initializeCount}` } },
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
                name: "read_item",
                description: "Read-only benchmark tool",
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: "object",
                  properties: { key: { type: "string" } },
                  required: ["key"],
                },
              },
            ],
          },
        });
      }
      if (body.method === "tools/call") {
        callCount++;
        if (toolDelayMs > 0) await Bun.sleep(toolDelayMs);
        const args = (body.params?.arguments ?? {}) as { key?: string };
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: `val:${String(args.key ?? "")}` }],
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
  return {
    server,
    origin: server.url.origin,
    url: `${server.url.origin}/mcp`,
    stats: () => ({ initializeCount, toolsListCount, callCount }),
  };
}

export async function runMcpBenchmarks(): Promise<BenchResult[]> {
  const results: BenchResult[] = [];
  const root = await mkdtemp(join(tmpdir(), "mars-mcp-bench-"));
  const ws = join(root, "ws");
  await mkdir(ws, { recursive: true });
  const httpServers: Array<ReturnType<typeof startDelayedHttpMcpServer>> = [];

  try {
    const cp = await createHostMcpControlPlane({
      stateDir: join(root, "state"),
      workspaceRoots: [ws],
      approvers: [
        { approver_id: "bench", owner_id: "bench", project_ids: ["p1"] },
      ],
    });
    const ctx = defaultRequestContext("bench", "p1");

    // Register & approve 4 independent stdio servers
    const stdioIds = ["stdio-1", "stdio-2", "stdio-3", "stdio-4"];
    for (const id of stdioIds) {
      await registerAndApprove(
        cp,
        ctx,
        makeConfig({
          id,
          transport: {
            type: "stdio",
            command: BUN_BIN,
            args: ["run", STDIO_FIXTURE],
            launch: { version: 1, arguments: ["text", { code: null }] },
            entrypoint: STDIO_FIXTURE,
            env_allowlist: [],
          },
          permissions: [
            { capability: "tool.invoke", resource: "echo" },
            { capability: "tool.invoke", resource: "slow_op" },
          ],
          credential_bindings: [],
        }),
      );
    }

    // 1. Single stdio cold admitServer
    let t0 = performance.now();
    await cp.loader.admitServer(ctx, "stdio-1");
    results.push({
      name: "stdio_single_cold_admit",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: "1 stdio server cold admitServer",
    });

    // 2. Single stdio warm re-admitServer
    t0 = performance.now();
    await cp.loader.admitServer(ctx, "stdio-1");
    results.push({
      name: "stdio_single_warm_admit",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: "1 stdio server warm re-admitServer",
    });

    // 3. 5x sequential stdio invokeTool on warm server
    t0 = performance.now();
    for (let i = 0; i < 5; i++) {
      await cp.loader.invokeTool(ctx, {
        server_id: "stdio-1",
        tool: "echo",
        input: { message: `msg-${i}` },
      });
    }
    results.push({
      name: "stdio_5x_invoke_warm",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: "5x invokeTool(echo) on warm stdio server",
    });

    // 4. 4x read-only stdio slow_op (60ms each)
    const loaderAny = cp.loader as unknown as Record<string, unknown>;
    const slowRequests = [0, 1, 2, 3].map((i) => ({
      server_id: "stdio-1",
      tool: "slow_op",
      input: { delay_ms: 60 },
      read_only: true as const,
      _idx: i,
    }));
    t0 = performance.now();
    if (typeof loaderAny.invokeTools === "function") {
      await (
        loaderAny.invokeTools as (
          c: RequestContext,
          reqs: typeof slowRequests,
        ) => Promise<unknown>
      )(ctx, slowRequests);
    } else {
      for (const req of slowRequests) {
        await cp.loader.invokeTool(ctx, req);
      }
    }
    results.push({
      name: "stdio_4x_readonly_60ms",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: "4x read-only slow_op(60ms) on stdio server",
    });

    await cp.loader.closeAll();

    // 5. 4 independent stdio servers cold startup
    t0 = performance.now();
    if (typeof loaderAny.admitServers === "function") {
      await (
        loaderAny.admitServers as (
          c: RequestContext,
          ids: string[],
        ) => Promise<unknown>
      )(ctx, stdioIds);
    } else {
      for (const id of stdioIds) {
        await cp.loader.admitServer(ctx, id);
      }
    }
    results.push({
      name: "stdio_4x_servers_startup",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: "4 independent stdio servers cold admission",
    });

    await cp.loader.closeAll();

    // 6. 4 independent HTTP servers (40ms init latency each, 50ms tool latency)
    const httpIds = ["http-1", "http-2", "http-3", "http-4"];
    for (const id of httpIds) {
      const srv = startDelayedHttpMcpServer(40, 50);
      httpServers.push(srv);
      await registerAndApprove(
        cp,
        ctx,
        makeConfig({
          id,
          transport: { type: "streamable-http", url: srv.url },
          permissions: [
            { capability: "network.connect", resource: srv.origin },
            { capability: "tool.invoke", resource: "read_item" },
          ],
          credential_bindings: [],
        }),
      );
    }

    t0 = performance.now();
    if (typeof loaderAny.admitServers === "function") {
      await (
        loaderAny.admitServers as (
          c: RequestContext,
          ids: string[],
        ) => Promise<unknown>
      )(ctx, httpIds);
    } else {
      for (const id of httpIds) {
        await cp.loader.admitServer(ctx, id);
      }
    }
    results.push({
      name: "http_4x_servers_startup_40ms",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: "4 independent HTTP servers (40ms init) admission",
    });

    // 7. 4x read-only HTTP tool calls across 4 servers (50ms each)
    const httpReqs = httpIds.map((id, i) => ({
      server_id: id,
      tool: "read_item",
      input: { key: `k${i}` },
      read_only: true as const,
    }));
    t0 = performance.now();
    if (typeof loaderAny.invokeTools === "function") {
      await (
        loaderAny.invokeTools as (
          c: RequestContext,
          reqs: typeof httpReqs,
        ) => Promise<unknown>
      )(ctx, httpReqs);
    } else {
      for (const req of httpReqs) {
        await cp.loader.invokeTool(ctx, req);
      }
    }
    results.push({
      name: "http_4x_readonly_50ms",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: "4x read-only HTTP tool calls (50ms each)",
    });

    // 8. 10x warm HTTP invokeTool on http-1 (with 0ms server? here 50ms, let's add a 0ms HTTP server for overhead)
    const fastHttp = startDelayedHttpMcpServer(0, 0);
    httpServers.push(fastHttp);
    await registerAndApprove(
      cp,
      ctx,
      makeConfig({
        id: "http-fast",
        transport: { type: "streamable-http", url: fastHttp.url },
        permissions: [
          { capability: "network.connect", resource: fastHttp.origin },
          { capability: "tool.invoke", resource: "read_item" },
        ],
        credential_bindings: [],
      }),
    );
    await cp.loader.admitServer(ctx, "http-fast");
    const statsBefore = fastHttp.stats();
    t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      await cp.loader.invokeTool(ctx, {
        server_id: "http-fast",
        tool: "read_item",
        input: { key: `fast-${i}` },
      });
    }
    const statsAfter = fastHttp.stats();
    results.push({
      name: "http_10x_invoke_warm",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: `10x warm HTTP invokeTool (init=${statsAfter.initializeCount - statsBefore.initializeCount}, list=${statsAfter.toolsListCount - statsBefore.toolsListCount})`,
    });

    // 9. 10x warm HTTP invokeTool with schemaCacheTtlMs enabled (30s)
    const cachedCp = await createHostMcpControlPlane({
      stateDir: join(root, "state-cached"),
      workspaceRoots: [ws],
      approvers: [
        { approver_id: "bench", owner_id: "bench", project_ids: ["p1"] },
      ],
      schemaCacheTtlMs: 30_000,
    });
    const cachedHttp = startDelayedHttpMcpServer(0, 0);
    httpServers.push(cachedHttp);
    await registerAndApprove(
      cachedCp,
      ctx,
      makeConfig({
        id: "http-cached",
        transport: { type: "streamable-http", url: cachedHttp.url },
        permissions: [
          { capability: "network.connect", resource: cachedHttp.origin },
          { capability: "tool.invoke", resource: "read_item" },
        ],
        credential_bindings: [],
      }),
    );
    await cachedCp.loader.admitServer(ctx, "http-cached");
    const cachedBefore = cachedHttp.stats();
    t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      await cachedCp.loader.invokeTool(ctx, {
        server_id: "http-cached",
        tool: "read_item",
        input: { key: `cached-${i}` },
      });
    }
    const cachedAfter = cachedHttp.stats();
    results.push({
      name: "http_10x_invoke_schema_cached",
      ms: Number((performance.now() - t0).toFixed(2)),
      detail: `10x cached HTTP invokeTool (init=${cachedAfter.initializeCount - cachedBefore.initializeCount}, list=${cachedAfter.toolsListCount - cachedBefore.toolsListCount}, hits=${cachedCp.schemaCache.stats().hits})`,
    });
    await cachedCp.loader.closeAll();

    await cp.loader.closeAll();
  } finally {
    for (const s of httpServers) s.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }

  return results;
}

if (import.meta.main) {
  const results = await runMcpBenchmarks();
  for (const r of results) {
    console.log(
      `${r.name.padEnd(32)} ${String(r.ms).padStart(9)} ms  (${r.detail})`,
    );
  }
}
