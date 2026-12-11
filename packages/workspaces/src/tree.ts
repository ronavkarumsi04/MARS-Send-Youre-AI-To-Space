import { createHash } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { sha256 } from "@mars/contracts/canonical";
import {
  IntegrityError,
  LimitExceededError,
  WorkspacePolicyError,
} from "./errors";
import { hasUnsupportedPathCharacters, isIgnored, isSecret } from "./paths";

export interface WorkspaceLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxPathBytes: number;
  maxDepth: number;
  maxManifestBytes: number;
  maxOutputBytes: number;
  maxExecutionMs: number;
}

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = {
  maxFiles: 20_000,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxPathBytes: 1024,
  maxDepth: 64,
  maxManifestBytes: 16 * 1024 * 1024,
  maxOutputBytes: 1024 * 1024,
  maxExecutionMs: 120_000,
};

export interface TreeFile {
  path: string;
  mode: 420 | 493;
  size: number;
  sha256: string;
  data: Uint8Array;
}

export interface TreeSnapshot {
  files: TreeFile[];
  directories: string[];
  digest: string;
  totalBytes: number;
  skipped?: Array<{
    path: string;
    reason: "symlink" | "special" | "ignored-secret" | "unsupported-name";
  }>;
}

export interface TreeOptions {
  limits: WorkspaceLimits;
  extraIgnores?: readonly string[];
  enforceLimits?: boolean;
  includeData?: boolean;
  tolerateUnsupportedNames?: boolean;
  skipped?: Array<{
    path: string;
    reason: "symlink" | "special" | "ignored-secret" | "unsupported-name";
  }>;
}

export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const TREE_IO_CONCURRENCY = 16;

export async function forEachTreeEntry<T>(
  entries: readonly T[],
  processEntry: (entry: T) => Promise<unknown>,
): Promise<void> {
  for (let offset = 0; offset < entries.length; offset += TREE_IO_CONCURRENCY) {
    const results = await Promise.allSettled(
      entries.slice(offset, offset + TREE_IO_CONCURRENCY).map(processEntry),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}

async function readTreeFile(
  absolute: string,
  path: string,
  stat: Stats,
  includeData: boolean,
): Promise<TreeFile> {
  const handle = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.mode !== stat.mode
    )
      throw new IntegrityError(
        `Workspace file changed during snapshot: ${path}`,
      );
    const hash = createHash("sha256");
    const data = includeData ? Buffer.allocUnsafe(stat.size) : new Uint8Array();
    const buffer = includeData
      ? data
      : Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
    let offset = 0;
    while (offset < stat.size) {
      const start = includeData ? offset : 0;
      const { bytesRead } = await handle.read(
        buffer,
        start,
        Math.min(buffer.byteLength - start, stat.size - offset),
        offset,
      );
      if (!bytesRead)
        throw new IntegrityError(
          `Workspace file changed during snapshot: ${path}`,
        );
      hash.update(buffer.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs)
      throw new IntegrityError(
        `Workspace file changed during snapshot: ${path}`,
      );
    return {
      path,
      mode: (stat.mode & 0o111) !== 0 ? 493 : 420,
      size: stat.size,
      sha256: hash.digest("hex"),
      data,
    };
  } finally {
    await handle.close();
  }
}

export async function snapshotTree(
  root: string,
  options: TreeOptions,
): Promise<TreeSnapshot> {
  const files: TreeFile[] = [];
  const directories: string[] = [];
  let totalBytes = 0;
  let fileCount = 0;
  const enforce = options.enforceLimits !== false;
  const pendingFiles: { absolute: string; path: string; stat: Stats }[] = [];
  const flushFiles = async () => {
    await forEachTreeEntry(pendingFiles, async ({ absolute, path, stat }) => {
      files.push(
        await readTreeFile(absolute, path, stat, options.includeData !== false),
      );
    });
    pendingFiles.length = 0;
  };
  const list = async (absolute: string) =>
    (await readdir(absolute, { withFileTypes: true })).sort((a, b) =>
      compareStrings(a.name, b.name),
    );
  const inspect = async (absolute: string, parent: string, entry: Dirent) => {
    const path = parent ? `${parent}/${entry.name}` : entry.name;
    if (isIgnored(path, options.extraIgnores)) return null;
    if (path.includes("\\") || hasUnsupportedPathCharacters(path)) {
      if (options.tolerateUnsupportedNames)
        return { path, skipped: "unsupported-name" } as const;
      throw new WorkspacePolicyError(
        "Workspace path contains unsupported characters",
      );
    }
    if (
      enforce &&
      (Buffer.byteLength(path, "utf8") > options.limits.maxPathBytes ||
        path.split("/").length > options.limits.maxDepth)
    ) {
      throw new LimitExceededError(`Path exceeds limits: ${path}`);
    }
    const absoluteEntry = join(absolute, entry.name);
    const stat = await lstat(absoluteEntry);
    if (stat.isSymbolicLink()) return { path, skipped: "symlink" } as const;
    if (isSecret(path)) return { path, skipped: "ignored-secret" } as const;
    if (stat.isDirectory())
      return {
        path,
        absolute: absoluteEntry,
        children: await list(absoluteEntry),
      };
    if (!stat.isFile()) return { path, skipped: "special" } as const;
    return { path, absolute: absoluteEntry, stat };
  };
  const walk = async (absolute: string, parent: string, entries: Dirent[]) => {
    for (
      let offset = 0;
      offset < entries.length;
      offset += TREE_IO_CONCURRENCY
    ) {
      const inspected = await Promise.allSettled(
        entries
          .slice(offset, offset + TREE_IO_CONCURRENCY)
          .map((entry) => inspect(absolute, parent, entry)),
      );
      for (const result of inspected) {
        if (result.status === "rejected") throw result.reason;
        const entry = result.value;
        if (!entry) continue;
        if (entry.skipped) {
          options.skipped?.push({ path: entry.path, reason: entry.skipped });
        } else if (entry.children) {
          directories.push(entry.path);
          await walk(entry.absolute, entry.path, entry.children);
        } else {
          const { path, stat } = entry;
          if (stat.size > options.limits.maxFileBytes && enforce)
            throw new LimitExceededError(`File exceeds maxFileBytes: ${path}`);
          totalBytes += stat.size;
          fileCount++;
          if (fileCount > options.limits.maxFiles && enforce)
            throw new LimitExceededError("Workspace exceeds maxFiles");
          if (totalBytes > options.limits.maxTotalBytes && enforce)
            throw new LimitExceededError("Workspace exceeds maxTotalBytes");
          pendingFiles.push(entry);
          if (pendingFiles.length === TREE_IO_CONCURRENCY) await flushFiles();
        }
      }
    }
  };
  await walk(root, "", await list(root));
  await flushFiles();
  files.sort((a, b) => compareStrings(a.path, b.path));
  directories.sort(compareStrings);
  const lines = [
    ...files.map((file) => ({
      path: file.path,
      line: `F\0${file.path}\0${file.mode}\0${file.sha256}\n`,
    })),
    ...directories.map((path) => ({ path, line: `D\0${path}\n` })),
  ]
    .sort((a, b) => compareStrings(a.path, b.path))
    .map(({ line }) => line);
  return {
    files,
    directories,
    digest: sha256(lines.join("")),
    totalBytes,
    ...(options.skipped ? { skipped: options.skipped } : {}),
  };
}

export function assertArtifactBytes(
  data: Uint8Array,
  expected: { sha256: string; byte_length: number },
): void {
  if (
    data.byteLength !== expected.byte_length ||
    sha256(data) !== expected.sha256
  ) {
    throw new IntegrityError("Artifact bytes do not match their reference");
  }
}

export async function materializeSnapshot(
  destination: string,
  snapshot: Pick<TreeSnapshot, "directories" | "files">,
): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const directories = new Set(snapshot.directories);
  for (const file of snapshot.files) directories.add(dirname(file.path));
  directories.delete(".");
  const parents = new Set([...directories].map((path) => dirname(path)));
  const leaves = [...directories].filter((path) => !parents.has(path));
  await forEachTreeEntry(leaves, (path) =>
    mkdir(join(destination, path), { recursive: true, mode: 0o700 }),
  );
  await forEachTreeEntry(snapshot.files, async (file) => {
    const target = join(destination, file.path);
    await writeFile(target, file.data, { mode: file.mode });
    await chmod(target, file.mode);
  });
}

export async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new IntegrityError(
      `Expected a real directory at ${relative("/", path)}`,
    );
  }
}
