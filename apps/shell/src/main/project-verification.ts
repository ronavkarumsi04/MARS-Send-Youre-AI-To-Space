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
import { isInsideOrEqual } from "@mars/contracts/path-containment";
import { isSafeDockerWorkspacePath } from "../../../../packages/workspaces/src/docker-host";
import { projectRootIdentity } from "../runtime/project-root";

const bunDigest =
  "sha256:5148f6742ac31fac28e6eab391ab1f11f6dfc0c8512c7a3679b374ec470f5982";
export const PROJECT_VERIFICATION_IMAGE = `oven/bun@${bunDigest}`;
export const PROJECT_VERIFICATION_IMAGES = [
  { reference: PROJECT_VERIFICATION_IMAGE },
  { reference: `mirror.gcr.io/oven/bun@${bunDigest}` },
] as const;

const scriptNames = ["test", "lint", "typecheck"] as const;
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
// Host checks allow at most 64 protected_files: root package.json + optional lockfile + up to 62 workspace manifests.
const maxWorkspaceManifests = 62;
const pinnedImagePattern = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const digest = (bytes: string | Buffer) =>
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

export type ProjectCheckProposal = NonNullable<
  Awaited<ReturnType<typeof suggestProjectChecks>>
>;

export type DependencyInstallRunner = (
  args: string[],
) => Promise<{ ok: boolean; output: string }>;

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
  if (isInsideOrEqual(source, root) || isInsideOrEqual(root, source))
    throw new Error("Project verification must be stored outside the project.");
  return join(root, digest(JSON.stringify([source, identity])));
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
      if (!bytesRead) return bytes.subarray(0, length);
      length += bytesRead;
    }
    throw new Error("File exceeds the size limit");
  } finally {
    await file.close();
  }
}

function collectDeclaredDependencies(
  parsed: Record<string, unknown>,
  names: Set<string>,
) {
  for (const field of dependencyFields) {
    const group = Object.getOwnPropertyDescriptor(parsed, field)?.value;
    if (!group || typeof group !== "object" || Array.isArray(group)) continue;
    for (const name of Object.keys(group as Record<string, unknown>)) {
      if (name) names.add(name);
    }
  }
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
    !segment.includes("\0") &&
    !segment.includes("\\")
  );
}

async function detectWorkspaceManifests(
  source: string,
  parsed: Record<string, unknown>,
): Promise<ProjectWorkspaceManifest[]> {
  const patterns = readWorkspacePatterns(parsed);
  if (!patterns.length) return [];
  const seen = new Map<string, Buffer>();
  const addMember = async (segments: string[]) => {
    if (seen.size >= maxWorkspaceManifests) return;
    if (!segments.length || !segments.every(isSafeWorkspaceSegment)) return;
    let cursor = source;
    for (const segment of segments) {
      cursor = join(cursor, segment);
      if (!(await isRealDirectory(cursor))) return;
    }
    const relPath = `${segments.join("/")}/package.json`;
    if (seen.has(relPath)) return;
    try {
      const bytes = await readRegularFile(
        join(cursor, "package.json"),
        manifestLimit,
      );
      seen.set(relPath, bytes);
    } catch {
      /* Missing, symlinked, or oversized workspace manifests are skipped. */
    }
  };
  for (const rawPattern of patterns) {
    if (seen.size >= maxWorkspaceManifests) break;
    const trimmed = rawPattern.trim().replace(/\/+$/, "");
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
      /* Missing, symlinked, or oversized lockfiles are skipped. */
    }
  }
  return undefined;
}

export async function suggestProjectChecks(source: string) {
  const identity = projectRootIdentity(source);
  if (!identity) return undefined;
  try {
    const manifest = await readRegularFile(
      join(source, "package.json"),
      manifestLimit,
    );
    const parsed: unknown = JSON.parse(manifest.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    const scripts: unknown = Object.getOwnPropertyDescriptor(
      parsed,
      "scripts",
    )?.value;
    if (!scripts || typeof scripts !== "object" || Array.isArray(scripts))
      return undefined;
    const getScript = (name: string): unknown =>
      Object.getOwnPropertyDescriptor(scripts, name)?.value;
    const checks = scriptNames.flatMap((name) => {
      const command = getScript(name);
      if (typeof command !== "string" || !command.trim()) return [];
      const steps = [`pre${name}`, name, `post${name}`].flatMap((step) => {
        const value = getScript(step);
        return typeof value === "string" && value
          ? [{ name: step, command: value }]
          : [];
      });
      return steps.every(
        ({ command }) => command.length <= 1000 && !command.includes("\0"),
      )
        ? [{ name, steps }]
        : [];
    });
    if (!checks.length) return undefined;
    const workspaceManifests = await detectWorkspaceManifests(
      source,
      parsed as Record<string, unknown>,
    );
    const depNames = new Set<string>();
    collectDeclaredDependencies(parsed as Record<string, unknown>, depNames);
    for (const member of workspaceManifests) {
      try {
        const memberParsed: unknown = JSON.parse(member.bytes.toString("utf8"));
        if (
          memberParsed &&
          typeof memberParsed === "object" &&
          !Array.isArray(memberParsed)
        ) {
          collectDeclaredDependencies(
            memberParsed as Record<string, unknown>,
            depNames,
          );
        }
      } catch {
        /* Invalid member manifest JSON does not abort root script discovery. */
      }
    }
    const count = depNames.size;
    const lockfile =
      count > 0 || workspaceManifests.length > 0
        ? await detectLockfile(source)
        : undefined;
    const dependencies: ProjectDependenciesInfo = {
      declared: count > 0 || workspaceManifests.length > 0,
      count,
      ...(lockfile ? { lockfile } : {}),
      workspaceManifests,
      digest: digest(
        JSON.stringify({
          manifest: digest(manifest),
          ...(lockfile
            ? {
                lockfile: lockfile.name,
                lockfileSha256: digest(lockfile.bytes),
              }
            : {}),
          ...(workspaceManifests.length > 0
            ? {
                workspaceManifests: workspaceManifests.map((member) => ({
                  path: member.path,
                  sha256: digest(member.bytes),
                })),
              }
            : {}),
        }),
      ),
    };
    if (projectRootIdentity(source) === identity)
      return { identity, manifest, checks, dependencies };
  } catch {
    return undefined;
  }
}

export async function projectChecksFile(root: string, source: string) {
  const identity = projectRootIdentity(source);
  if (!identity) return undefined;
  try {
    const path = join(approvalDirectory(root, source, identity), "checks.json");
    if ((await stat(path)).isFile()) return path;
  } catch {
    return undefined;
  }
}

export async function readSavedProjectCheckNames(
  root: string,
  source: string,
): Promise<string[] | undefined> {
  const path = await projectChecksFile(root, source);
  if (!path) return undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    const checks = (parsed as { checks?: unknown })?.checks;
    if (!Array.isArray(checks)) return undefined;
    const names = checks
      .map((entry) =>
        typeof (entry as { id?: unknown })?.id === "string"
          ? ((entry as { id: string }).id.match(
              /^project-(test|lint|typecheck)$/,
            )?.[1] ?? "")
          : "",
      )
      .filter(Boolean);
    return names.length ? names : undefined;
  } catch {
    return undefined;
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

export interface InstalledProjectDependencies {
  digest: string;
  mountDir: string;
}

const depsDirPattern = /^deps-[a-f0-9]{64}-[a-f0-9]{16}$/;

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
  return Boolean(await findInstalledDependencies(root, source, depDigest));
}

export function buildDependencyInstallDockerArgs(
  options: DependencyInstallDockerOptions,
): string[] {
  const image = options.image ?? PROJECT_VERIFICATION_IMAGE;
  if (!pinnedImagePattern.test(image)) {
    throw new TypeError("Docker image must be pinned to a sha256 digest");
  }
  if (!isSafeDockerWorkspacePath(options.stagingDir)) {
    throw new TypeError("Unsafe Docker dependency staging path");
  }
  const uid = options.uid ?? process.getuid?.() ?? 1000;
  const gid = options.gid ?? process.getgid?.() ?? 1000;
  if (
    !Number.isSafeInteger(uid) ||
    uid <= 0 ||
    !Number.isSafeInteger(gid) ||
    gid <= 0
  ) {
    throw new TypeError(
      "Docker uid and gid must be positive non-root integers",
    );
  }
  const memoryBytes = options.memoryBytes ?? 1024 * 1024 * 1024;
  const pids = options.pids ?? 256;
  const cpus = options.cpus ?? 2;
  const tmpfsBytes = options.tmpfsBytes ?? 256 * 1024 * 1024;
  return [
    "run",
    "--rm",
    "--pull=never",
    "--read-only",
    "--user",
    `${uid}:${gid}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(pids),
    "--memory",
    String(memoryBytes),
    "--memory-swap",
    String(memoryBytes),
    "--cpus",
    String(cpus),
    "--ipc",
    "none",
    "--init",
    "--tmpfs",
    `/tmp:rw,noexec,nosuid,nodev,size=${tmpfsBytes}`,
    "--mount",
    `type=bind,src=${options.stagingDir},dst=/workspace`,
    "--workdir",
    "/workspace",
    "--env",
    "HOME=/tmp",
    "--env",
    "BUN_INSTALL_CACHE_DIR=/tmp/bun-cache",
    image,
    "bun",
    "install",
    ...(options.frozenLockfile ? ["--frozen-lockfile"] : []),
    "--ignore-scripts",
    "--no-progress",
  ];
}

export async function installProjectDependencies(
  root: string,
  source: string,
  proposal: ProjectCheckProposal,
  run: DependencyInstallRunner,
  options: { image?: string } = {},
): Promise<
  ({ ok: true } & InstalledProjectDependencies) | { ok: false; reason: string }
> {
  if (projectRootIdentity(source) !== proposal.identity) {
    return {
      ok: false,
      reason: "Project folder changed before dependency installation started.",
    };
  }
  const directory = approvalDirectory(root, source, proposal.identity);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonicalDir = await realpath(directory);
  if (!isSafeDockerWorkspacePath(canonicalDir)) {
    return {
      ok: false,
      reason:
        "The verification storage path contains characters that Docker mounts do not support.",
    };
  }
  const staging = join(canonicalDir, `deps-staging-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(join(staging, "package.json"), proposal.manifest, {
      flag: "wx",
      mode: 0o600,
    });
    const lockfile = proposal.dependencies.lockfile;
    if (lockfile) {
      await writeFile(join(staging, lockfile.name), lockfile.bytes, {
        flag: "wx",
        mode: 0o600,
      });
    }
    for (const member of proposal.dependencies.workspaceManifests) {
      const dest = join(staging, member.path);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, member.bytes, { flag: "wx", mode: 0o600 });
    }
    const dockerOptions: DependencyInstallDockerOptions = {
      stagingDir: staging,
      ...(options.image ? { image: options.image } : {}),
      ...(lockfile?.frozenLockfile ? { frozenLockfile: true } : {}),
    };
    const args = buildDependencyInstallDockerArgs(dockerOptions);
    const result = await run(args);
    if (!result.ok) {
      const detail = result.output.trim().slice(-600);
      return {
        ok: false,
        reason: detail || "bun install failed inside the verification sandbox.",
      };
    }
    if (!(await isRealDirectory(join(staging, "node_modules")))) {
      return {
        ok: false,
        reason:
          "Dependency installation did not produce a node_modules directory.",
      };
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
    await rename(join(staging, "node_modules"), join(target, "node_modules"));
    return { ok: true, digest: installDigest, mountDir };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function pruneSnapshots(
  directory: string,
  keepFiles: ReadonlySet<string> = new Set(),
  keepDepsDir?: string,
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
            (/^package-[a-f0-9]{64}\.json$/.test(name) ||
              /^lockfile-[a-f0-9]{64}\.snapshot$/.test(name))) ||
          (name !== keepDepsDir &&
            (depsDirPattern.test(name) ||
              /^deps-[a-f0-9]{64}$/.test(name) ||
              name.startsWith("deps-staging-"))),
      )
      .map((name) =>
        rm(join(directory, name), { recursive: true, force: true }),
      ),
  );
}

export async function saveProjectChecks(
  root: string,
  source: string,
  proposal: ProjectCheckProposal,
  selected: ReadonlySet<string>,
  options: { dependencies?: InstalledProjectDependencies } = {},
) {
  const checks = proposal.checks.filter(({ name }) => selected.has(name));
  if (!checks.length || projectRootIdentity(source) !== proposal.identity)
    throw new Error(
      "Project verification requires approved checks in the same folder.",
    );
  const directory = approvalDirectory(root, source, proposal.identity);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const installedDeps = options.dependencies;
  const keepDepsDir = installedDeps?.mountDir;
  if (installedDeps) {
    if (
      !digestPattern.test(installedDeps.digest) ||
      !depsDirPattern.test(installedDeps.mountDir)
    )
      throw new Error("Invalid dependency snapshot.");
    if (
      !(await isRealDirectory(
        join(directory, installedDeps.mountDir, "node_modules"),
      ))
    )
      throw new Error("Installed dependencies are missing for this project.");
  }
  const snapshot = `package-${digest(proposal.manifest)}.json`;
  const keepFiles = new Set<string>([snapshot]);
  const writePrivate = async (name: string, bytes: string | Buffer) => {
    const temp = join(directory, randomUUID());
    try {
      await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
      await rename(temp, join(directory, name));
    } finally {
      await rm(temp, { force: true });
    }
  };
  await writePrivate(snapshot, proposal.manifest);
  const protectedFiles: Array<{ path: string; source: string }> = [
    { path: "package.json", source: snapshot },
  ];
  const lockfile = installedDeps ? proposal.dependencies.lockfile : undefined;
  if (lockfile) {
    const lockfileSnapshot = `lockfile-${digest(lockfile.bytes)}.snapshot`;
    keepFiles.add(lockfileSnapshot);
    await writePrivate(lockfileSnapshot, lockfile.bytes);
    protectedFiles.push({ path: lockfile.name, source: lockfileSnapshot });
  }
  if (installedDeps) {
    for (const member of proposal.dependencies.workspaceManifests) {
      const memberSnapshot = `package-${digest(member.bytes)}.json`;
      if (!keepFiles.has(memberSnapshot)) {
        keepFiles.add(memberSnapshot);
        await writePrivate(memberSnapshot, member.bytes);
      }
      protectedFiles.push({ path: member.path, source: memberSnapshot });
    }
  }
  await writePrivate(
    "checks.json",
    JSON.stringify({
      schema_version: 1,
      checks: checks.map(({ name }) => ({
        id: `project-${name}`,
        label: `Project script: ${name}`,
        description: installedDeps
          ? "Uses the approved package.json and installed dependencies; project test code can change with the candidate."
          : "Uses the approved package.json; project test code can change with the candidate.",
        argv: ["bun", "run", "--no-env-file", "--no-install", name],
        protected_files: protectedFiles,
        ...(installedDeps
          ? {
              readonly_mounts: [
                {
                  path: "node_modules",
                  source: `${installedDeps.mountDir}/node_modules`,
                  sha256: installedDeps.digest,
                },
              ],
            }
          : {}),
      })),
    }),
  );
  await pruneSnapshots(directory, keepFiles, keepDepsDir);
}

export async function removeProjectChecks(root: string, source: string) {
  const identity = projectRootIdentity(source);
  if (!identity) return;
  const directory = approvalDirectory(root, source, identity);
  await rm(join(directory, "checks.json"), { force: true });
  await pruneSnapshots(directory);
}
