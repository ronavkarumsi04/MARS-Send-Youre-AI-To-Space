import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEMO_SCOPE, startDemoHost } from "../src/demo-host";

/**
 * Runnable demo workbench host.
 *
 *   bun packages/workbench/scripts/demo-host.ts [--port N] [--connection <path>]
 *
 * Prints the loopback URL and the connection file path, never the token.
 * Stops cleanly on SIGINT/SIGTERM and removes the connection file it wrote.
 */

interface CliOptions {
  port: number;
  connectionPath: string;
}

function usage(): never {
  console.error(
    "Usage: bun packages/workbench/scripts/demo-host.ts [--port N] [--connection <path>]",
  );
  process.exit(1);
}

function parseArgs(argv: string[]): CliOptions {
  let port = 0;
  let connectionPath =
    process.env.MARS_HOST_CONNECTION ?? join(tmpdir(), "mars-connection.json");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") {
      const raw = argv[++i];
      if (raw === undefined || !/^\d+$/.test(raw)) usage();
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 65_535) usage();
      port = value;
    } else if (arg === "--connection") {
      const raw = argv[++i];
      if (raw === undefined || raw.length === 0) usage();
      connectionPath = raw;
    } else {
      usage();
    }
  }
  return { port, connectionPath };
}

const options = parseArgs(process.argv.slice(2));

let host: Awaited<ReturnType<typeof startDemoHost>>;
try {
  host = await startDemoHost({
    port: options.port,
    connectionPath: options.connectionPath,
    scope: DEMO_SCOPE,
  });
} catch (error) {
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  if (code === "EADDRINUSE") {
    console.error(
      `Port ${options.port} is already in use. Pick another port with --port.`,
    );
  } else {
    console.error("Could not start the demo host.");
  }
  process.exit(1);
}

console.log(`host listening on ${host.url}`);
console.log(`connection file: ${options.connectionPath}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await host.stop();
  } finally {
    process.exit(0);
  }
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// Keep the process alive until a signal arrives.
await new Promise<void>(() => {});
