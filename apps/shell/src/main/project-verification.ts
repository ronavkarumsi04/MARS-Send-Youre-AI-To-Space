import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isInsideOrEqual,
  resolveForSafety,
} from "@mars/contracts/path-containment";
import {
  loadHostChecks,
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
const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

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

async function pruneSnapshots(directory: string, keep = new Set<string>()) {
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
          !keep.has(name) &&
          (name === "checks.json" ||
            /^(?:package-[a-f0-9]{64}\.json|asset-[a-f0-9]{64})$/.test(name)),
      )
      .map((name) => rm(join(directory, name), { force: true })),
  );
}

export async function saveProjectChecks(
  root: string,
  source: string,
  proposal: Awaited<ReturnType<typeof readProjectChecks>>,
  selected: ReadonlySet<string>,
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
  const snapshots = new Map<string, Uint8Array>();
  const definitions = checks.map(({ definition, overlay }) => ({
    ...definition,
    protected_files: overlay.map(({ path, data }) => {
      const name = `asset-${digest(data)}`;
      snapshots.set(name, data);
      return { path, source: name };
    }),
  }));
  await Promise.all(
    Array.from(snapshots, ([name, data]) => writePrivate(name, data)),
  );
  await writePrivate(
    checksName,
    JSON.stringify({ schema_version: 1, checks: definitions }),
  );
  await pruneSnapshots(directory, new Set(snapshots.keys()));
}

export async function removeProjectChecks(root: string, source: string) {
  const identity = projectRootIdentity(source);
  if (!identity) return;
  const directory = approvalDirectory(root, source, identity);
  await rm(join(directory, checksName), { force: true });
  await pruneSnapshots(directory);
}
