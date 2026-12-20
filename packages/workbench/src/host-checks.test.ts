import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOwnsPath, loadHostChecks, resolveHostCheck } from "./host-checks";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mars-host-checks-ro-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("loadHostChecks and resolveHostCheck resolve readonly_mounts, bind their digest, and fail closed on invalid targets", async () => {
  const pkgPath = join(root, "package.json");
  const depsDir = join(root, "deps", "node_modules");
  await mkdir(depsDir, { recursive: true });
  await writeFile(pkgPath, '{"scripts":{"test":"bun test"}}\n');
  const checksPath = join(root, "checks.json");
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  await writeFile(
    checksPath,
    JSON.stringify({
      schema_version: 1,
      checks: [
        {
          id: "project-test",
          label: "Project script: test",
          argv: ["bun", "run", "--no-env-file", "--no-install", "test"],
          protected_files: [{ path: "package.json", source: "package.json" }],
          readonly_mounts: [
            {
              path: "node_modules",
              source: "deps/node_modules",
              sha256: digestA,
            },
          ],
        },
      ],
    }),
  );
  const loaded = await loadHostChecks(checksPath);
  const def = loaded[0];
  if (!def) throw new Error("Missing loaded check");
  expect(def.readonly_mounts).toEqual([
    { path: "node_modules", source: depsDir, sha256: digestA },
  ]);
  expect(checkOwnsPath(def, "node_modules")).toBe(true);
  expect(checkOwnsPath(def, "node_modules/pkg/index.js")).toBe(true);
  expect(checkOwnsPath(def, "src/index.ts")).toBe(false);
  const excluded = { ...def, exclude_paths: ["Tests/", "Readme.md"] };
  for (const path of [
    "tests/file.ts",
    "README.md",
    "Package.json",
    "NODE_MODULES/pkg/index.js",
  ]) {
    expect(checkOwnsPath(excluded, path, "win32")).toBe(true);
    expect(checkOwnsPath(excluded, path, "linux")).toBe(false);
  }
  expect(checkOwnsPath(excluded, "teststuff/file.ts", "win32")).toBe(false);

  const resolvedA = await resolveHostCheck(def);
  expect(resolvedA.readonlyMounts).toEqual([
    { target: "node_modules", source: depsDir },
  ]);
  const resolvedB = await resolveHostCheck({
    ...def,
    readonly_mounts: [
      { path: "node_modules", source: depsDir, sha256: digestB },
    ],
  });
  expect(resolvedB.sha256).not.toBe(resolvedA.sha256);

  const symlinkDeps = join(root, "deps-link");
  await symlink(depsDir, symlinkDeps, "dir");
  await expect(
    resolveHostCheck({
      ...def,
      readonly_mounts: [
        { path: "node_modules", source: symlinkDeps, sha256: digestA },
      ],
    }),
  ).rejects.toThrow("not a directory");
  await expect(
    resolveHostCheck({
      ...def,
      readonly_mounts: [
        {
          path: "node_modules",
          source: join(root, "missing"),
          sha256: digestA,
        },
      ],
    }),
  ).rejects.toThrow();
  await expect(
    resolveHostCheck({
      ...def,
      protected_files: [
        ...def.protected_files,
        { path: "vendor/protected.ts", source: pkgPath },
      ],
      readonly_mounts: [{ path: "vendor", source: depsDir, sha256: digestA }],
    }),
  ).rejects.toThrow("overlaps a protected file");
});
