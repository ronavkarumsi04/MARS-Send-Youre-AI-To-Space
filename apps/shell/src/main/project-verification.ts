import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  isInsideOrEqual,
  resolveForSafety,
} from "@mars/contracts/path-containment";
import {
  HostCheckDefinitionSchema,
  hostCheckDigest,
  loadHostChecks,
  type ResolvedHostCheck,
  resolveHostCheck,
} from "../../../../packages/workbench/src/host-checks";
import { projectRootIdentity } from "../runtime/project-root";

const bunDigest =
  "sha256:5148f6742ac31fac28e6eab391ab1f11f6dfc0c8512c7a3679b374ec470f5982";
export const PROJECT_VERIFICATION_IMAGE = `oven/bun@${bunDigest}`;
export const PROJECT_VERIFICATION_IMAGES = [
  { reference: PROJECT_VERIFICATION_IMAGE },
  { reference: `mirror.gcr.io/oven/bun@${bunDigest}` },
] as const;

const checksName = "host-checks.json";
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;
const lockfileCandidates = [
  { name: "bun.lock", frozenLockfile: true },
  { name: "bun.lockb", frozenLockfile: true },
  { name: "package-lock.json", frozenLockfile: false },
  { name: "yarn.lock", frozenLockfile: false },
  { name: "pnpm-lock.yaml", frozenLockfile: false },
] as const;
const manifestLimit = 64 * 1024;
const lockfileLimit = 16 * 1024 * 1024;
const maxWorkspaceManifests = 62;
const pinnedImagePattern = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const depsDirPattern = /^deps-[a-f0-9]{64}(?:-[a-f0-9]{16})?$/;
const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export interface ProjectDependencyLockfile {
  name: (typeof lockfileCandidates)[number]["name"];
  bytes: Buffer;
  frozenLockfile: boolean;
}

export interface ProjectWorkspaceManifest {
  path: string;
  bytes: Buffer;
}

export interface ProjectDependenciesInfo {
  declared: boolean;
  count: number;
  lockfile?: ProjectDependencyLockfile;
  workspaceManifests: ProjectWorkspaceManifest[];
  digest: string;
}

export interface ProjectDependenciesProposal {
  identity: string;
  packageJson: Buffer;
  dependencies: ProjectDependenciesInfo;
}

interface DetectedCommand {
  id: string;
  category: "test" | "lint" | "build";
  label: string;
  argv: string[];
  sourceScript?: string;
}

export interface ProjectVerificationProposal {
  identity: string;
  environment: {
    runtime: "bun" | "node" | "pnpm" | "yarn" | "python" | "rust" | "go";
    label: string;
    sandboxSupported: boolean;
  };
  checks: ResolvedHostCheck[];
  commands: DetectedCommand[];
}

export interface InstalledProjectDependencies {
  digest: string;
  mountDir: string;
}

export interface DependencyInstallDockerOptions {
  stagingDir: string;
  image?: string;
  frozenLockfile?: boolean;
  uid?: number;
  gid?: number;
  memoryBytes?: number;
  pids?: number;
  cpus?: number;
  tmpfsBytes?: number;
}

function approvalDirectory(root: string, source: string, identity: string) {
  const canonicalRoot = resolveForSafety(root);
  const directory = join(
    canonicalRoot,
    digest(JSON.stringify([source, identity])),
  );
  if (
    resolveForSafety(directory) !== directory ||
    isInsideOrEqual(source, canonicalRoot) ||
    isInsideOrEqual(canonicalRoot, source)
  )
    throw new Error("Project verification must be stored outside the project.");
  return directory;
}

async function readRegularFile(path: string, limit: number): Promise<Buffer> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await file.stat()).isFile()) throw new Error("Not a regular file");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        length,
        bytes.length - length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error("File is too large");
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

async function readPackage(source: string): Promise<Buffer> {
  return readRegularFile(join(source, "package.json"), manifestLimit);
}

export async function detectProjectVerification(
  source: string,
): Promise<ProjectVerificationProposal | null> {
  const identity = projectRootIdentity(source);
  if (!identity) return null;
  const read = (name: string, limit = manifestLimit) =>
    readRegularFile(join(source, name), limit).catch(() => undefined);
  const commands: DetectedCommand[] = [];
  const add = (
    category: DetectedCommand["category"],
    argv: string[],
    sourceScript?: string,
  ) => {
    const action = { test: "tests", lint: "lint", build: "build" }[category];
    commands.push({
      id: `detected-${category}`,
      category,
      label: `Run ${action} (${argv.join(" ")})`,
      argv,
      ...(sourceScript ? { sourceScript } : {}),
    });
  };
  const proposal = (
    environment: ProjectVerificationProposal["environment"],
    manifest?: { path: string; bytes: Buffer },
  ): ProjectVerificationProposal | null => {
    if (projectRootIdentity(source) !== identity) return null;
    const checks = commands.map(({ id, label, argv }) => {
      const path = manifest?.path;
      const overlay = manifest
        ? [{ path: manifest.path, data: new Uint8Array(manifest.bytes) }]
        : [];
      const definition = HostCheckDefinitionSchema.parse({
        id,
        label,
        argv,
        protected_files: path ? [{ path, source: path }] : [],
      });
      return {
        definition,
        overlay,
        readonlyMounts: [],
        sha256: hostCheckDigest(definition, overlay),
      };
    });
    return { identity, environment, checks, commands };
  };

  const packageJson = await read("package.json");
  if (packageJson) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(packageJson.toString("utf8"));
    } catch {
      manifest = null;
    }
    if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
      const scripts = Object.getOwnPropertyDescriptor(
        manifest,
        "scripts",
      )?.value;
      if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
        const script = (...names: string[]) =>
          names.find((name) => {
            const value = Object.getOwnPropertyDescriptor(scripts, name)?.value;
            return typeof value === "string" && value.trim().length > 0;
          });
        const test = script("test", "test:unit");
        const lint = script("lint", "typecheck", "check");
        const build = script("build");
        if (test) add("test", ["bun", "run", test], test);
        if (lint) add("lint", ["bun", "run", lint], lint);
        if (build) add("build", ["bun", "run", build], build);
      }
      const lockfiles = [
        ["bun.lock", "bun", "Bun"],
        ["bun.lockb", "bun", "Bun"],
        ["pnpm-lock.yaml", "pnpm", "pnpm"],
        ["yarn.lock", "yarn", "Yarn"],
      ] as const;
      for (const [name, runtime, label] of lockfiles) {
        if (await read(name, lockfileLimit))
          return proposal(
            { runtime, label, sandboxSupported: true },
            { path: "package.json", bytes: packageJson },
          );
      }
      return proposal(
        { runtime: "node", label: "Node.js", sandboxSupported: true },
        { path: "package.json", bytes: packageJson },
      );
    }
  }

  const pyproject = await read("pyproject.toml");
  if (
    pyproject ||
    (await read("pytest.ini")) ||
    (await read("setup.py")) ||
    (await read("requirements.txt"))
  ) {
    add("test", ["pytest"]);
    if (pyproject) {
      const config = pyproject.toString("utf8").replace(/#[^\r\n]*/g, "");
      if (/(?:^|[^-\w])ruff(?:$|[^-\w])/m.test(config))
        add("lint", ["ruff", "check", "."]);
      if (/^[ \t]*\[build-system\][ \t]*\r?$/m.test(config))
        add("build", ["python3", "-m", "build"]);
    }
    return proposal(
      { runtime: "python", label: "Python", sandboxSupported: false },
      pyproject ? { path: "pyproject.toml", bytes: pyproject } : undefined,
    );
  }

  const cargo = await read("Cargo.toml");
  if (cargo) {
    add("test", ["cargo", "test"]);
    add("lint", ["cargo", "clippy", "--all-targets"]);
    add("build", ["cargo", "build"]);
    return proposal(
      { runtime: "rust", label: "Rust", sandboxSupported: false },
      { path: "Cargo.toml", bytes: cargo },
    );
  }
  const go = await read("go.mod");
  if (go) {
    add("test", ["go", "test", "./..."]);
    add("lint", ["go", "vet", "./..."]);
    add("build", ["go", "build", "./..."]);
    return proposal(
      { runtime: "go", label: "Go", sandboxSupported: false },
      { path: "go.mod", bytes: go },
    );
  }
  return null;
}

async function detectLockfile(
  source: string,
): Promise<ProjectDependencyLockfile | undefined> {
  for (const candidate of lockfileCandidates) {
    try {
      const bytes = await readRegularFile(
        join(source, candidate.name),
        lockfileLimit,
      );
      return {
        name: candidate.name,
        bytes,
        frozenLockfile: candidate.frozenLockfile,
      };
    } catch {
      // Missing, symlinked, or oversized lockfiles are skipped.
    }
  }
  return undefined;
}

function readWorkspacePatterns(parsed: Record<string, unknown>): string[] {
  const raw = Object.getOwnPropertyDescriptor(parsed, "workspaces")?.value;
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (raw && typeof raw === "object") {
    const packages = Object.getOwnPropertyDescriptor(raw, "packages")?.value;
    if (Array.isArray(packages)) {
      return packages.filter(
        (item): item is string => typeof item === "string",
      );
    }
  }
  return [];
}

function isSafeWorkspaceSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    segment !== "node_modules" &&
    !segment.includes("*") &&
    !segment.includes("?") &&
    !segment.includes("\0") &&
    !segment.includes("\\")
  );
}

async function detectWorkspaceManifests(
  source: string,
  parsed: Record<string, unknown>,
): Promise<ProjectWorkspaceManifest[]> {
  const patterns = readWorkspacePatterns(parsed);
  if (patterns.length === 0) return [];
  const seen = new Map<string, Buffer>();
  const addMember = async (segments: string[]) => {
    if (seen.size >= maxWorkspaceManifests) return;
    if (!segments.length || !segments.every(isSafeWorkspaceSegment)) return;
    let current = source;
    for (const segment of segments) {
      current = join(current, segment);
      if (!(await isRealDirectory(current))) return;
    }
    const relPath = `${segments.join("/")}/package.json`;
    if (seen.has(relPath)) return;
    try {
      const bytes = await readRegularFile(
        join(current, "package.json"),
        manifestLimit,
      );
      const memberParsed: unknown = JSON.parse(bytes.toString("utf8"));
      if (
        !memberParsed ||
        typeof memberParsed !== "object" ||
        Array.isArray(memberParsed)
      )
        return;
      seen.set(relPath, bytes);
    } catch {
      // Skip missing, symlinked, oversized, or invalid workspace manifests.
    }
  };

  for (const pattern of patterns) {
    if (seen.size >= maxWorkspaceManifests) break;
    const trimmed = pattern.trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (!trimmed || trimmed.startsWith("!") || trimmed.startsWith("/"))
      continue;
    if (trimmed.includes("\\") || trimmed.includes("\0")) continue;
    const parts = trimmed.split("/");
    const lastPart = parts[parts.length - 1];
    if (lastPart === "*" || lastPart === "**") {
      const parentSegments = parts.slice(0, -1);
      if (!parentSegments.every(isSafeWorkspaceSegment)) continue;
      let parentDir = source;
      let validParent = true;
      for (const segment of parentSegments) {
        parentDir = join(parentDir, segment);
        if (!(await isRealDirectory(parentDir))) {
          validParent = false;
          break;
        }
      }
      if (!validParent) continue;
      const walk = async (
        dir: string,
        segments: string[],
        depth: number,
      ): Promise<void> => {
        if (seen.size >= maxWorkspaceManifests) return;
        const entries = await readdir(dir, { withFileTypes: true }).catch(
          () => [],
        );
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (seen.size >= maxWorkspaceManifests) break;
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          if (entry.name === ".git" || !isSafeWorkspaceSegment(entry.name))
            continue;
          const nextSegments = [...segments, entry.name];
          await addMember(nextSegments);
          if (lastPart === "**" && depth < 4) {
            await walk(join(dir, entry.name), nextSegments, depth + 1);
          }
        }
      };
      await walk(parentDir, parentSegments, 1);
    } else {
      await addMember(parts);
    }
  }
  return Array.from(seen.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, bytes]) => ({ path, bytes }));
}

function countDeclaredDependencies(parsed: Record<string, unknown>): number {
  const names = new Set<string>();
  for (const field of dependencyFields) {
    const value = Object.getOwnPropertyDescriptor(parsed, field)?.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const [name, spec] of Object.entries(value)) {
      if (typeof spec === "string" && spec.trim()) names.add(name);
    }
  }
  return names.size;
}

function dependencyDigest(
  packageJson: Buffer,
  lockfile?: ProjectDependencyLockfile,
  workspaceManifests: readonly ProjectWorkspaceManifest[] = [],
): string {
  return digest(
    JSON.stringify({
      package_json: digest(packageJson),
      lockfile: lockfile
        ? { name: lockfile.name, sha256: digest(lockfile.bytes) }
        : null,
      workspaces: workspaceManifests.map((member) => ({
        path: member.path,
        sha256: digest(member.bytes),
      })),
    }),
  );
}

function isSafeDockerMountPath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.includes(",") &&
    !path.includes("\0") &&
    !path.includes("\n") &&
    !path.includes("\r")
  );
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

export async function detectProjectDependencies(
  source: string,
): Promise<ProjectDependenciesProposal | undefined> {
  const identity = projectRootIdentity(source);
  if (!identity) return undefined;
  let packageJson: Buffer;
  try {
    packageJson = await readPackage(source);
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return undefined;
  const manifest = parsed as Record<string, unknown>;
  const workspaceManifests = await detectWorkspaceManifests(source, manifest);
  let depCount = countDeclaredDependencies(manifest);
  for (const member of workspaceManifests) {
    try {
      const memberParsed = JSON.parse(member.bytes.toString("utf8")) as Record<
        string,
        unknown
      >;
      depCount += countDeclaredDependencies(memberParsed);
    } catch {
      // Already validated above.
    }
  }
  const lockfile = await detectLockfile(source);
  const dependencies: ProjectDependenciesInfo = {
    declared: depCount > 0 || workspaceManifests.length > 0,
    count: depCount,
    ...(lockfile ? { lockfile } : {}),
    workspaceManifests,
    digest: dependencyDigest(packageJson, lockfile, workspaceManifests),
  };
  return { identity, packageJson, dependencies };
}

export async function readProjectChecks(source: string, file: string) {
  const identity = projectRootIdentity(source);
  if (!identity)
    throw new Error("The selected project is no longer available.");
  const definitions = await loadHostChecks(file, source);
  const checks = await Promise.all(definitions.map(resolveHostCheck));
  if (!checks.length || projectRootIdentity(source) !== identity)
    throw new Error("Project verification requires checks in the same folder.");
  return { identity, checks };
}

export async function projectChecksFile(root: string, source: string) {
  const identity = projectRootIdentity(source);
  if (!identity) return undefined;
  try {
    const path = join(approvalDirectory(root, source, identity), checksName);
    if (resolveForSafety(path) === path && (await stat(path)).isFile())
      return path;
  } catch {
    return undefined;
  }
}

export async function findInstalledDependencies(
  root: string,
  source: string,
  depDigest: string,
): Promise<InstalledProjectDependencies | undefined> {
  if (!digestPattern.test(depDigest)) return undefined;
  const identity = projectRootIdentity(source);
  if (!identity) return undefined;
  try {
    const directory = approvalDirectory(root, source, identity);
    const prefix = `deps-${depDigest}-`;
    const entries = await readdir(directory);
    entries.sort().reverse();
    for (const name of entries) {
      if (
        name.startsWith(prefix) &&
        depsDirPattern.test(name) &&
        (await isRealDirectory(join(directory, name, "node_modules")))
      ) {
        const stored = (
          await readFile(join(directory, name, "install.sha256"), "utf8").catch(
            () => "",
          )
        ).trim();
        if (digestPattern.test(stored)) {
          return { digest: stored, mountDir: name };
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function hasInstalledDependencies(
  root: string,
  source: string,
  depDigest: string,
): Promise<boolean> {
  return (
    (await findInstalledDependencies(root, source, depDigest)) !== undefined
  );
}

export function buildDependencyInstallDockerArgs(
  options: DependencyInstallDockerOptions,
): string[] {
  const image = options.image ?? PROJECT_VERIFICATION_IMAGE;
  if (!pinnedImagePattern.test(image))
    throw new Error("Dependency install image must be pinned by sha256 digest");
  if (!isSafeDockerMountPath(options.stagingDir))
    throw new Error(
      "Dependency staging directory contains characters Docker mounts do not support",
    );
  const uid =
    options.uid ??
    (typeof process.getuid === "function" ? process.getuid() : 1000);
  const gid =
    options.gid ??
    (typeof process.getgid === "function" ? process.getgid() : 1000);
  const memoryBytes = options.memoryBytes ?? 1024 * 1024 * 1024;
  const pids = options.pids ?? 128;
  const cpus = options.cpus ?? 2;
  const tmpfsBytes = options.tmpfsBytes ?? 512 * 1024 * 1024;
  const bunArgs = ["bun", "install", "--ignore-scripts"];
  if (options.frozenLockfile) bunArgs.push("--frozen-lockfile");
  return [
    "run",
    "--rm",
    "--init",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    `${uid}:${gid}`,
    "--memory",
    String(memoryBytes),
    "--memory-swap",
    String(memoryBytes),
    "--pids-limit",
    String(pids),
    "--cpus",
    String(cpus),
    "--tmpfs",
    `/tmp:rw,noexec,nosuid,size=${tmpfsBytes}`,
    "--mount",
    `type=bind,src=${options.stagingDir},dst=/workspace`,
    "--workdir",
    "/workspace",
    "--env",
    "HOME=/tmp",
    "--env",
    "TMPDIR=/tmp",
    "--env",
    "BUN_INSTALL_CACHE_DIR=/tmp/bun-cache",
    image,
    ...bunArgs,
  ];
}

export type DependencyInstallRunner = (
  args: string[],
) => Promise<{ ok: boolean; output: string }>;

export type DependencyInstallResult =
  | { ok: true; digest: string; mountDir: string }
  | { ok: false; reason: string };

/**
 * Installs project dependencies inside the pinned Bun container with
 * `--ignore-scripts`, staging only the approved `package.json`, workspace
 * member manifests, and detected lockfile outside the project checkout. The
 * resulting `node_modules` directory is stored under the private approval root
 * and mounted read-only during offline verification runs.
 */
export async function installProjectDependencies(
  root: string,
  source: string,
  proposal: ProjectDependenciesProposal,
  runDocker: DependencyInstallRunner,
  options: { image?: string } = {},
): Promise<DependencyInstallResult> {
  if (projectRootIdentity(source) !== proposal.identity) {
    return {
      ok: false,
      reason: "The selected project changed before dependency setup completed.",
    };
  }
  const directory = approvalDirectory(root, source, proposal.identity);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonicalDir = await realpath(directory);
  if (!isSafeDockerMountPath(canonicalDir)) {
    return {
      ok: false,
      reason:
        "The private verification directory contains characters Docker mounts do not support.",
    };
  }
  const staging = join(canonicalDir, `deps-stage-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(join(staging, "package.json"), proposal.packageJson, {
      flag: "wx",
      mode: 0o600,
    });
    if (proposal.dependencies.lockfile) {
      await writeFile(
        join(staging, proposal.dependencies.lockfile.name),
        proposal.dependencies.lockfile.bytes,
        { flag: "wx", mode: 0o600 },
      );
    }
    for (const member of proposal.dependencies.workspaceManifests) {
      const dest = join(staging, member.path);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, member.bytes, { flag: "wx", mode: 0o600 });
    }
    const dockerArgs = buildDependencyInstallDockerArgs({
      stagingDir: staging,
      ...(options.image !== undefined ? { image: options.image } : {}),
      ...(proposal.dependencies.lockfile?.frozenLockfile !== undefined
        ? { frozenLockfile: proposal.dependencies.lockfile.frozenLockfile }
        : {}),
    });
    const outcome = await runDocker(dockerArgs);
    if (!outcome.ok) {
      const tail = outcome.output.trim().split("\n").slice(-6).join("\n");
      return {
        ok: false,
        reason: tail
          ? `bun install failed:\n${tail}`
          : "bun install failed inside the verification sandbox.",
      };
    }
    const stagedNodeModules = join(staging, "node_modules");
    if (!(await isRealDirectory(stagedNodeModules))) {
      await mkdir(stagedNodeModules, { mode: 0o700 });
    }
    const installDigest = digest(
      `${proposal.dependencies.digest}:${randomUUID()}`,
    );
    const mountDir = `deps-${proposal.dependencies.digest}-${installDigest.slice(0, 16)}`;
    const target = join(canonicalDir, mountDir);
    await mkdir(target, { mode: 0o700 });
    await writeFile(join(target, "install.sha256"), installDigest, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(stagedNodeModules, join(target, "node_modules"));
    return { ok: true, digest: installDigest, mountDir };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function pruneSnapshots(
  directory: string,
  keepFiles = new Set<string>(),
  keepDirs = new Set<string>(),
) {
  const entries = await readdir(directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  await Promise.all(
    entries
      .filter(
        (name) =>
          (!keepFiles.has(name) &&
            (name === "checks.json" ||
              /^(?:package-[a-f0-9]{64}\.json|lockfile-[a-f0-9]{64}\.snapshot|asset-[a-f0-9]{64})$/.test(
                name,
              ))) ||
          (!keepDirs.has(name) && depsDirPattern.test(name)),
      )
      .map((name) =>
        rm(join(directory, name), { recursive: true, force: true }),
      ),
  );
}

const maxReadonlyMounts = 16;

function overlapsNodeModules(path: string): boolean {
  return path === "node_modules" || path.startsWith("node_modules/");
}

function mergeReadonlyMounts(
  existing: ReadonlyArray<{
    path: string;
    source: string;
    sha256?: string | undefined;
  }>,
  protectedFiles: ReadonlyArray<{ path: string }>,
  dependencies?: InstalledProjectDependencies,
) {
  const preserved = existing.filter((entry) => entry.path !== "node_modules");
  if (!dependencies) return preserved;
  if (
    preserved.length >= maxReadonlyMounts ||
    preserved.some((entry) => overlapsNodeModules(entry.path)) ||
    protectedFiles.some((file) => overlapsNodeModules(file.path))
  ) {
    return existing;
  }
  return [
    ...preserved,
    {
      path: "node_modules",
      source: `${dependencies.mountDir}/node_modules`,
      sha256: dependencies.digest,
    },
  ];
}

export async function saveProjectChecks(
  root: string,
  source: string,
  proposal: Awaited<ReturnType<typeof readProjectChecks>>,
  selected: ReadonlySet<string>,
  options: { dependencies?: InstalledProjectDependencies } = {},
) {
  const checks = proposal.checks.filter(({ definition }) =>
    selected.has(definition.id),
  );
  if (!checks.length || projectRootIdentity(source) !== proposal.identity)
    throw new Error(
      "Project verification requires approved checks in the same folder.",
    );
  const directory = approvalDirectory(root, source, proposal.identity);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const writePrivate = async (name: string, bytes: string | Uint8Array) => {
    const temp = join(directory, randomUUID());
    try {
      await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
      await rename(temp, join(directory, name));
    } finally {
      await rm(temp, { force: true });
    }
  };
  const installedDeps = options.dependencies;
  if (
    installedDeps &&
    (!digestPattern.test(installedDeps.digest) ||
      !depsDirPattern.test(installedDeps.mountDir) ||
      !(await isRealDirectory(
        join(directory, installedDeps.mountDir, "node_modules"),
      )))
  ) {
    throw new Error("Installed project dependencies were not found.");
  }
  const snapshots = new Map<string, Uint8Array>();
  const definitions = checks.map(({ definition, overlay }) => {
    const readonlyMounts = mergeReadonlyMounts(
      definition.readonly_mounts,
      overlay,
      installedDeps,
    );
    return {
      ...definition,
      protected_files: overlay.map(({ path, data }) => {
        const name = `asset-${digest(data)}`;
        snapshots.set(name, data);
        return { path, source: name };
      }),
      ...(readonlyMounts.length > 0 ? { readonly_mounts: readonlyMounts } : {}),
    };
  });
  await Promise.all(
    Array.from(snapshots, ([name, data]) => writePrivate(name, data)),
  );
  await writePrivate(
    checksName,
    JSON.stringify({ schema_version: 1, checks: definitions }),
  );
  await pruneSnapshots(
    directory,
    new Set(snapshots.keys()),
    installedDeps ? new Set([installedDeps.mountDir]) : new Set(),
  );
}

/**
 * Attaches an installed dependency mount to the already-saved host checks for
 * `source`, preserving all approved check definitions and protected file
 * snapshots outside the checkout.
 */
export async function attachProjectDependencies(
  root: string,
  source: string,
  installedDeps: InstalledProjectDependencies,
) {
  const identity = projectRootIdentity(source);
  if (!identity)
    throw new Error("The selected project is no longer available.");
  const directory = approvalDirectory(root, source, identity);
  const checksPath = join(directory, checksName);
  if (
    !digestPattern.test(installedDeps.digest) ||
    !depsDirPattern.test(installedDeps.mountDir) ||
    !(await isRealDirectory(
      join(directory, installedDeps.mountDir, "node_modules"),
    ))
  ) {
    throw new Error("Installed project dependencies were not found.");
  }
  const existing = JSON.parse(await readFile(checksPath, "utf8")) as {
    schema_version: 1;
    checks: Array<{
      protected_files?: Array<{ path: string; source: string }>;
      readonly_mounts?: Array<{
        path: string;
        source: string;
        sha256?: string;
      }>;
      [key: string]: unknown;
    }>;
  };
  const keepFiles = new Set<string>();
  const updatedChecks = existing.checks.map((check) => {
    for (const file of check.protected_files ?? []) {
      keepFiles.add(file.source);
    }
    const readonlyMounts = mergeReadonlyMounts(
      check.readonly_mounts ?? [],
      check.protected_files ?? [],
      installedDeps,
    );
    return {
      ...check,
      readonly_mounts: readonlyMounts,
    };
  });
  const temp = join(directory, randomUUID());
  try {
    await writeFile(
      temp,
      JSON.stringify({ schema_version: 1, checks: updatedChecks }),
      { flag: "wx", mode: 0o600 },
    );
    await rename(temp, checksPath);
  } finally {
    await rm(temp, { force: true });
  }
  await pruneSnapshots(directory, keepFiles, new Set([installedDeps.mountDir]));
}

export async function removeProjectChecks(root: string, source: string) {
  const identity = projectRootIdentity(source);
  if (!identity) return;
  const directory = approvalDirectory(root, source, identity);
  await rm(join(directory, checksName), { force: true });
  await pruneSnapshots(directory);
}
