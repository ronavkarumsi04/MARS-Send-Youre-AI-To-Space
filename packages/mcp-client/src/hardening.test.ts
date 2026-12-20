import { describe, expect, it } from "bun:test";
import { StdioMcpTransport, StreamableHttpMcpTransport } from "./transports";

describe("MCP transport boundaries", () => {
  for (const type of ["application/json", "text/event-stream"]) {
    it(`bounds an unterminated ${type} response by bytes`, async () => {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response("🪐".repeat(2 * 1024 * 1024 + 1), {
            headers: { "content-type": type },
          }),
      });
      const transport = new StreamableHttpMcpTransport({
        type: "streamable-http",
        url: server.url.href,
      });
      try {
        await expect(transport.callTool("ping", {})).rejects.toThrow(
          "exceeds 8 MiB",
        );
      } finally {
        await transport.close();
        server.stop(true);
      }
    });
  }
  it("closes a stdio child that exceeds the frame limit without a newline", async () => {
    const transport = new StdioMcpTransport({
      type: "stdio",
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write('x'.repeat(8*1024*1024+1));setInterval(()=>{},1000)",
      ],
      env_allowlist: [],
    });
    try {
      await expect(transport.initialize({ timeoutMs: 3000 })).rejects.toThrow(
        "exceeds 8 MiB",
      );
      expect(transport.isRunning).toBe(false);
    } finally {
      await transport.close();
    }
  });

  const secret = "fake-credential-never-print";

  const cases: Array<
    [string, (id: number, authorization: string) => Response, string]
  > = [
    [
      "wrong response ID",
      (id) =>
        Response.json({
          jsonrpc: "2.0",
          id: id + 1,
          result: { content: [] },
        }),
      "MCP JSON-RPC response ID mismatch",
    ],
    [
      "malformed response envelope",
      (id) =>
        Response.json({
          jsonrpc: "1.0",
          id,
          result: { content: [] },
        }),
      "MCP JSON-RPC response has invalid envelope",
    ],
    [
      "malformed content",
      (id) =>
        Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: secret },
        }),
      "MCP tools/call returned invalid content",
    ],
    [
      "malformed text item",
      (id) =>
        Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: 7 }] },
        }),
      "MCP tools/call returned invalid content",
    ],
    [
      "malformed isError flag",
      (id) =>
        Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [], isError: "true" },
        }),
      "MCP tools/call returned invalid isError flag",
    ],
    [
      "malformed input schema",
      (id) =>
        Response.json({
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name: "echo", inputSchema: [] }] },
        }),
      "MCP tool descriptor has invalid inputSchema",
    ],
    [
      "malformed output schema",
      (id) =>
        Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              {
                name: "echo",
                inputSchema: { type: "object" },
                outputSchema: { type: "array" },
              },
            ],
          },
        }),
      "MCP tool descriptor has invalid outputSchema",
    ],
    [
      "HTTP error body",
      (_id, authorization) => new Response(authorization, { status: 403 }),
      "MCP Streamable HTTP error 403",
    ],
    [
      "JSON-RPC error message",
      (id, authorization) =>
        Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: authorization },
        }),
      "MCP JSON-RPC error -32603",
    ],
    [
      "unsupported content type",
      (_id, authorization) =>
        new Response(null, {
          headers: { "Content-Type": `text/plain; tag=${authorization}` },
        }),
      "MCP Streamable HTTP unsupported Content-Type",
    ],
  ];

  for (const [name, respond, message] of cases) {
    it(`rejects ${name} without exposing the credential`, async () => {
      const failOnList = name.endsWith("schema");
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const { id, method } = (await request.json()) as {
            id: number;
            method: string;
          };
          const authorization = request.headers.get("Authorization") ?? "";
          if (method === "initialize") {
            return Response.json({ jsonrpc: "2.0", id, result: {} });
          }
          if (method === "notifications/initialized")
            return new Response(null, { status: 202 });
          if (method === "tools/list" && !failOnList)
            return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
          return respond(id, authorization);
        },
      });
      const transport = new StreamableHttpMcpTransport({
        type: "streamable-http",
        url: server.url.href,
      });
      try {
        const init = transport.initialize({
          extraHeaders: { Authorization: `Bearer ${secret}` },
        });
        const operation = failOnList
          ? init
          : init.then(() => transport.callTool("echo", {}));
        await expect(operation).rejects.toHaveProperty("message", message);
      } finally {
        await transport.close();
        server.stop(true);
      }
    });
  }

  it("rejects an HTTP error without waiting for its body to end", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("no EOF"));
            },
          }),
          { status: 503 },
        ),
    });
    const transport = new StreamableHttpMcpTransport({
      type: "streamable-http",
      url: server.url.href,
    });
    const signal = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = transport.callTool("echo", {}, { signal: signal.signal });
      await expect(
        Promise.race([
          pending,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 500);
          }),
        ]),
      ).rejects.toHaveProperty("message", "MCP Streamable HTTP error 503");
    } finally {
      clearTimeout(timer);
      signal.abort();
      await transport.close();
      server.stop(true);
    }
  });

  for (const mode of ["timeout", "abort"]) {
    it(`stops the stdio child after initialize ${mode}`, async () => {
      const transport = new StdioMcpTransport({
        type: "stdio",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        env_allowlist: [],
      });
      try {
        const controller = new AbortController();
        const pending = transport.initialize({
          signal: controller.signal,
          timeoutMs: mode === "timeout" ? 100 : 2_000,
        });
        expect(transport.isRunning).toBe(true);
        if (mode === "abort") controller.abort();
        await expect(pending).rejects.toThrow(/timed out|aborted/);
        expect(transport.isRunning).toBe(false);
      } finally {
        await transport.close();
      }
    });
  }
});
