import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConnectionFile } from "./connection-file";
import {
  ensurePrivateStateDirectory,
  hasPrivateStateAccess,
} from "./private-state";

test.skipIf(process.platform !== "win32")(
  "private state and connection files reject an ACL granting access to Everyone",
  async () => {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "mars-acl-"));
    const root = join(scratch, "private");
    const file = join(root, "connection.json");
    const grantEveryone = (path: string) => {
      execFileSync("icacls.exe", [path, "/grant", "*S-1-1-0:(R)"]);
    };
    try {
      let diagnosis: string | undefined;
      const created = await ensurePrivateStateDirectory(root, (failure) => {
        diagnosis = failure;
      });
      expect(created, diagnosis).toBe(true);
      await writeFile(file, "{}");
      expect(await hasPrivateStateAccess(root, await stat(root))).toBe(true);
      expect((await readConnectionFile(file)).ok).toBe(true);
      grantEveryone(file);
      expect(await readConnectionFile(file)).toEqual({
        ok: false,
        reason: "Connection file does not have a private Windows ACL.",
      });
      grantEveryone(root);
      expect(await hasPrivateStateAccess(root, await stat(root))).toBe(false);
      expect(await ensurePrivateStateDirectory(root)).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  20_000,
);
