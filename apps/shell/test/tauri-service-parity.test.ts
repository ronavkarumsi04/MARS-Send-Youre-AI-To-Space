import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG } from "../src/runtime/extension-catalog";

const service = join(import.meta.dir, "../src-tauri/service-bridge.ts");

function call(channel: string, payload: object, root = "", env = process.env) {
  const reply = Bun.spawnSync(
    [process.execPath, "--no-env-file", service, channel, "", root, root],
    { stdin: Buffer.from(JSON.stringify(payload)), env },
  );
  expect(reply.exitCode).toBe(0);
  return JSON.parse(reply.stdout.toString());
}

test("Tauri lists paused, expired, customized, and unchanged catalog entries", () => {
  const [paused, expired, conflict, unchanged] = CATALOG.map(({ id }) => id);
  const entries = call("extension-plan", {
    action: { action: "list" },
    status: {
      installed: [],
      paused: [paused],
      expired: [expired],
      conflicts: [conflict],
    },
  });
  expect(entries[0].description).toStartWith("Paused for a security update.");
  expect(entries[1].description).toStartWith(
    "Approval expired. Add again to renew.",
  );
  expect(entries[2].description).toStartWith(
    "Add again to review restoring customized instructions.",
  );
  expect(entries[3]).toMatchObject({
    id: unchanged,
    description: CATALOG[3]?.description,
  });
});

test("Tauri extension plans explain renewal and removal without bypassing the preview", () => {
  const id = "mcp-filesystem";
  const status = { installed: [], expired: [], conflicts: [] };
  const add = call("extension-plan", {
    action: { action: "install", id },
    status,
  });
  expect(add.message).toContain("Bundled with MARS");
  expect(add.message).toContain("Approval lasts 30 days.");
  const action = { action: "remove", id };
  expect(call("extension-plan", { action, status })).toBeNull();
  const remove = call("extension-plan", {
    action,
    status: {
      ...status,
      removal: { id, archive: [], keep: [], revision: "a".repeat(64) },
    },
  });
  expect(remove.message).toContain("Any current approval is revoked.");
  expect(remove.operation).toEqual({ ...action, revision: "a".repeat(64) });
});

test("Tauri Git inspection requires consent and rechecks the approved configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-tauri-git-"));
  const git = (...args: string[]) => {
    expect(Bun.spawnSync(["git", "-C", root, ...args]).exitCode).toBe(0);
  };
  try {
    git("init");
    const request = { action: "changes" };
    const { gitApprovalRequired } = call("ide", request, root);
    expect(gitApprovalRequired).toMatch(/^[a-f0-9]{64}$/);
    const approved = { ...request, gitApproval: gitApprovalRequired };
    expect(call("ide", approved, root)).toMatchObject({
      ok: true,
      kind: "changes",
      changes: [],
    });
    git("config", "filter.fixture.required", "false");
    const changed = call("ide", approved, root);
    expect(changed.gitApprovalRequired).toMatch(/^[a-f0-9]{64}$/);
    expect(changed.gitApprovalRequired).not.toBe(gitApprovalRequired);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "the Tauri clipboard fallback uses xsel if present",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-tauri-clipboard-"));
    try {
      const env = { ...process.env, PATH: root };
      const request = { action: "copy", text: "fixture" };
      expect(call("ide", request, root, env)).toEqual({
        ok: false,
        error: "The system clipboard is unavailable.",
      });
      await writeFile(
        join(root, "xsel"),
        '#!/bin/sh\nread -r data || :\n[ "$*" = "--clipboard --input" ] && [ "$data" = fixture ]\n',
        { mode: 0o700 },
      );
      expect(call("ide", request, root, env)).toEqual({
        ok: true,
        kind: "done",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
