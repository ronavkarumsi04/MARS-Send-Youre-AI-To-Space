import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFile,
  lstat,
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
import { createIde } from "../src/main/ide";
import { IDE_FILE_HELPER } from "../src/main/ide-files";
import type { IdeApi, IdeResult } from "../src/shared/ide";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "mars-ide-test-"));
  roots.push(root);
  return root;
}
async function workspace(ide: IdeApi) {
  const result = await ide.call({ action: "workspace" });
  if (!result.ok || result.kind !== "workspace")
    throw Error(JSON.stringify(result));
  return result.workspace.id;
}
async function git(root: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code) throw Error(error);
  return output;
}

test("local files are scoped, size-bounded and hash checked; concurrent saves cannot overwrite one another", async () => {
  const root = await directory(),
    outside = await directory();
  await writeFile(join(root, "main.ts"), "const answer = 1;\r\n");
  await writeFile(join(outside, "secret.txt"), "outside");
  await symlink(outside, join(root, "linked"));
  const ide = createIde({
    context: () => ({ root }),
    confirmCommand: async () => false,
    copy() {},
  });
  try {
    const id = await workspace(ide);
    for (const path of [
      "../secret.txt",
      "/etc/passwd",
      "linked/secret.txt",
      ".git/config",
      "a\\b",
    ])
      expect((await ide.call({ action: "read", workspace: id, path })).ok).toBe(
        false,
      );
    const read = await ide.call({
      action: "read",
      workspace: id,
      path: "main.ts",
    });
    if (!read.ok || read.kind !== "file") throw Error("read failed");
    expect(read.file.text).toBe("const answer = 1;\r\n");
    const results = await Promise.all(
      ["first\r\n", "second\r\n"].map((text) =>
        ide.call({
          action: "save",
          workspace: id,
          path: "main.ts",
          hash: read.file.hash,
          text,
        }),
      ),
    );
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(await readFile(join(root, "main.ts"), "utf8")).toBe("first\r\n");
    expect(
      (await readdir(root)).filter((name) => name.startsWith(".mars-ide-")),
    ).toEqual([]);
    await writeFile(join(root, "big.txt"), "x".repeat(512 * 1024 + 1));
    expect(
      (await ide.call({ action: "read", workspace: id, path: "big.txt" })).ok,
    ).toBe(false);
  } finally {
    ide.dispose();
  }
});

async function helper(root: string, request: object, prelude: string) {
  const identity = await lstat(root);
  const child = Bun.spawn(
    ["node", "--eval", prelude + "\n" + IDE_FILE_HELPER],
    {
      cwd: root,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  child.stdin.write(
    JSON.stringify({
      ...request,
      identity: { dev: String(identity.dev), ino: String(identity.ino) },
    }),
  );
  child.stdin.end();
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return JSON.parse(output) as IdeResult;
}

test("partial-write failure leaves original bytes intact and removes only its temporary file", async () => {
  const root = await directory();
  const original = "original\r\n";
  await writeFile(join(root, "main.txt"), original);
  const result = await helper(
    root,
    {
      action: "save",
      path: "main.txt",
      text: "replacement",
      hash: createHash("sha256").update(original).digest("hex"),
    },
    `const fakeFs = require("node:fs"); fakeFs.writeFileSync = (fd) => { fakeFs.writeSync(fd, Buffer.from("partial")); throw Error("ENOSPC: fixture disk full"); };`,
  );
  expect(result.ok).toBe(false);
  expect(await readFile(join(root, "main.txt"), "utf8")).toBe(original);
  expect(await readdir(root)).toEqual(["main.txt"]);
});

test("swapping an ancestor for an outside symlink cannot redirect a file open", async () => {
  const root = await directory(),
    outside = await directory();
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "main.txt"), "inside");
  await writeFile(join(outside, "main.txt"), "outside-secret");
  const prelude = `const raceFs = require("node:fs"); const originalOpen = raceFs.openSync; raceFs.openSync = function(name, ...args) { if (name === "main.txt") { raceFs.renameSync(${JSON.stringify(join(root, "src"))}, ${JSON.stringify(join(root, "moved"))}); raceFs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(join(root, "src"))}); } return originalOpen.call(this, name, ...args); };`;
  const result = await helper(
    root,
    { action: "read", path: "src/main.txt" },
    prelude,
  );
  expect(result).toMatchObject({
    ok: true,
    kind: "file",
    file: { text: "inside" },
  });
});

test("Git inspection requires consent for execution filters and scopes subfolder changes and literal paths", async () => {
  const root = await directory(),
    project = join(root, "app");
  await mkdir(project);
  await git(root, "init", "--initial-branch=main");
  await writeFile(join(root, "outside.txt"), "OUTSIDE_MARKER\n");
  await writeFile(join(project, "main.txt"), "original\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "fixture");
  await writeFile(join(project, "main.txt"), "updated\n");
  await mkdir(join(project, "new"));
  await writeFile(join(project, "new", "fresh.txt"), "fresh\n");
  await writeFile(join(root, "outside.txt"), "PRIVATE_CHANGED_OUTSIDE\n");
  await writeFile(join(project, ".gitattributes"), "*.txt filter=probe\n");
  const marker = join(root, "filter-ran");
  await appendFile(
    join(root, ".git", "config"),
    `\n[filter "probe"]\n\tclean = "touch '${marker}'; cat"\n\trequired = true\n`,
  );
  let approve = false;
  const ide = createIde({
    context: () => ({ root: project }),
    confirmCommand: async (command) => approve && command.startsWith("Git status and diff"),
    copy() {},
  });
  try {
    const id = await workspace(ide);
    expect((await ide.call({ action: "changes", workspace: id })).ok).toBe(false);
    expect(await Bun.file(marker).exists()).toBe(false);
    approve = true;
    const changes = await ide.call({ action: "changes", workspace: id });
    expect(changes).toMatchObject({
      ok: true,
      kind: "changes",
      changes: expect.arrayContaining([
        { path: "main.txt", status: " M" },
        { path: "new/fresh.txt", status: "??" },
      ]),
    });
    const diff = await ide.call({
      action: "diff",
      workspace: id,
      path: "main.txt",
    });
    expect(diff.ok && diff.kind === "diff" && diff.text).toContain("+updated");
    const outsideDiff = await ide.call({
      action: "diff",
      workspace: id,
      path: ":(top)outside.txt",
    });
    expect(JSON.stringify(outsideDiff)).not.toContain(
      "PRIVATE_CHANGED_OUTSIDE",
    );
    expect(await Bun.file(marker).exists()).toBe(true);
    expect(
      await ide.call({ action: "run", workspace: id, command: "touch denied" }),
    ).toMatchObject({ ok: false });
    expect(await Bun.file(join(project, "denied")).exists()).toBe(false);
  } finally {
    ide.dispose();
  }
});

test("a tracked file whose staged and unstaged edits cancel is not presented as a new file", async () => {
  const root = await directory();
  await git(root, "init", "--initial-branch=main");
  await writeFile(join(root, "main.txt"), "original\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "fixture");
  await writeFile(join(root, "main.txt"), "staged\n");
  await git(root, "add", ".");
  await writeFile(join(root, "main.txt"), "original\n");
  const ide = createIde({
    context: () => ({ root }),
    confirmCommand: async (command) => command.startsWith("Git status and diff"),
    copy() {},
  });
  try {
    const result = await ide.call({
      action: "diff",
      workspace: await workspace(ide),
      path: "main.txt",
    });
    expect(result.ok && result.kind === "diff" && result.text).toContain(
      "No net changes",
    );
  } finally {
    ide.dispose();
  }
});
