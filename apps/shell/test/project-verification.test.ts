import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadHostChecks, resolveHostCheck } from "@mars/workbench";
import {
  sandboxRefreshState,
  sandboxStatusBridge,
} from "../src/main/docker-setup";
import { startLocalWorkbench } from "../src/main/local-workbench";
import {
  buildDependencyInstallDockerArgs,
  hasInstalledDependencies,
  installProjectDependencies,
  PROJECT_VERIFICATION_IMAGE,
  projectChecksFile,
  readSavedProjectCheckNames,
  removeProjectChecks,
  saveProjectChecks,
  suggestProjectChecks,
} from "../src/main/project-verification";
import { ResultSchema } from "../src/main/protocol";

let root: string;
let source: string;
let approvals: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "mars-project-checks-")));
  source = join(root, "checkout");
  approvals = join(root, "approvals");
  await mkdir(source);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("detects supported scripts without enabling them and persists only those approved", async () => {
  const manifest = JSON.stringify({
    scripts: {
      test: "bun test",
      lint: "echo lint",
      typecheck: "",
      deploy: "echo deploy",
    },
  });
  await writeFile(join(source, "package.json"), manifest);
  const candidate = await suggestProjectChecks(source);
  expect(candidate?.checks).toEqual([
    { name: "test", steps: [{ name: "test", command: "bun test" }] },
    { name: "lint", steps: [{ name: "lint", command: "echo lint" }] },
  ]);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  if (!candidate) throw new Error("Missing proposal");
  await expect(
    saveProjectChecks(approvals, source, candidate, new Set()),
  ).rejects.toThrow();
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({ scripts: { test: "true" } }),
  );
  await saveProjectChecks(
    approvals,
    source,
    candidate,
    new Set(["test", "deploy"]),
  );
  const path = await projectChecksFile(approvals, source);
  if (!path) throw new Error("Missing saved checks");
  const checks = await loadHostChecks(path);
  expect(checks.map(({ id, argv }) => ({ id, argv }))).toEqual([
    {
      id: "project-test",
      argv: ["bun", "run", "--no-env-file", "--no-install", "test"],
    },
  ]);
  const overlay = checks[0]?.protected_files[0];
  expect(overlay?.path).toBe("package.json");
  expect(await readFile(overlay?.source ?? "", "utf8")).toBe(manifest);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(overlay?.source ?? "")).mode & 0o777).toBe(0o600);
  const updated = await suggestProjectChecks(source);
  if (!updated || !overlay)
    throw new Error("Missing updated proposal or overlay");
  await saveProjectChecks(approvals, source, updated, new Set(["test"]));
  await expect(stat(overlay.source)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(dirname(path))).toHaveLength(2);
  await removeProjectChecks(approvals, source);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  expect(await readdir(dirname(path))).toEqual([]);
});

test("proposes lifecycle scripts in the same order Bun runs them", async () => {
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      scripts: {
        pretest: "echo before",
        test: "echo during",
        posttest: "echo after",
        prelint: "x".repeat(1001),
        lint: "echo lint",
      },
    }),
  );
  expect((await suggestProjectChecks(source))?.checks).toEqual([
    {
      name: "test",
      steps: [
        { name: "pretest", command: "echo before" },
        { name: "test", command: "echo during" },
        { name: "posttest", command: "echo after" },
      ],
    },
  ]);
  const result = Bun.spawnSync(
    [process.execPath, "run", "--no-env-file", "--no-install", "test"],
    { cwd: source },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("before\nduring\nafter\n");
});

test("does not read symlink manifests or transfer approvals to a replacement checkout", async () => {
  const manifest = JSON.stringify({ scripts: { test: "bun test" } });
  const external = join(root, "external.json");
  const packagePath = join(source, "package.json");
  await writeFile(external, manifest);
  await symlink(external, packagePath);
  expect(await suggestProjectChecks(source)).toBeUndefined();
  await rm(packagePath);
  await writeFile(packagePath, manifest);
  const candidate = await suggestProjectChecks(source);
  if (!candidate) throw new Error("Missing proposal");
  await saveProjectChecks(approvals, source, candidate, new Set(["test"]));
  await rename(source, join(root, "old-checkout"));
  await mkdir(source);
  await writeFile(packagePath, manifest);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  await expect(
    saveProjectChecks(approvals, source, candidate, new Set(["test"])),
  ).rejects.toThrow("same folder");
});

test("the local workbench advertises approved checks and reports when Docker is unavailable", async () => {
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({ scripts: { test: "bun test" } }),
  );
  const candidate = await suggestProjectChecks(source);
  if (!candidate) throw new Error("Missing proposal");
  const resources = join(root, "resources");
  await mkdir(resources);
  await symlink(process.execPath, join(resources, "bun"));
  await symlink(resolve("apps"), join(resources, "apps"));
  await saveProjectChecks(approvals, source, candidate, new Set(["test"]));
  const other = join(root, "other");
  await mkdir(other);
  const state = join(root, "Application Support", "state");
  const alias = join(root, "state-alias");
  const unsafe = join(root, "state,with,commas");
  await mkdir(unsafe);
  await symlink(unsafe, alias);
  for (const options of [
    {
      project: source,
      state,
      unavailable: "Docker CLI is not installed or executable",
      refresh: "idle",
    },
    { project: other, state, unavailable: undefined, refresh: "unavailable" },
    {
      project: source,
      state: alias,
      unavailable:
        "The private workspace path contains characters that Docker mounts do not support",
      refresh: "unavailable",
    },
  ]) {
    const workbench = startLocalWorkbench({
      resources,
      source: options.project,
      state: options.state,
      projectVerificationRoot: approvals,
      dockerPath: join(root, "missing-docker"),
    });
    try {
      const connection = await workbench.connection();
      if (!connection.ok) throw new Error(connection.reason);
      expect(
        await sandboxRefreshState(sandboxStatusBridge(connection.connection)),
      ).toBe(options.refresh);
      const response = await fetch(`${connection.connection.url}/v1/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${connection.connection.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ method: "workbench.describe", params: {} }),
      });
      const payload = ResultSchema["workbench.describe"].parse(
        (await response.json()).result,
      );
      if (options.project === source) {
        expect(payload.checks?.map(({ id }) => id)).toEqual(["project-test"]);
        expect(payload.verification_readiness?.reason).toBe(
          options.unavailable,
        );
      } else {
        expect(payload.checks ?? []).toEqual([]);
        expect(payload.verification_readiness).toBeUndefined();
      }
    } finally {
      await workbench.stop();
    }
  }
}, 30000);

test("detects declared dependencies and lockfiles, installs into an isolated mount, attaches readonly_mounts, and prunes old snapshots", async () => {
  const manifestV1 = JSON.stringify({
    scripts: { test: "bun test", lint: "echo lint" },
    dependencies: { zod: "^3.23.0" },
    devDependencies: { typescript: "^5.0.0", zod: "^3.23.0" },
  });
  await writeFile(join(source, "package.json"), manifestV1);
  await writeFile(join(source, "bun.lock"), "lockfile-v1\n");
  await writeFile(join(source, "secret.txt"), "do-not-copy\n");

  const proposalV1 = await suggestProjectChecks(source);
  if (!proposalV1) throw new Error("Missing proposal");
  expect(proposalV1.dependencies.declared).toBe(true);
  expect(proposalV1.dependencies.count).toBe(2);
  expect(proposalV1.dependencies.lockfile?.name).toBe("bun.lock");
  expect(proposalV1.dependencies.lockfile?.frozenLockfile).toBe(true);

  const dockerArgs = buildDependencyInstallDockerArgs({
    stagingDir: "/tmp/mars-deps-staging",
    frozenLockfile: true,
    uid: 1000,
    gid: 1000,
  });
  expect(dockerArgs).toContain("--pull=never");
  expect(dockerArgs).toContain("--read-only");
  expect(dockerArgs).toContain("--ignore-scripts");
  expect(dockerArgs).toContain("--frozen-lockfile");
  expect(dockerArgs).toContain(PROJECT_VERIFICATION_IMAGE);
  expect(() =>
    buildDependencyInstallDockerArgs({
      stagingDir: "/tmp/bad,dir",
      uid: 1000,
      gid: 1000,
    }),
  ).toThrow();
  expect(() =>
    buildDependencyInstallDockerArgs({
      stagingDir: "/tmp/mars-deps-staging",
      image: "oven/bun:latest",
      uid: 1000,
      gid: 1000,
    }),
  ).toThrow();

  let stagingFiles: string[] = [];
  const installed = await installProjectDependencies(
    approvals,
    source,
    proposalV1,
    async (args) => {
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg
        .replace(/^type=bind,src=/, "")
        .replace(/,dst=\/workspace$/, "");
      stagingFiles = (await readdir(stagingDir)).sort();
      await mkdir(join(stagingDir, "node_modules", "zod"), { recursive: true });
      await writeFile(
        join(stagingDir, "node_modules", "zod", "index.js"),
        "export const ok = true;\n",
      );
      return { ok: true, output: "installed" };
    },
  );
  if (!installed.ok) throw new Error("Expected install to succeed");
  expect(
    installed.mountDir.startsWith(`deps-${proposalV1.dependencies.digest}-`),
  ).toBe(true);
  expect(stagingFiles).toEqual(["bun.lock", "package.json"]);
  expect(
    await hasInstalledDependencies(
      approvals,
      source,
      proposalV1.dependencies.digest,
    ),
  ).toBe(true);

  await saveProjectChecks(approvals, source, proposalV1, new Set(["test"]), {
    dependencies: { digest: installed.digest, mountDir: installed.mountDir },
  });
  expect(await readSavedProjectCheckNames(approvals, source)).toEqual(["test"]);
  const checksPath = await projectChecksFile(approvals, source);
  if (!checksPath) throw new Error("Missing saved checks");
  const loaded = await loadHostChecks(checksPath);
  expect(loaded[0]?.protected_files.map((file) => file.path)).toEqual([
    "package.json",
    "bun.lock",
  ]);
  expect(loaded[0]?.readonly_mounts).toEqual([
    {
      path: "node_modules",
      source: join(dirname(checksPath), installed.mountDir, "node_modules"),
      sha256: installed.digest,
    },
  ]);
  const resolved = await resolveHostCheck(loaded[0]!);
  expect(resolved.readonlyMounts).toEqual([
    {
      target: "node_modules",
      source: join(dirname(checksPath), installed.mountDir, "node_modules"),
    },
  ]);

  // Reinstalling for the same manifest creates a distinct snapshot & check digest.
  const reinstalled = await installProjectDependencies(
    approvals,
    source,
    proposalV1,
    async (args) => {
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg
        .replace(/^type=bind,src=/, "")
        .replace(/,dst=\/workspace$/, "");
      await mkdir(join(stagingDir, "node_modules", "zod"), { recursive: true });
      return { ok: true, output: "reinstalled" };
    },
  );
  if (!reinstalled.ok) throw new Error("Expected reinstall to succeed");
  expect(reinstalled.digest).not.toBe(installed.digest);
  expect(reinstalled.mountDir).not.toBe(installed.mountDir);
  await saveProjectChecks(approvals, source, proposalV1, new Set(["test"]), {
    dependencies: {
      digest: reinstalled.digest,
      mountDir: reinstalled.mountDir,
    },
  });
  const reloadedAfterReinstall = await loadHostChecks(checksPath);
  const resolvedAfterReinstall = await resolveHostCheck(
    reloadedAfterReinstall[0]!,
  );
  expect(resolvedAfterReinstall.sha256).not.toBe(resolved.sha256);

  // Failing install cleans up staging and returns failure reason.
  const failed = await installProjectDependencies(
    approvals,
    source,
    proposalV1,
    async () => ({ ok: false, output: "registry error" }),
  );
  expect(failed).toEqual({ ok: false, reason: "registry error" });
  expect(
    (await readdir(dirname(checksPath))).some((name) =>
      name.startsWith("deps-staging-"),
    ),
  ).toBe(false);

  // Saving with a missing dependency snapshot fails closed.
  await expect(
    saveProjectChecks(approvals, source, proposalV1, new Set(["test"]), {
      dependencies: {
        digest: "0".repeat(64),
        mountDir: `deps-${"0".repeat(64)}-${"0".repeat(16)}`,
      },
    }),
  ).rejects.toThrow("missing");

  // Updating to a new dependency set prunes old deps-* directory.
  await writeFile(join(source, "bun.lock"), "lockfile-v2\n");
  const proposalV2 = await suggestProjectChecks(source);
  if (!proposalV2) throw new Error("Missing proposalV2");
  expect(proposalV2.dependencies.digest).not.toBe(
    proposalV1.dependencies.digest,
  );
  const installedV2 = await installProjectDependencies(
    approvals,
    source,
    proposalV2,
    async (args) => {
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg
        .replace(/^type=bind,src=/, "")
        .replace(/,dst=\/workspace$/, "");
      await mkdir(join(stagingDir, "node_modules"), { recursive: true });
      return { ok: true, output: "" };
    },
  );
  if (!installedV2.ok) throw new Error("Expected V2 install to succeed");
  await saveProjectChecks(approvals, source, proposalV2, new Set(["test"]), {
    dependencies: {
      digest: installedV2.digest,
      mountDir: installedV2.mountDir,
    },
  });
  expect(
    await hasInstalledDependencies(
      approvals,
      source,
      proposalV1.dependencies.digest,
    ),
  ).toBe(false);
  expect(
    await hasInstalledDependencies(
      approvals,
      source,
      proposalV2.dependencies.digest,
    ),
  ).toBe(true);

  // Removing checks prunes deps-* as well.
  await removeProjectChecks(approvals, source);
  expect(await readdir(dirname(checksPath))).toEqual([]);
});

test("skips symlinked lockfiles and falls back to non-frozen lockfile detection", async () => {
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      scripts: { test: "bun test" },
      dependencies: { ms: "^2.1.3" },
    }),
  );
  const externalLock = join(root, "external.lock");
  await writeFile(externalLock, "outside");
  await symlink(externalLock, join(source, "bun.lock"));
  await writeFile(join(source, "package-lock.json"), '{"lockfileVersion":3}\n');
  const proposal = await suggestProjectChecks(source);
  expect(proposal?.dependencies.lockfile?.name).toBe("package-lock.json");
  expect(proposal?.dependencies.lockfile?.frozenLockfile).toBe(false);
});

test("detects, stages, and protects workspace member manifests for monorepos", async () => {
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      name: "mono-root",
      workspaces: ["packages/**"],
      scripts: { test: "bun test" },
    }),
  );
  await mkdir(join(source, "packages", "core"), { recursive: true });
  await mkdir(join(source, "packages", "nested", "util"), { recursive: true });
  await writeFile(
    join(source, "packages", "core", "package.json"),
    JSON.stringify({
      name: "@mono/core",
      dependencies: { ms: "^2.1.3" },
    }),
  );
  await writeFile(
    join(source, "packages", "nested", "util", "package.json"),
    JSON.stringify({
      name: "@mono/util",
      dependencies: { zod: "^3.23.0" },
    }),
  );
  const proposal = await suggestProjectChecks(source);
  if (!proposal) throw new Error("Missing monorepo proposal");
  expect(proposal.dependencies.declared).toBe(true);
  expect(proposal.dependencies.count).toBe(2);
  expect(proposal.dependencies.workspaceManifests.map((m) => m.path)).toEqual([
    "packages/core/package.json",
    "packages/nested/util/package.json",
  ]);

  let stagedMember = "";
  const installed = await installProjectDependencies(
    approvals,
    source,
    proposal,
    async (args) => {
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg
        .replace(/^type=bind,src=/, "")
        .replace(/,dst=\/workspace$/, "");
      stagedMember = await readFile(
        join(stagingDir, "packages", "core", "package.json"),
        "utf8",
      );
      await mkdir(join(stagingDir, "node_modules"), { recursive: true });
      return { ok: true, output: "" };
    },
  );
  if (!installed.ok) throw new Error("Expected monorepo install to succeed");
  expect(stagedMember).toContain("@mono/core");
  await saveProjectChecks(approvals, source, proposal, new Set(["test"]), {
    dependencies: { digest: installed.digest, mountDir: installed.mountDir },
  });
  const checksPath = await projectChecksFile(approvals, source);
  const loaded = await loadHostChecks(checksPath!);
  expect(loaded[0]?.protected_files.map((file) => file.path)).toEqual([
    "package.json",
    "packages/core/package.json",
    "packages/nested/util/package.json",
  ]);
});
