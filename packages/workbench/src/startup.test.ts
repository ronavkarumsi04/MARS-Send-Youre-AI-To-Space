import { expect, test } from "bun:test";

test.skipIf(process.platform !== "linux")(
  "workbench startup defers loading the native execution SDK",
  () => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
          await import("./index.ts");
          const loaded = async () =>
            (await Bun.file("/proc/self/maps").text()).includes("pi_natives.");
          console.log(await loaded());
          const { loadExecutionRuntime } = await import("@mars/execution/preflight");
          await loadExecutionRuntime();
          console.log(await loaded());
        `,
      ],
      { cwd: import.meta.dir, stderr: "pipe", stdout: "pipe" },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString().trim()).toBe("false\ntrue");
  },
);
