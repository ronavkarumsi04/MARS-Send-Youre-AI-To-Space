import { createBaseHub, startBaseWorker } from "@mars/workbench";
import { parseArgs } from "./cli-args";
import { CliUsageError, unknownCommand } from "./cli-errors";
import { BASE_USAGE } from "./usage";

async function untilStopped(stopped: Promise<unknown>, stop: () => unknown) {
  const interrupt = () => {
    stop();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    await stopped;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

export async function runBase([action, ...args]: string[]) {
  if (action === "start") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        hub: { type: "string" },
        root: { type: "string", multiple: true },
        label: { type: "string" },
      },
    });
    const [token] = positionals;
    if (positionals.length !== 1 || !token)
      throw new CliUsageError("Expected one base join token.");
    if (!values.hub) throw new CliUsageError("Missing required option --hub.");
    const worker = await startBaseWorker({
      hubUrl: values.hub,
      token,
      allowedRoots: values.root ?? [process.cwd()],
      ...(values.label === undefined ? {} : { label: values.label }),
      onRevoked: () => console.log("Base revoked by hub."),
    });
    console.log(
      `Base connected: ${worker.baseId} (${worker.scopes.join(", ")})`,
    );
    await untilStopped(worker.waitUntilClosed(), worker.close);
    console.log("Base disconnected.");
  } else if (action === "hub") {
    const { values } = parseArgs({
      args,
      options: { host: { type: "string" }, port: { type: "string" } },
    });
    const port = values.port ?? "0";
    if (!/^\d+$/.test(port) || Number(port) > 65535) {
      throw new CliUsageError("--port must be an integer between 0 and 65535.");
    }
    const hub = createBaseHub({
      port: Number(port),
      ...(values.host === undefined ? {} : { hostname: values.host }),
    });
    const stopped = Promise.withResolvers<void>();
    const stop = () => {
      void hub.close().then(stopped.resolve, stopped.reject);
    };
    console.log(`Base hub listening at ${hub.url}`);
    await untilStopped(stopped.promise, stop);
  } else {
    throw new CliUsageError(
      action ? unknownCommand(action, "base") : BASE_USAGE,
    );
  }
}
