import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBaseHub } from "@mars/workbench";

const cli = join(import.meta.dir, "main.ts");

test("mars base help advertises worker and hub commands", () => {
  const result = Bun.spawnSync([process.execPath, cli, "base", "--help"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain(
    "Usage: mars base start <token> --hub <url>",
  );
  expect(result.stdout.toString()).toContain("mars base hub");
});

test("mars base start rejects a missing hub without echoing the token", () => {
  const result = Bun.spawnSync([
    process.execPath,
    cli,
    "base",
    "start",
    "redact-me",
  ]);
  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toContain("Missing required option --hub.");
  expect(result.stderr.toString()).not.toContain("redact-me");
});

test("mars base start serves real files and exits when revoked", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-cli-base-"));
  const hub = createBaseHub();
  const { token } = hub.issueJoinToken();
  await writeFile(join(root, "hello.txt"), "hello from the CLI");
  const proc = Bun.spawn(
    [
      process.execPath,
      cli,
      "base",
      "start",
      token,
      "--hub",
      hub.url,
      "--root",
      root,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 8_000 },
  );
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  try {
    let [base] = hub.listBases();
    for (let i = 0; !base && proc.exitCode === null && i < 250; i++) {
      await Bun.sleep(20);
      [base] = hub.listBases();
    }
    if (!base)
      throw new Error(
        `CLI did not join: ${proc.exitCode === null ? "still running" : await stderr}`,
      );
    expect(await hub.readFile(base.base_id, "hello.txt")).toBe(
      "hello from the CLI",
    );
    expect(hub.revokeBase(base.base_id, "test revoke")).toBe(true);
    expect(await proc.exited).toBe(0);
    expect(await stderr).toBe("");
    expect(await stdout).toContain("Base connected:");
    expect(await stdout).toContain("Base revoked by hub.");
    expect(await stdout).toContain("Base disconnected.");
    expect(await stdout).not.toContain(token);
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);
