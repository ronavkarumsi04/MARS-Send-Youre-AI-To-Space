import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasPrivateStateAccess } from "@mars/contracts/private-state";
import {
  createInMemoryArtifactStore,
  createLocalWorkspaceProvider,
  DEFAULT_WORKSPACE_LIMITS,
  snapshotTree,
  WorkspacePolicyError,
} from "../src";
import {
  isAbsoluteHostPath,
  isSupportedWorkspacePath,
  relativeWorkspacePath,
  workspacePathKey,
  workspacePathsOverlap,
} from "../src/paths";
import { context, createStubRunner } from "./helpers";

test("Windows host paths require a local drive and an unambiguous root", () => {
  for (const path of ["C:\\", "d:/work tree", "E:\\Zoë (dev)\\src"]) {
    expect(isAbsoluteHostPath(path, "win32")).toBe(true);
    expect(isAbsoluteHostPath(path, "linux")).toBe(false);
  }
  for (const path of [
    "C:",
    "d:src",
    "\\src",
    "/src",
    "\\\\server\\share",
    "\\\\?\\C:\\src",
    "C:/src/D:/file",
  ]) {
    expect(isAbsoluteHostPath(path, "win32")).toBe(false);
  }
  expect(isAbsoluteHostPath("/src", "linux")).toBe(true);
});

test("workspace paths reject ambiguous Windows names without reinterpreting POSIX filenames", () => {
  for (const path of [
    "dir/D:readme",
    "src/file:stream",
    "src/NUL.log",
    "aux .txt",
    "COM¹",
    "dir/Lpt2.ts",
    "a./b",
    "a /b",
    "file?",
    "CONIN$",
  ]) {
    expect(isSupportedWorkspacePath(path, "win32")).toBe(false);
    expect(isSupportedWorkspacePath(path, "linux")).toBe(true);
  }
  for (const path of ["src/auxiliary.ts", "COM10", "dir/a b", "résumé.md"]) {
    expect(isSupportedWorkspacePath(path, "win32")).toBe(true);
  }
  for (const path of ["D:readme", "C:/src", "src\\file", "a/../b"]) {
    expect(isSupportedWorkspacePath(path, "win32")).toBe(false);
    expect(isSupportedWorkspacePath(path, "linux")).toBe(false);
  }
});

test("native search paths become repository paths only on their own drive", () => {
  expect(
    relativeWorkspacePath("C:\\Repo", "c:/repo/src\\file.ts", "win32"),
  ).toBe("src/file.ts");
  expect(
    relativeWorkspacePath("C:\\Repo", "D:\\repo\\file", "win32"),
  ).toBeNull();
  expect(
    relativeWorkspacePath("C:\\Repo", "C:\\Repo2\\file", "win32"),
  ).toBeNull();
  expect(relativeWorkspacePath("/repo", "/repo/src\\file", "linux")).toBeNull();
  expect(relativeWorkspacePath("/repo", "/repo/..test/file", "linux")).toBe(
    "..test/file",
  );
});

test("host comparison keys fold Windows case but not POSIX case", () => {
  for (const [left, right] of [
    ["İ", "i\u0307"],
    ["ß", "ss"],
    ["\u{10400}", "\u{10428}"],
  ] as const) {
    expect(workspacePathKey(left, "win32")).not.toBe(
      workspacePathKey(right, "win32"),
    );
  }
  expect(workspacePathKey("ΟΣ", "win32")).toBe(workspacePathKey("οσ", "win32"));
  expect(workspacePathsOverlap("Tests", "tests/one.ts", "win32")).toBe(true);
  expect(workspacePathsOverlap("tests/one.ts", "Tests", "win32")).toBe(true);
  expect(workspacePathsOverlap("Tests", "tests/one.ts", "linux")).toBe(false);
  expect(workspacePathsOverlap("Tests", "tests2/one.ts", "win32")).toBe(false);
  expect(workspacePathKey("Src/Foo", "win32")).toBe(
    workspacePathKey("src/foo", "win32"),
  );
  expect(workspacePathKey("Src/Foo", "linux")).not.toBe(
    workspacePathKey("src/foo", "linux"),
  );
});

test.skipIf(process.platform === "win32")(
  "snapshots apply the same drive-prefix policy as workspace reads",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-paths-"));
    try {
      await writeFile(join(root, "D:readme"), "test");
      const limits = DEFAULT_WORKSPACE_LIMITS;
      await expect(snapshotTree(root, { limits })).rejects.toBeInstanceOf(
        WorkspacePolicyError,
      );
      const tree = await snapshotTree(root, {
        limits,
        tolerateUnsupportedNames: true,
        skipped: [],
      });
      expect(tree.files).toEqual([]);
      expect(tree.skipped).toEqual([
        { path: "D:readme", reason: "unsupported-name" },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "win32")(
  "Windows provider accepts the native temp path but not junctions",
  async () => {
    const base = await mkdtemp(join(tmpdir(), "mars-path-"));
    const sourceRoot = join(base, "source");
    const rootDir = join(base, "state");
    const options = {
      sourceRoot,
      rootDir,
      artifacts: createInMemoryArtifactStore(),
    };
    try {
      await mkdir(sourceRoot);
      const provider = await createLocalWorkspaceProvider(options);
      await provider.close();
      const link = join(base, "alias");
      await symlink(rootDir, link, "junction");
      for (const path of [link, join(link, "nested")]) {
        await expect(
          createLocalWorkspaceProvider({ ...options, rootDir: path }),
        ).rejects.toBeInstanceOf(WorkspacePolicyError);
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
  30000,
);

test("private provider roots support nested search and reject public Windows ACLs", async () => {
  const base = await mkdtemp(join(await realpath(tmpdir()), "mars workspace-"));
  const sourceRoot = join(base, "source");
  const rootDir = join(base, "state");
  const options = {
    rootDir,
    sourceRoot,
    artifacts: createInMemoryArtifactStore(),
    sandbox: createStubRunner(async ({ workspaceDir }) => {
      expect(
        await hasPrivateStateAccess(workspaceDir, await stat(workspaceDir)),
      ).toBe(true);
      if (process.platform === "win32") {
        const overlay = join(workspaceDir, "protected.ts");
        expect(await hasPrivateStateAccess(overlay, await stat(overlay))).toBe(
          true,
        );
      }
      expect(existsSync(join(workspaceDir, "src", "one.ts"))).toBe(
        process.platform !== "win32",
      );
      return { exitCode: 0 };
    }),
  };
  try {
    await mkdir(join(sourceRoot, "src"), { recursive: true });
    await writeFile(join(sourceRoot, "src", "one.ts"), "needle\n");
    const provider = await createLocalWorkspaceProvider(options);
    try {
      expect(await hasPrivateStateAccess(rootDir, await stat(rootDir))).toBe(
        true,
      );
      const workspace = await provider.prepare(context, "task-nested");
      for (const path of ["src", "src/one.ts"]) {
        const result = await provider.search(context, workspace, {
          path,
          pattern: "needle",
        });
        expect(result.matches.map((match) => match.path)).toEqual([
          "src/one.ts",
        ]);
      }
      const check = await provider.runCheck(context, workspace, {
        argv: ["test"],
        timeoutMs: 1000,
        exclude: ["SRC/"],
        overlay: [
          { path: "protected.ts", data: new TextEncoder().encode("check") },
        ],
      });
      expect(check.exit_code).toBe(0);
    } finally {
      await provider.close();
    }
    if (process.platform === "win32") {
      execFileSync("icacls.exe", [rootDir, "/grant", "*S-1-1-0:(R)"]);
      await expect(createLocalWorkspaceProvider(options)).rejects.toThrow(
        /private Windows ACL/,
      );
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 30000);
