import { expect, test } from "bun:test";

test("loading evaluation metadata does not initialize the stock coding agent", () => {
  // Use a fresh process: benchmark tests load the SDK in their own right.
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { editBenchmarkArms } = await import("./index.ts");
       if (!editBenchmarkArms().includes("omp-stock")) throw Error("missing stock arm");
       const sdk = Bun.fileURLToPath(import.meta.resolve("@oh-my-pi/pi-coding-agent"));
       if (require.cache[sdk]) throw Error("stock SDK loaded eagerly");`,
    ],
    { cwd: import.meta.dir },
  );
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
});
