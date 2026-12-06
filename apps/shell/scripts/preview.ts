import { join, resolve } from "node:path";
import { appResponseHeaders, resolveAppAsset } from "../src/main/security";
import { buildShell } from "./build";

// The exact desktop renderer, with no native bridge or simulated AI results.
const output = resolve(import.meta.dir, "../dist");
await buildShell(output);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 4173),
  fetch(request) {
    const path = new URL(request.url).pathname;
    const asset = resolveAppAsset(
      `mars-shell://app${path === "/" ? "/index.html" : path}`,
      join(output, "renderer"),
    );
    if (!asset) return new Response("Not found", { status: 404 });
    return new Response(Bun.file(asset.file), {
      headers: {
        ...appResponseHeaders(),
        "Content-Type": asset.mediaType,
        "Cache-Control": "no-store",
      },
    });
  },
});
console.log(`MARS desktop preview ready on port ${server.port}`);
