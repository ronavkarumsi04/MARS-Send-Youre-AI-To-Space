import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function worker(root: string, phase: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "__fixtures__", "crash-worker.ts"),
      root,
      phase,
    ],
    {
      stderr: "pipe",
      stdout: "ignore",
    },
  );
  const [code, errors] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  const killed = phase !== "resume" && phase !== "confirm";
  if (killed && child.signalCode === "SIGKILL") return;
  if (killed || code !== 0)
    throw new Error(`${phase}: unexpected exit ${code} ${errors}`);
}

for (const phase of ["after", "during", "final", "published", "steered"]) {
  test(`SIGKILL ${phase} step: reopen task and journal without duplicate writes`, async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-crash-"));
    try {
      for (const dir of ["host", "source", ".mars"])
        await mkdir(join(root, dir), { mode: 0o700 });
      await writeFile(join(root, "source", "seed"), "fixture");
      await writeFile(
        join(root, ".mars", "models.json"),
        JSON.stringify({
          version: 1,
          providers: [
            {
              id: "fixture",
              kind: "openai-compatible",
              baseUrl: "https://fixture.invalid/v1",
            },
          ],
          models: [
            {
              id: "fixture/free",
              providerId: "fixture",
              model: "stub",
              capabilities: {
                tools: true,
                vision: false,
                contextWindow: 65536,
              },
              pricing: { free: true },
            },
          ],
          routes: { default: ["fixture/free"] },
          policy: { allowPaid: false },
        }),
      );
      const read = (name: string) => readFile(join(root, name), "utf8");
      await worker(root, phase === "steered" ? "final" : phase);
      expect(await read("writes")).toBe("first.txt\n");
      await worker(root, phase === "steered" ? "confirm" : "resume");
      const continued = phase === "after" || phase === "steered";
      expect(await read("writes")).toBe(
        continued ? "first.txt\nsecond.txt\n" : "first.txt\n",
      );
      expect(await read("status")).toBe(
        phase === "during" ? "paused" : "completed",
      );
      if (continued) {
        const history = await read("history");
        if (phase === "steered")
          expect(history).toContain("Verified first write");
        expect(history).toContain("Write two files");
        expect(history).toContain("Wrote 2 bytes");
      } else {
        expect(await Bun.file(join(root, "history")).exists()).toBe(false);
      }
      if (phase === "during") {
        await worker(root, "confirm");
        expect(await read("history")).toContain("Verified first write");
        expect(await read("history")).toContain("effects are unknown");
        expect(await read("writes")).toBe("first.txt\nsecond.txt\n");
        expect(await read("status")).toBe("completed");
      }
      expect(await read("results")).toBe(
        phase === "during" ? "paused,completed" : "completed",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
}
