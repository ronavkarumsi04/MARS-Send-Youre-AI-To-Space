import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantFolder, revokeBase } from "./pairing";
import type { BasePolicy, GrantedFolder, PairedBaseRecord } from "./types";
import {
  BaseWorkerError,
  BaseWorkspace,
  checkConfinedPath,
  MAX_FILE_BYTES,
  WORKER_ERRORS,
} from "./worker";

const NOW = "2027-01-01T00:00:00.000Z";
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

interface SetupOptions {
  policy?: BasePolicy;
  folderMode?: "ro" | "rw";
}

async function setup(options: SetupOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "mars-base-worker-"));
  roots.push(root);
  const work = join(root, "work");
  const outside = join(root, "outside");
  await mkdir(work);
  await mkdir(outside);
  const folder: GrantedFolder = {
    path: work,
    mode: options.folderMode ?? "rw",
    granted_at: NOW,
  };
  const workspace = new BaseWorkspace({
    baseId: "base-1",
    folders: [folder],
    policy: options.policy ?? "read_write",
    now: () => NOW,
  });
  return { root, work, outside, folder, workspace };
}

function baseRecord(
  folders: GrantedFolder[],
  policy: BasePolicy = "read_write",
): PairedBaseRecord {
  return {
    base_id: "base-1",
    name: "Test Base",
    host_public_key: "host-key",
    desktop_public_key: "desktop-key",
    safety_phrase: "amber-fox-42",
    policy,
    folders,
    paired_at: NOW,
    last_seen: NOW,
    revoked_at: null,
    version: 1,
  };
}

async function rejectsWith(
  promise: Promise<unknown>,
  message: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BaseWorkerError);
  expect((caught as BaseWorkerError).message).toBe(message);
}

async function listTempFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir);
  return names.filter((name) => name.startsWith(".mars-tmp-"));
}

// ---------------------------------------------------------------------------
// Read and write basics
// ---------------------------------------------------------------------------

test("read returns text, sha256 and byte count for a file in a granted folder", async () => {
  const { work, workspace } = await setup();
  await writeFile(join(work, "note.txt"), "hello base\n", "utf8");
  const result = await workspace.read(join(work, "note.txt"));
  expect(result.path).toBe(join(work, "note.txt"));
  expect(result.text).toBe("hello base\n");
  expect(result.bytes).toBe(11);
  expect(result.sha256).toBe(sha256("hello base\n"));
});

test("write creates a new file atomically and leaves no temp files", async () => {
  const { work, workspace } = await setup();
  const target = join(work, "created.txt");
  const result = await workspace.write(target, "new content\n");
  expect(result.changed).toBe(true);
  expect(result.bytes).toBe(12);
  expect(result.sha256).toBe(sha256("new content\n"));
  expect(await readFile(target, "utf8")).toBe("new content\n");
  expect(await listTempFiles(work)).toEqual([]);
});

test("write of identical content reports changed false and keeps the file", async () => {
  const { work, workspace } = await setup();
  const target = join(work, "same.txt");
  await workspace.write(target, "same");
  const again = await workspace.write(target, "same");
  expect(again.changed).toBe(false);
  expect(await readFile(target, "utf8")).toBe("same");
  expect(await listTempFiles(work)).toEqual([]);
});

test("write is denied in a read-only folder", async () => {
  const { work, workspace } = await setup({ folderMode: "ro" });
  await rejectsWith(
    workspace.write(join(work, "nope.txt"), "x"),
    WORKER_ERRORS.readOnlyFolder,
  );
  expect(await readdir(work)).toEqual([]);
});

test("read_only policy denies writes immediately after applyPolicy", async () => {
  const { work, workspace } = await setup();
  const target = join(work, "file.txt");
  await workspace.write(target, "first");
  workspace.applyPolicy("read_only");
  expect(workspace.currentPolicy).toBe("read_only");
  await rejectsWith(
    workspace.write(target, "second"),
    WORKER_ERRORS.policyDenied,
  );
  expect(await readFile(target, "utf8")).toBe("first");
  workspace.applyPolicy("read_write");
  await workspace.write(target, "third");
  expect(await readFile(target, "utf8")).toBe("third");
});

test("write is denied at construction under read_only policy", async () => {
  const { work, workspace } = await setup({ policy: "read_only" });
  await rejectsWith(
    workspace.write(join(work, "file.txt"), "x"),
    WORKER_ERRORS.policyDenied,
  );
});

// ---------------------------------------------------------------------------
// Confinement
// ---------------------------------------------------------------------------

test("../ escapes and outside absolute paths are denied", async () => {
  const { work, outside, workspace } = await setup();
  await writeFile(join(outside, "secret.txt"), "outside data");
  const escaped = join(work, "..", "outside", "secret.txt");
  await rejectsWith(workspace.read(escaped), WORKER_ERRORS.outsideGrant);
  await rejectsWith(
    workspace.write(escaped, "overwrite"),
    WORKER_ERRORS.outsideGrant,
  );
  await rejectsWith(
    workspace.write(join(work, "..", "outside", "new.txt"), "x"),
    WORKER_ERRORS.outsideGrant,
  );
  const direct = await checkConfinedPath(
    [{ path: work, mode: "rw", granted_at: NOW }],
    join(outside, "secret.txt"),
    "read",
  );
  expect(direct.ok).toBe(false);
  if (!direct.ok) expect(direct.code).toBe("outsideGrant");
  expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe(
    "outside data",
  );
});

test("relative, empty and NUL paths are rejected", async () => {
  const { workspace } = await setup();
  await rejectsWith(workspace.read("relative.txt"), WORKER_ERRORS.invalidPath);
  await rejectsWith(workspace.read(""), WORKER_ERRORS.invalidPath);
  await rejectsWith(
    workspace.read("/tmp/bad\0name"),
    WORKER_ERRORS.invalidPath,
  );
  const result = await checkConfinedPath([], "relative.txt", "read");
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe("invalidPath");
});

test("a symlinked file that points outside the grant is rejected on read and write", async () => {
  const { work, outside, workspace } = await setup();
  const outsideFile = join(outside, "target.txt");
  await writeFile(outsideFile, "outside data");
  const link = join(work, "link.txt");
  await symlink(outsideFile, link);
  await rejectsWith(workspace.read(link), WORKER_ERRORS.symlinkDenied);
  await rejectsWith(
    workspace.write(link, "changed"),
    WORKER_ERRORS.symlinkDenied,
  );
  expect(await readFile(outsideFile, "utf8")).toBe("outside data");
});

test("a symlinked folder inside the grant is rejected", async () => {
  const { work, outside, workspace } = await setup();
  await writeFile(join(outside, "data.txt"), "outside data");
  const linkDir = join(work, "linked");
  await symlink(outside, linkDir);
  await rejectsWith(
    workspace.read(join(linkDir, "data.txt")),
    WORKER_ERRORS.symlinkDenied,
  );
  await rejectsWith(
    workspace.write(join(linkDir, "new.txt"), "x"),
    WORKER_ERRORS.symlinkDenied,
  );
  await rejectsWith(workspace.list(linkDir), WORKER_ERRORS.symlinkDenied);
});

test("secret files and folders are blocked inside a granted folder", async () => {
  const { work, workspace } = await setup();
  const blocked = [
    ".env",
    ".env.local",
    "id_rsa",
    "id_ed25519",
    "cert.pem",
    "api.key",
    "credentials.json",
    "keychain-db",
    "login.keychain-db",
  ];
  for (const name of blocked) {
    await writeFile(join(work, name), "secret value");
    await rejectsWith(
      workspace.read(join(work, name)),
      WORKER_ERRORS.secretFile,
    );
  }
  await mkdir(join(work, ".ssh"));
  await writeFile(join(work, ".ssh", "config"), "Host *");
  await rejectsWith(
    workspace.read(join(work, ".ssh", "config")),
    WORKER_ERRORS.secretFile,
  );
  await rejectsWith(
    workspace.write(join(work, ".env"), "x"),
    WORKER_ERRORS.secretFile,
  );
  await writeFile(join(work, ".env.example"), "KEY=value");
  const example = await workspace.read(join(work, ".env.example"));
  expect(example.text).toBe("KEY=value");
});

test("device and system paths are rejected before any grant", async () => {
  const rootFolder: GrantedFolder = {
    path: "/",
    mode: "rw",
    granted_at: NOW,
  };
  for (const pathValue of ["/dev/null", "/proc/self/environ", "/sys/kernel"]) {
    const result = await checkConfinedPath(
      [rootFolder],
      pathValue,
      "read",
      "full",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("devicePath");
      expect(result.error).toBe(WORKER_ERRORS.devicePath);
    }
  }
});

test("two granted folders are confined separately", async () => {
  const { root, work } = await setup();
  const second = join(root, "second");
  const third = join(root, "third");
  await mkdir(second);
  await mkdir(third);
  await writeFile(join(second, "readonly.txt"), "ro data");
  await writeFile(join(third, "secret.txt"), "not granted");
  const multi = new BaseWorkspace({
    baseId: "base-2",
    folders: [
      { path: work, mode: "rw", granted_at: NOW },
      { path: second, mode: "ro", granted_at: NOW },
    ],
    policy: "read_write",
    now: () => NOW,
  });
  expect((await multi.read(join(second, "readonly.txt"))).text).toBe("ro data");
  await multi.write(join(work, "ok.txt"), "yes");
  await rejectsWith(
    multi.write(join(second, "readonly.txt"), "no"),
    WORKER_ERRORS.readOnlyFolder,
  );
  await rejectsWith(
    multi.read(join(third, "secret.txt")),
    WORKER_ERRORS.outsideGrant,
  );
  await rejectsWith(
    multi.read(join(work, "..", "third", "secret.txt")),
    WORKER_ERRORS.outsideGrant,
  );
});

// ---------------------------------------------------------------------------
// Limits, hashes and conflicts
// ---------------------------------------------------------------------------

test("oversized writes and reads are rejected at the 256 KiB limit", async () => {
  const { work, workspace } = await setup();
  const tooBig = "x".repeat(MAX_FILE_BYTES + 1);
  await rejectsWith(
    workspace.write(join(work, "big.txt"), tooBig),
    WORKER_ERRORS.tooLarge,
  );
  expect(await readdir(work)).toEqual([]);
  const exact = "y".repeat(MAX_FILE_BYTES);
  const okResult = await workspace.write(join(work, "exact.txt"), exact);
  expect(okResult.bytes).toBe(MAX_FILE_BYTES);
  const readOk = await workspace.read(join(work, "exact.txt"));
  expect(readOk.bytes).toBe(MAX_FILE_BYTES);
  const largePath = join(work, "large.bin");
  await writeFile(largePath, Buffer.alloc(MAX_FILE_BYTES + 10, 0x61));
  await rejectsWith(workspace.read(largePath), WORKER_ERRORS.tooLarge);
});

test("maxBytes bounds a read", async () => {
  const { work, workspace } = await setup();
  const target = join(work, "hundred.txt");
  await writeFile(target, "a".repeat(100));
  await rejectsWith(
    workspace.read(target, { maxBytes: 50 }),
    WORKER_ERRORS.tooLarge,
  );
  const exact = await workspace.read(target, { maxBytes: 100 });
  expect(exact.bytes).toBe(100);
});

test("binary files are refused as text but still hash with stat", async () => {
  const { work, workspace } = await setup();
  const target = join(work, "data.bin");
  const bytes = Buffer.from([0, 1, 2, 255, 0, 65]);
  await writeFile(target, bytes);
  await rejectsWith(workspace.read(target), WORKER_ERRORS.binary);
  const info = await workspace.stat(target);
  expect(info.kind).toBe("file");
  expect(info.size).toBe(bytes.length);
  expect(info.sha256).toBe(sha256(bytes));
});

test("expectedSha256 mismatch fails closed and the current hash succeeds", async () => {
  const { work, workspace } = await setup();
  const target = join(work, "guarded.txt");
  const first = await workspace.write(target, "v1");
  await writeFile(target, "changed outside");
  await rejectsWith(
    workspace.write(target, "v2", { expectedSha256: first.sha256 }),
    WORKER_ERRORS.conflict,
  );
  expect(await readFile(target, "utf8")).toBe("changed outside");
  const currentHash = sha256("changed outside");
  const updated = await workspace.write(target, "v2", {
    expectedSha256: currentHash,
  });
  expect(updated.changed).toBe(true);
  expect(await readFile(target, "utf8")).toBe("v2");
  await rejectsWith(
    workspace.write(join(work, "missing.txt"), "x", {
      expectedSha256: "0".repeat(64),
    }),
    WORKER_ERRORS.conflict,
  );
});

test("treeHash is stable, changes on edits and equals sha256(empty) for no files", async () => {
  const { work, workspace } = await setup();
  const emptyHash = sha256("");
  expect(await workspace.treeHash()).toBe(emptyHash);
  await workspace.write(join(work, "a.txt"), "alpha");
  const first = await workspace.treeHash();
  expect(first).not.toBe(emptyHash);
  expect(await workspace.treeHash()).toBe(first);
  await workspace.write(join(work, "b.txt"), "beta");
  const second = await workspace.treeHash();
  expect(second).not.toBe(first);
  await workspace.write(join(work, "a.txt"), "alpha changed");
  expect(await workspace.treeHash()).not.toBe(second);
  await workspace.write(join(work, "a.txt"), "alpha");
  await workspace.write(join(work, "b.txt"), "beta");
  expect(await workspace.treeHash()).toBe(second);
});

// ---------------------------------------------------------------------------
// Listing, stat and diff
// ---------------------------------------------------------------------------

test("list is sorted, marks kinds and hides blocked files and symlinks", async () => {
  const { work, outside, workspace } = await setup();
  await writeFile(join(work, "b.txt"), "bb");
  await writeFile(join(work, "a.txt"), "a");
  await writeFile(join(work, ".env"), "secret");
  await symlink(join(outside, "x"), join(work, "link"));
  await mkdir(join(work, "sub"));
  await mkdir(join(work, ".ssh"));
  const entries = await workspace.list(work);
  expect(entries).toEqual([
    { name: "a.txt", kind: "file", size: 1 },
    { name: "b.txt", kind: "file", size: 2 },
    { name: "sub", kind: "dir", size: null },
  ]);
});

test("stat works for files and dirs; list and read reject wrong node kinds", async () => {
  const { work, workspace } = await setup();
  const dirInfo = await workspace.stat(work);
  expect(dirInfo.kind).toBe("dir");
  expect(dirInfo.sha256).toBeNull();
  await mkdir(join(work, "sub"));
  await rejectsWith(workspace.read(work), WORKER_ERRORS.notRegular);
  const file = join(work, "f.txt");
  await writeFile(file, "data");
  await rejectsWith(workspace.list(file), WORKER_ERRORS.notDirectory);
  await rejectsWith(
    workspace.stat(join(work, "missing.txt")),
    WORKER_ERRORS.notFound,
  );
  await rejectsWith(
    workspace.read(join(work, "missing.txt")),
    WORKER_ERRORS.notFound,
  );
});

test("diff reports added, modified and deleted files against creation state", async () => {
  const { work } = await setup();
  await writeFile(join(work, "keep.txt"), "keep");
  await writeFile(join(work, "edit.txt"), "one");
  await writeFile(join(work, "gone.txt"), "gone");
  const fresh = new BaseWorkspace({
    baseId: "base-diff",
    folders: [{ path: work, mode: "rw", granted_at: NOW }],
    policy: "read_write",
    now: () => NOW,
  });
  expect((await fresh.diff()).files).toEqual([]);
  await writeFile(join(work, "edit.txt"), "two");
  await writeFile(join(work, "new.txt"), "new");
  await rm(join(work, "gone.txt"));
  const result = await fresh.diff();
  const byPath = new Map(result.files.map((file) => [file.path, file]));
  expect(result.files.length).toBe(3);
  expect(byPath.get(join(work, "new.txt"))).toEqual({
    path: join(work, "new.txt"),
    status: "added",
    beforeSha256: null,
    afterSha256: sha256("new"),
  });
  expect(byPath.get(join(work, "edit.txt"))).toEqual({
    path: join(work, "edit.txt"),
    status: "modified",
    beforeSha256: sha256("one"),
    afterSha256: sha256("two"),
  });
  expect(byPath.get(join(work, "gone.txt"))).toEqual({
    path: join(work, "gone.txt"),
    status: "deleted",
    beforeSha256: sha256("gone"),
    afterSha256: null,
  });
  expect(byPath.has(join(work, "keep.txt"))).toBe(false);
});

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

test("snapshot and restore bring back the exact tree", async () => {
  const { work, workspace } = await setup();
  await workspace.write(join(work, "keep.txt"), "original");
  await workspace.write(join(work, "remove.txt"), "to delete");
  const snap = await workspace.snapshot();
  expect(snap.fileCount).toBe(2);
  expect(snap.treeHash).toBe(await workspace.treeHash());
  await workspace.write(join(work, "keep.txt"), "edited");
  await workspace.write(join(work, "extra.txt"), "new file");
  await rm(join(work, "remove.txt"));
  expect(await workspace.treeHash()).not.toBe(snap.treeHash);
  const restored = await workspace.restore(snap.id);
  expect(restored.restored).toBe(2);
  expect(restored.deleted).toBe(1);
  expect(restored.treeHash).toBe(snap.treeHash);
  expect(await workspace.treeHash()).toBe(snap.treeHash);
  expect(await readFile(join(work, "keep.txt"), "utf8")).toBe("original");
  expect(await readFile(join(work, "remove.txt"), "utf8")).toBe("to delete");
  expect(await readdir(work)).not.toContain("extra.txt");
  expect(await listTempFiles(work)).toEqual([]);
  await rejectsWith(workspace.restore("missing-id"), WORKER_ERRORS.badSnapshot);
});

test("restore is refused under read_only policy", async () => {
  const { work, workspace } = await setup();
  await workspace.write(join(work, "a.txt"), "a");
  const snap = await workspace.snapshot();
  workspace.applyPolicy("read_only");
  await rejectsWith(workspace.restore(snap.id), WORKER_ERRORS.policyDenied);
  expect(await readFile(join(work, "a.txt"), "utf8")).toBe("a");
});

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

test("audit log records allowed and denied actions without bodies or secrets", async () => {
  const { work, outside, workspace } = await setup();
  const body = "BODY-SECRET-0123456789-abcdefghijklmnop";
  await writeFile(join(work, "note.txt"), body);
  await workspace.read(join(work, "note.txt"));
  await workspace.write(join(work, "made.txt"), "new body");
  await rejectsWith(
    workspace.read(join(outside, "x.txt")),
    WORKER_ERRORS.outsideGrant,
  );
  const log = await workspace.auditLog();
  const serialized = JSON.stringify(log);
  const allowed = log.filter((entry) => entry.outcome === "allowed");
  const denied = log.filter((entry) => entry.outcome === "denied");
  expect(allowed.length).toBeGreaterThanOrEqual(2);
  expect(allowed.some((entry) => entry.action === "fs_read")).toBe(true);
  expect(allowed.some((entry) => entry.action === "fs_write")).toBe(true);
  expect(denied.length).toBeGreaterThanOrEqual(1);
  expect(denied.some((entry) => entry.action === "fs_read")).toBe(true);
  expect(serialized).not.toContain(body);
  expect(serialized).not.toContain("new body");
  expect(serialized).not.toContain("mars-join-");
  expect(serialized).not.toContain("TOPSECRET");
  for (const entry of log) {
    expect(entry.detail.length).toBeLessThanOrEqual(500);
    expect(/[A-Za-z0-9_-]{32,}/.test(entry.detail)).toBe(false);
  }
  const copy = await workspace.auditLog();
  copy.push({ at: NOW, action: "fake", detail: "x", outcome: "allowed" });
  expect((await workspace.auditLog()).length).toBe(log.length);
});

test("a long file name still produces a safe audit entry", async () => {
  const { work, workspace } = await setup();
  const longName = `${"n".repeat(40)}.txt`;
  await workspace.write(join(work, longName), "data");
  const log = await workspace.auditLog();
  const writeEntry = log.find((entry) => entry.action === "fs_write");
  expect(writeEntry).toBeDefined();
  expect(writeEntry?.outcome).toBe("allowed");
  expect(writeEntry?.detail).toBe("details withheld");
});

// ---------------------------------------------------------------------------
// Record, policy and revocation
// ---------------------------------------------------------------------------

test("a revoked record refuses every operation", async () => {
  const { work, folder } = await setup();
  await writeFile(join(work, "a.txt"), "a");
  const record = revokeBase(baseRecord([folder]), NOW);
  const workspace = new BaseWorkspace({
    baseId: "ignored",
    folders: [],
    policy: "read_write",
    now: () => NOW,
    record,
  });
  expect(workspace.isRevoked).toBe(true);
  await rejectsWith(workspace.read(join(work, "a.txt")), WORKER_ERRORS.revoked);
  await rejectsWith(
    workspace.write(join(work, "b.txt"), "b"),
    WORKER_ERRORS.revoked,
  );
  await rejectsWith(workspace.list(work), WORKER_ERRORS.revoked);
  await rejectsWith(workspace.stat(join(work, "a.txt")), WORKER_ERRORS.revoked);
  await rejectsWith(workspace.diff(), WORKER_ERRORS.revoked);
  await rejectsWith(workspace.treeHash(), WORKER_ERRORS.revoked);
  await rejectsWith(workspace.snapshot(), WORKER_ERRORS.revoked);
  expect(() => workspace.applyPolicy("full")).toThrow(WORKER_ERRORS.revoked);
  expect(await readdir(work)).toEqual(["a.txt"]);
});

test("a paired record supplies base id, folders and policy and updates on applyPolicy", async () => {
  const { work, folder } = await setup();
  const record = baseRecord([folder], "read_write");
  const workspace = new BaseWorkspace({
    baseId: "ignored",
    folders: [],
    policy: "read_only",
    now: () => NOW,
    record,
  });
  expect(workspace.baseId).toBe("base-1");
  expect(workspace.currentPolicy).toBe("read_write");
  await workspace.write(join(work, "ok.txt"), "ok");
  workspace.applyPolicy("read_only");
  expect(record.policy).toBe("read_only");
  await rejectsWith(
    workspace.write(join(work, "no.txt"), "no"),
    WORKER_ERRORS.policyDenied,
  );
});

test("invalid policies are rejected in the constructor, helper and applyPolicy", async () => {
  const { work, workspace } = await setup();
  expect(
    () =>
      new BaseWorkspace({
        baseId: "bad",
        folders: [{ path: work, mode: "rw", granted_at: NOW }],
        policy: "admin" as BasePolicy,
      }),
  ).toThrow(WORKER_ERRORS.invalidPolicy);
  expect(() => workspace.applyPolicy("admin" as BasePolicy)).toThrow(
    WORKER_ERRORS.invalidPolicy,
  );
  const result = await checkConfinedPath(
    [{ path: work, mode: "rw", granted_at: NOW }],
    work,
    "read",
    "admin" as BasePolicy,
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe("invalidPolicy");
});

test("grantFolder and workspace agree on normal granted folders", async () => {
  const { work, folder } = await setup();
  const record = baseRecord([], "read_write");
  grantFolder(record, folder.path, "rw", NOW);
  expect(record.folders.length).toBe(1);
  const workspace = new BaseWorkspace({
    baseId: record.base_id,
    folders: record.folders,
    policy: record.policy,
    now: () => NOW,
    record,
  });
  const result = await workspace.write(join(work, "from-grant.txt"), "hello");
  expect(result.changed).toBe(true);
});
