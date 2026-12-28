import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BaseAuthError,
  BaseError,
  BaseRevokedError,
  BaseSandboxError,
  BaseScopeError,
  createBaseHub,
  startBaseWorker,
} from "./index";

async function fixture(
  run: (hub: ReturnType<typeof createBaseHub>, dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "mars-bases-"));
  const hub = createBaseHub();
  try {
    await run(hub, dir);
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const hasBubblewrap =
  process.platform === "linux" &&
  !!Bun.which("bwrap", { PATH: "/usr/bin:/bin" });

test("independent workers serve concurrent file RPCs and expose registry metadata", async () => {
  await fixture(async (hub, dir) => {
    const workers = await Promise.all(
      ["one", "two"].map(async (name) => {
        const root = join(dir, name);
        await mkdir(root);
        await writeFile(join(root, "hello.txt"), name);
        const { token } = hub.issueJoinToken({
          label: name,
          scopes: ["read", "write"],
        });
        const worker = await startBaseWorker({
          hubUrl: hub.url,
          token,
          allowedRoots: [root],
          hostname: name,
        });
        return { name, worker };
      }),
    );
    expect(hub.listBases()).toHaveLength(2);
    await Promise.all(
      workers.map(async ({ name, worker: { baseId } }) => {
        expect(hub.getBase(baseId)).toMatchObject({
          label: name,
          hostname: name,
          status: "online",
        });
        const [files, content, stats, written] = await Promise.all([
          hub.listFiles(baseId, "."),
          hub.readFile(baseId, "hello.txt"),
          hub.statFile(baseId, "hello.txt"),
          hub.writeFile(baseId, "output.txt", ""),
        ]);
        expect(files).toContainEqual({ name: "hello.txt", type: "file" });
        expect(content).toBe(name);
        expect(stats).toMatchObject({ type: "file", size: 3 });
        expect(written).toMatchObject({ type: "file", size: 0 });
        expect(await hub.readFile(baseId, "output.txt")).toBe("");
        await expect(hub.execCommand(baseId, "true")).rejects.toBeInstanceOf(
          BaseScopeError,
        );
      }),
    );
    for (const { worker } of workers) worker.close();
    await Promise.all(workers.map(({ worker }) => worker.waitUntilClosed()));
  });
});

test("only an unused, unexpired, non-revoked join token may connect", async () => {
  await fixture(async (hub, dir) => {
    const connect = (token: string) =>
      startBaseWorker({ hubUrl: hub.url, token, allowedRoots: [dir] });
    const { token } = hub.issueJoinToken();
    const worker = await connect(token);
    expect(worker.scopes).toEqual(["read"]);
    await expect(
      hub.writeFile(worker.baseId, "out", "no"),
    ).rejects.toBeInstanceOf(BaseScopeError);
    await expect(hub.execCommand(worker.baseId, "true")).rejects.toBeInstanceOf(
      BaseScopeError,
    );
    await expect(connect(token)).rejects.toBeInstanceOf(BaseAuthError);
    const expired = hub.issueJoinToken({ ttlMs: 1 });
    const revoked = hub.issueJoinToken();
    expect(hub.revokeJoinToken(revoked.info.token_id)).toBe(true);
    await Bun.sleep(5);
    await expect(connect(expired.token)).rejects.toBeInstanceOf(BaseAuthError);
    await expect(connect(revoked.token)).rejects.toBeInstanceOf(BaseAuthError);
    await expect(connect("mars_base_invalid")).rejects.toBeInstanceOf(
      BaseAuthError,
    );
    await expect(
      startBaseWorker({ hubUrl: hub.url, token, allowedRoots: [] }),
    ).rejects.toBeInstanceOf(BaseSandboxError);
    worker.close();
    await worker.waitUntilClosed();
  });
});

test("filesystem and command cwd reject paths outside allowed roots", async () => {
  await fixture(async (hub, dir) => {
    const root = join(dir, "root");
    const sibling = join(dir, "root-other");
    await mkdir(root);
    await mkdir(sibling);
    const outside = join(sibling, "outside.txt");
    await writeFile(outside, "private");
    await symlink(sibling, join(root, "escape"), "dir");
    await symlink(join(sibling, "absent"), join(root, "dangling"), "file");
    const { token } = hub.issueJoinToken({ scopes: ["read", "write", "exec"] });
    const worker = await startBaseWorker({
      hubUrl: hub.url,
      token,
      allowedRoots: [root],
    });
    const { baseId } = worker;
    expect(await hub.listFiles(baseId, join(root, "."))).toHaveLength(2);
    for (const path of [
      "",
      "null\0byte",
      "../root-other/outside.txt",
      outside,
      "escape/outside.txt",
      "dangling",
    ]) {
      expect(
        await hub.readFile(baseId, path).catch((error: unknown) => error),
        path,
      ).toBeInstanceOf(BaseSandboxError);
      expect(
        await hub
          .writeFile(baseId, path, "no")
          .catch((error: unknown) => error),
        path,
      ).toBeInstanceOf(BaseSandboxError);
    }
    expect(
      await hub
        .writeFile(baseId, "escape/missing/file", "no")
        .catch((error: unknown) => error),
    ).toBeInstanceOf(BaseSandboxError);
    expect(
      await hub
        .execCommand(baseId, "true", { cwd: sibling })
        .catch((error: unknown) => error),
    ).toBeInstanceOf(BaseSandboxError);
    worker.close();
    await worker.waitUntilClosed();
  });
});

test.skipIf(!hasBubblewrap)(
  "workers execute in separate roots and revocation aborts an active command",
  async () => {
    await fixture(async (hub, dir) => {
      const revoked = Promise.withResolvers<string>();
      const workers = await Promise.all(
        ["one", "two"].map(async (name) => {
          const root = join(dir, name);
          await mkdir(root);
          await writeFile(join(root, "hello.txt"), name);
          const { token } = hub.issueJoinToken({
            scopes: ["read", "write", "exec"],
          });
          return startBaseWorker({
            hubUrl: hub.url,
            token,
            allowedRoots: [root],
            onRevoked: revoked.resolve,
          });
        }),
      );
      const [one, two] = workers;
      if (!one || !two) throw new Error("Expected two bases");
      const first = one.baseId;
      const second = two.baseId;
      const results = await Promise.all([
        hub.execCommand(first, "cat", { args: ["hello.txt"] }),
        hub.execCommand(second, "cat", { args: ["hello.txt"] }),
        hub.readFile(first, "hello.txt"),
        hub.listFiles(second, "."),
        hub.statFile(second, "hello.txt"),
        hub.writeFile(first, "new.txt", "written"),
      ]);
      expect(results[0]).toEqual({ exit_code: 0, stdout: "one", stderr: "" });
      expect(results[1]).toEqual({ exit_code: 0, stdout: "two", stderr: "" });
      const denied = await hub.execCommand(first, "cat", {
        args: [join(dir, "two", "hello.txt")],
      });
      expect(denied.exit_code).not.toBe(0);
      expect(denied.stdout).toBe("");

      const active = hub.execCommand(first, "sh", {
        args: ["-c", "touch started; exec sleep 30"],
      });
      const rejected = active.catch((error: unknown) => error);
      for (let i = 0; ; i++) {
        try {
          await hub.statFile(first, "started");
          break;
        } catch (error) {
          if (!(error instanceof BaseSandboxError) || i === 100) throw error;
          await Bun.sleep(10);
        }
      }
      expect(hub.revokeBase(first, "test revoke")).toBe(true);
      expect(await rejected).toBeInstanceOf(BaseRevokedError);
      await expect(hub.readFile(first, "hello.txt")).rejects.toBeInstanceOf(
        BaseRevokedError,
      );
      await expect(revoked.promise).resolves.toBe("test revoke");
      await one.waitUntilClosed();
      expect(hub.getBase(first)).toMatchObject({
        status: "revoked",
        revoked_at: expect.any(String),
      });
      expect(await hub.readFile(second, "hello.txt")).toBe("two");
      two.close();
      await two.waitUntilClosed();
    });
  },
);

test("closed hub rejects in-flight and later work", async () => {
  await fixture(async (hub, dir) => {
    const { token } = hub.issueJoinToken();
    const worker = await startBaseWorker({
      hubUrl: hub.url,
      token,
      allowedRoots: [dir],
    });
    const active = hub
      .listFiles(worker.baseId, ".")
      .catch((error: unknown) => error);
    await hub.close();
    expect(await active).toBeInstanceOf(BaseError);
    await worker.waitUntilClosed();
    expect(hub.getBase(worker.baseId)?.status).toBe("disconnected");
    expect(() => hub.issueJoinToken()).toThrow(BaseError);
  });
});
