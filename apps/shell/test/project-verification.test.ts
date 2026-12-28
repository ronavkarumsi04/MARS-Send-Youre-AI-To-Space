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
  attachProjectDependencies,
  buildDependencyInstallDockerArgs,
  detectProjectDependencies,
  detectProjectVerification,
  hasInstalledDependencies,
  installProjectDependencies,
  PROJECT_VERIFICATION_IMAGE,
  projectChecksFile,
  readProjectChecks,
  removeProjectChecks,
  saveProjectChecks,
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

const protectedScript = "test -f README.md";

async function writeChecks(
  file = join(root, "checks.json"),
  script = "check.sh",
) {
  await writeFile(
    file,
    JSON.stringify({
      schema_version: 1,
      checks: [
        {
          id: "project-test",
          label: "Project test",
          argv: ["sh", ".mars-check.sh"],
          protected_files: [{ path: ".mars-check.sh", source: script }],
        },
        {
          id: "project-lint",
          label: "Project lint",
          argv: ["sh", "-c", "echo lint"],
        },
      ],
    }),
  );
  return file;
}

async function projectProposal() {
  await writeFile(join(root, "check.sh"), protectedScript);
  return readProjectChecks(source, await writeChecks());
}

test("detects Bun scripts in priority order and snapshots the manifest", async () => {
  const manifest = JSON.stringify({
    scripts: {
      test: "bun test",
      "test:unit": "bun test test/unit",
      lint: "bunx biome check .",
      typecheck: "tsc --noEmit",
      build: "bun build ./index.ts",
    },
  });
  const manifestPath = join(source, "package.json");
  await writeFile(manifestPath, manifest);
  await writeFile(join(source, "bun.lock"), "{}");
  const proposal = await detectProjectVerification(source);
  if (!proposal) throw new Error("Expected a Bun proposal");
  expect(proposal.environment).toEqual({
    runtime: "bun",
    label: "Bun",
    sandboxSupported: true,
  });
  expect(proposal.commands).toEqual([
    {
      id: "detected-test",
      category: "test",
      label: "Run tests (bun run test)",
      argv: ["bun", "run", "test"],
      sourceScript: "test",
    },
    {
      id: "detected-lint",
      category: "lint",
      label: "Run lint (bun run lint)",
      argv: ["bun", "run", "lint"],
      sourceScript: "lint",
    },
    {
      id: "detected-build",
      category: "build",
      label: "Run build (bun run build)",
      argv: ["bun", "run", "build"],
      sourceScript: "build",
    },
  ]);
  await writeFile(manifestPath, '{"scripts":{"test":"exit 0"}}');
  await saveProjectChecks(
    approvals,
    source,
    proposal,
    new Set(["detected-test"]),
  );
  const path = await projectChecksFile(approvals, source);
  if (!path) throw new Error("Missing saved checks");
  const checks = await loadHostChecks(path, source);
  expect(checks.map(({ id }) => id)).toEqual(["detected-test"]);
  const [definition] = checks;
  if (!definition) throw new Error("Missing approved check");
  const [detectedCheck] = proposal.checks;
  if (!detectedCheck) throw new Error("Missing detected check");
  const [protectedFile] = definition.protected_files;
  expect(protectedFile?.path).toBe("package.json");
  expect(dirname(protectedFile?.source ?? "")).toBe(dirname(path));
  expect(await readFile(protectedFile?.source ?? "", "utf8")).toBe(manifest);
  expect((await resolveHostCheck(definition)).sha256).toBe(
    detectedCheck.sha256,
  );
});

test("uses only nonempty own script strings and falls back for Node projects", async () => {
  const path = join(source, "package.json");
  await writeFile(
    path,
    '{"scripts":{"__proto__":{"test":"unsafe","lint":"unsafe"},"test":null,"test:unit":"unit","lint":"  ","typecheck":"types","check":"check","build":false}}',
  );
  const proposal = await detectProjectVerification(source);
  expect(proposal?.environment.runtime).toBe("node");
  expect(proposal?.environment.sandboxSupported).toBe(true);
  expect(proposal?.commands.map(({ argv }) => argv)).toEqual([
    ["bun", "run", "test:unit"],
    ["bun", "run", "typecheck"],
  ]);
  await writeFile(path, '{"scripts":{"check":"check"}}');
  expect(
    (await detectProjectVerification(source))?.commands[0]?.sourceScript,
  ).toBe("check");
  await writeFile(path, '{"__proto__":{"scripts":{"test":"unsafe"}}}');
  expect((await detectProjectVerification(source))?.checks).toEqual([]);
  await writeFile(path, "{");
  expect(await detectProjectVerification(source)).toBeNull();
});

test.each([
  ["bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
] as const)(
  "recognizes %s but runs JavaScript checks with Bun",
  async (lock, runtime) => {
    await writeFile(
      join(source, "package.json"),
      '{"scripts":{"test":"test"}}',
    );
    await writeFile(join(source, lock), "");
    const proposal = await detectProjectVerification(source);
    expect(proposal?.environment.runtime).toBe(runtime);
    expect(proposal?.environment.sandboxSupported).toBe(true);
    expect(proposal?.checks[0]?.definition.argv).toEqual([
      "bun",
      "run",
      "test",
    ]);
  },
);

test.each([
  [
    "pyproject.toml",
    "[build-system]\n[tool.ruff]\n",
    "python",
    [["pytest"], ["ruff", "check", "."], ["python3", "-m", "build"]],
  ],
  [
    "Cargo.toml",
    '[package]\nname = "example"\n',
    "rust",
    [
      ["cargo", "test"],
      ["cargo", "clippy", "--all-targets"],
      ["cargo", "build"],
    ],
  ],
  [
    "go.mod",
    "module example.org/foo\n",
    "go",
    [
      ["go", "test", "./..."],
      ["go", "vet", "./..."],
      ["go", "build", "./..."],
    ],
  ],
] as const)(
  "detects %s commands and reports that the bundled sandbox is unsupported",
  async (name, bytes, runtime, commands) => {
    await writeFile(join(source, name), bytes);
    const proposal = await detectProjectVerification(source);
    expect(proposal?.environment.runtime).toBe(runtime);
    expect(proposal?.environment.sandboxSupported).toBe(false);
    expect(proposal?.commands.map(({ argv }) => argv)).toEqual(
      commands.map((argv) => [...argv]),
    );
    expect(proposal?.checks.map(({ overlay }) => overlay)).toEqual(
      commands.map(() => [
        { path: name, data: new TextEncoder().encode(bytes) },
      ]),
    );
  },
);

test.each(["pytest.ini", "setup.py", "requirements.txt"])(
  "detects a Python project from %s without executing it",
  async (name) => {
    await writeFile(join(source, name), "raise RuntimeError('not executed')");
    const proposal = await detectProjectVerification(source);
    expect(proposal?.environment.runtime).toBe("python");
    expect(
      proposal?.checks.map(({ definition, overlay }) => [
        definition.argv,
        overlay,
      ]),
    ).toEqual([[["pytest"], []]]);
  },
);

test("leaves optional Python checks out when they are only mentioned in comments", async () => {
  await writeFile(join(source, "pyproject.toml"), "# [build-system]\n# ruff\n");
  expect(
    (await detectProjectVerification(source))?.commands.map(({ argv }) => argv),
  ).toEqual([["pytest"]]);
});

test("ignores symlinked or oversized manifests and rejects an aliased project root", async () => {
  expect(await detectProjectVerification(source)).toBeNull();
  const outside = join(root, "outside.json");
  await writeFile(outside, '{"scripts":{"test":"test"}}');
  await symlink(outside, join(source, "package.json"));
  await writeFile(join(source, "pyproject.toml"), " ".repeat(64 * 1024 + 1));
  expect(await detectProjectVerification(source)).toBeNull();
  await writeFile(join(source, "go.mod"), "module example.org/foo");
  const alias = join(root, "alias");
  await symlink(source, alias);
  expect(await detectProjectVerification(alias)).toBeNull();
});

test("imports only selected host checks and preserves their reviewed definition and script outside the checkout", async () => {
  const candidate = await projectProposal();
  expect(candidate.checks.map(({ definition }) => definition.id)).toEqual([
    "project-test",
    "project-lint",
  ]);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  await expect(
    saveProjectChecks(approvals, source, candidate, new Set()),
  ).rejects.toThrow();
  await writeFile(join(root, "check.sh"), "exit 0");
  await writeFile(join(source, ".mars-check.sh"), "exit 0");
  await saveProjectChecks(
    approvals,
    source,
    candidate,
    new Set(["project-test", "unknown"]),
  );
  const path = await projectChecksFile(approvals, source);
  if (!path) throw new Error("Missing saved checks");
  const checks = await loadHostChecks(path, source);
  expect(checks.map(({ id, argv }) => ({ id, argv }))).toEqual([
    {
      id: "project-test",
      argv: ["sh", ".mars-check.sh"],
    },
  ]);
  const overlay = checks[0]?.protected_files[0];
  expect(overlay?.path).toBe(".mars-check.sh");
  expect(await readFile(overlay?.source ?? "", "utf8")).toBe(protectedScript);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(overlay?.source ?? "")).mode & 0o777).toBe(0o600);
  const updated = await readProjectChecks(source, join(root, "checks.json"));
  if (!updated || !overlay)
    throw new Error("Missing updated proposal or overlay");
  await saveProjectChecks(
    approvals,
    source,
    updated,
    new Set(["project-test"]),
  );
  await expect(stat(overlay.source)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(dirname(path))).toHaveLength(2);
  await removeProjectChecks(approvals, source);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  expect(await readdir(dirname(path))).toEqual([]);
});

test("refuses to import checkout-owned definitions or scripts", async () => {
  const file = await writeChecks(join(source, "checks.json"));
  await expect(readProjectChecks(source, file)).rejects.toThrow(
    "must be outside the checkout",
  );
  await writeFile(join(source, "check.sh"), "exit 0");
  await expect(
    readProjectChecks(
      source,
      await writeChecks(undefined, "checkout/check.sh"),
    ),
  ).rejects.toThrow("must be outside the checkout");
  await expect(
    saveProjectChecks(
      join(source, "approvals"),
      source,
      await projectProposal(),
      new Set(["project-test"]),
    ),
  ).rejects.toThrow("must be stored outside the project");
});

test("does not enable legacy script approvals or transfer host approvals to a replacement checkout", async () => {
  const candidate = await projectProposal();
  await saveProjectChecks(
    approvals,
    source,
    candidate,
    new Set(["project-test"]),
  );
  const path = await projectChecksFile(approvals, source);
  if (!path) throw new Error("Missing saved checks");
  const legacy = join(dirname(path), "checks.json");
  await rename(path, legacy);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  await rename(legacy, path);
  await rename(source, join(root, "old-checkout"));
  await mkdir(source);
  expect(await projectChecksFile(approvals, source)).toBeUndefined();
  await expect(
    saveProjectChecks(approvals, source, candidate, new Set(["project-test"])),
  ).rejects.toThrow("same folder");
});

test("the local workbench advertises approved checks and reports when Docker is unavailable", async () => {
  const candidate = await projectProposal();
  const resources = join(root, "resources");
  await mkdir(resources);
  await symlink(process.execPath, join(resources, "bun"));
  await symlink(resolve("apps"), join(resources, "apps"));
  await saveProjectChecks(
    approvals,
    source,
    candidate,
    new Set(["project-test"]),
  );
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
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      name: "dep-project",
      dependencies: { zod: "^3.23.0" },
      devDependencies: { typescript: "^5.0.0" },
    }),
  );
  await writeFile(join(source, "bun.lock"), "{}\n");
  const depProposal = await detectProjectDependencies(source);
  if (!depProposal) throw new Error("Missing dependency proposal");
  expect(depProposal.dependencies.declared).toBe(true);
  expect(depProposal.dependencies.count).toBe(2);
  expect(depProposal.dependencies.lockfile?.name).toBe("bun.lock");
  expect(depProposal.dependencies.lockfile?.frozenLockfile).toBe(true);
  expect(
    await hasInstalledDependencies(
      approvals,
      source,
      depProposal.dependencies.digest,
    ),
  ).toBe(false);

  const dockerArgs = buildDependencyInstallDockerArgs({
    stagingDir: "/tmp/stage",
    frozenLockfile: true,
  });
  expect(dockerArgs).toContain("--read-only");
  expect(dockerArgs).toContain("no-new-privileges");
  expect(dockerArgs).toContain(PROJECT_VERIFICATION_IMAGE);
  expect(dockerArgs.slice(-4)).toEqual([
    "bun",
    "install",
    "--ignore-scripts",
    "--frozen-lockfile",
  ]);
  expect(() =>
    buildDependencyInstallDockerArgs({
      stagingDir: "/tmp/stage",
      image: "oven/bun:latest",
    }),
  ).toThrow("pinned by sha256");

  let observedArgs: string[] = [];
  let stagedFiles: string[] = [];
  const installed = await installProjectDependencies(
    approvals,
    source,
    depProposal,
    async (args) => {
      observedArgs = args;
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg.slice(
        "type=bind,src=".length,
        mountArg.indexOf(",dst="),
      );
      stagedFiles = (await readdir(stagingDir)).sort();
      await mkdir(join(stagingDir, "node_modules", "zod"), { recursive: true });
      await writeFile(
        join(stagingDir, "node_modules", "zod", "index.js"),
        "export const ok = true;\n",
      );
      return { ok: true, output: "installed" };
    },
  );
  expect(installed.ok).toBe(true);
  if (!installed.ok) throw new Error(installed.reason);
  expect(stagedFiles).toEqual(["bun.lock", "package.json"]);
  expect(observedArgs.slice(-4)).toEqual([
    "bun",
    "install",
    "--ignore-scripts",
    "--frozen-lockfile",
  ]);
  expect(
    await hasInstalledDependencies(
      approvals,
      source,
      depProposal.dependencies.digest,
    ),
  ).toBe(true);

  const checksProposal = await projectProposal();
  await saveProjectChecks(
    approvals,
    source,
    checksProposal,
    new Set(["project-test"]),
    {
      dependencies: { digest: installed.digest, mountDir: installed.mountDir },
    },
  );
  const path = await projectChecksFile(approvals, source);
  if (!path) throw new Error("Missing saved checks");
  const loaded = await loadHostChecks(path, source);
  expect(loaded[0]?.protected_files.map((file) => file.path)).toEqual([
    ".mars-check.sh",
  ]);
  expect(loaded[0]?.readonly_mounts).toHaveLength(1);
  expect(loaded[0]?.readonly_mounts[0]?.path).toBe("node_modules");
  expect(loaded[0]?.readonly_mounts[0]?.sha256).toBe(installed.digest);
  const resolved = await resolveHostCheck(loaded[0]!);
  expect(resolved.readonlyMounts).toHaveLength(1);
  expect(resolved.readonlyMounts[0]?.target).toBe("node_modules");
  expect(
    await readFile(
      join(resolved.readonlyMounts[0]!.source, "zod", "index.js"),
      "utf8",
    ),
  ).toBe("export const ok = true;\n");

  const reinstalled = await installProjectDependencies(
    approvals,
    source,
    depProposal,
    async (args) => {
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg.slice(
        "type=bind,src=".length,
        mountArg.indexOf(",dst="),
      );
      await mkdir(join(stagingDir, "node_modules", "zod"), { recursive: true });
      await writeFile(
        join(stagingDir, "node_modules", "zod", "index.js"),
        "export const ok = 'v2';\n",
      );
      return { ok: true, output: "reinstalled" };
    },
  );
  expect(reinstalled.ok).toBe(true);
  if (!reinstalled.ok) throw new Error(reinstalled.reason);
  expect(reinstalled.mountDir).not.toBe(installed.mountDir);
  expect(reinstalled.digest).not.toBe(installed.digest);
  expect(
    await readFile(
      join(resolved.readonlyMounts[0]!.source, "zod", "index.js"),
      "utf8",
    ),
  ).toBe("export const ok = true;\n");

  await attachProjectDependencies(approvals, source, {
    digest: reinstalled.digest,
    mountDir: reinstalled.mountDir,
  });
  const attached = await loadHostChecks(path, source);
  expect(attached[0]?.readonly_mounts[0]?.sha256).toBe(reinstalled.digest);
  expect(attached[0]?.protected_files.map((file) => file.path)).toEqual([
    ".mars-check.sh",
  ]);
  const approvalEntries = await readdir(dirname(path));
  expect(approvalEntries).not.toContain(installed.mountDir);
  expect(approvalEntries).toContain(reinstalled.mountDir);

  await removeProjectChecks(approvals, source);
  expect(await readdir(dirname(path))).toEqual([]);
});

test("skips symlinked lockfiles and falls back to non-frozen lockfile detection", async () => {
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      name: "lock-test",
      dependencies: { ms: "^2.1.3" },
    }),
  );
  await writeFile(join(root, "outside.lock"), "{}\n");
  await symlink(join(root, "outside.lock"), join(source, "bun.lock"));
  await writeFile(join(source, "package-lock.json"), "{}\n");
  const depProposal = await detectProjectDependencies(source);
  expect(depProposal?.dependencies.lockfile?.name).toBe("package-lock.json");
  expect(depProposal?.dependencies.lockfile?.frozenLockfile).toBe(false);
});

test("detects and stages workspace member manifests for monorepos including recursive ** globs", async () => {
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      name: "mono-root",
      workspaces: ["packages/**"],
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
  const depProposal = await detectProjectDependencies(source);
  if (!depProposal) throw new Error("Missing monorepo dependency proposal");
  expect(depProposal.dependencies.declared).toBe(true);
  expect(depProposal.dependencies.count).toBe(2);
  expect(
    depProposal.dependencies.workspaceManifests.map((m) => m.path),
  ).toEqual([
    "packages/core/package.json",
    "packages/nested/util/package.json",
  ]);

  let stagedMember = "";
  const installed = await installProjectDependencies(
    approvals,
    source,
    depProposal,
    async (args) => {
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg.slice(
        "type=bind,src=".length,
        mountArg.indexOf(",dst="),
      );
      stagedMember = await readFile(
        join(stagingDir, "packages", "core", "package.json"),
        "utf8",
      );
      await mkdir(join(stagingDir, "node_modules"), { recursive: true });
      return { ok: true, output: "installed" };
    },
  );
  expect(installed.ok).toBe(true);
  expect(JSON.parse(stagedMember).name).toBe("@mono/core");
});

test("skips attaching node_modules mount when a check already protects a path under node_modules", async () => {
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({
      name: "overlap-test",
      dependencies: { ms: "^2.1.3" },
    }),
  );
  const depProposal = await detectProjectDependencies(source);
  if (!depProposal) throw new Error("Missing dep proposal");
  const installed = await installProjectDependencies(
    approvals,
    source,
    depProposal,
    async (args) => {
      const mountArg = args[args.indexOf("--mount") + 1] ?? "";
      const stagingDir = mountArg.slice(
        "type=bind,src=".length,
        mountArg.indexOf(",dst="),
      );
      await mkdir(join(stagingDir, "node_modules"), { recursive: true });
      return { ok: true, output: "installed" };
    },
  );
  if (!installed.ok) throw new Error(installed.reason);

  await writeFile(join(root, "check.sh"), protectedScript);
  await writeFile(join(root, "fixture.txt"), "pinned");
  const checksFile = join(root, "overlap-checks.json");
  await writeFile(
    checksFile,
    JSON.stringify({
      schema_version: 1,
      checks: [
        {
          id: "protects-nm",
          label: "Protects under node_modules",
          argv: ["sh", ".mars-check.sh"],
          protected_files: [
            { path: ".mars-check.sh", source: "check.sh" },
            { path: "node_modules/pinned/fixture.txt", source: "fixture.txt" },
          ],
        },
        {
          id: "normal-check",
          label: "Normal check",
          argv: ["sh", ".mars-check.sh"],
          protected_files: [{ path: ".mars-check.sh", source: "check.sh" }],
        },
      ],
    }),
  );
  const proposal = await readProjectChecks(source, checksFile);
  await saveProjectChecks(
    approvals,
    source,
    proposal,
    new Set(["protects-nm", "normal-check"]),
    {
      dependencies: { digest: installed.digest, mountDir: installed.mountDir },
    },
  );
  const savedPath = await projectChecksFile(approvals, source);
  const loaded = await loadHostChecks(savedPath!, source);
  const resolved = await Promise.all(loaded.map(resolveHostCheck));
  expect(resolved[0]?.readonlyMounts).toEqual([]);
  expect(resolved[1]?.readonlyMounts.map((m) => m.target)).toEqual([
    "node_modules",
  ]);
});
