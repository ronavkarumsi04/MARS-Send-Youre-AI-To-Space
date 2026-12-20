import {
  type ArtifactRef,
  ArtifactRefSchema,
  type RequestContext,
} from "@mars/contracts";
import {
  LimitExceededError,
  WorkspaceNotFoundError,
  WorkspacePolicyError,
} from "./errors";
import { validateRelativePath } from "./paths";
import {
  assertArtifactBytes,
  type TreeFile,
  type WorkspaceLimits,
} from "./tree";
import type { ArtifactStore } from "./types";

export interface WorkspacePatchChange {
  path: string;
  artifact: ArtifactRef | null;
  recreated?: boolean;
}

type Entry = Omit<TreeFile, "data">;

/** Validate the final tree, not intermediate states (a move can be at the file limit). */
export async function planWorkspacePatch(
  context: RequestContext,
  changes: readonly WorkspacePatchChange[],
  tree: { files: readonly Entry[]; directories: readonly string[] },
  blocked: ReadonlySet<string>,
  artifacts: ArtifactStore,
  limits: WorkspaceLimits,
  extraIgnores: readonly string[],
) {
  const files = new Map(tree.files.map((file) => [file.path, file]));
  const directories = new Set(tree.directories);
  const seen = new Set<string>();
  const writes: TreeFile[] = [];
  const deletes: string[] = [];
  let bytes = 0;
  for (const change of changes) {
    const path = validateRelativePath(change.path, limits, extraIgnores);
    // A name that cannot be created cannot be removed during recovery either.
    if (path.split("/").some((part) => Buffer.byteLength(part) > 255))
      throw new WorkspacePolicyError(
        `Patch path component exceeds 255 bytes: ${path}`,
      );
    if (seen.has(path) || directories.has(path) || blocked.has(path))
      throw new WorkspacePolicyError(`Invalid patch target: ${path}`);
    seen.add(path);
    const prior = files.get(path);
    if (change.artifact === null) {
      if (!prior) throw new WorkspaceNotFoundError();
      files.delete(path);
      deletes.push(path);
      continue;
    }
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const parent = path.slice(0, i);
      if (files.has(parent) || blocked.has(parent))
        throw new WorkspacePolicyError(`Invalid patch parent: ${parent}`);
      directories.add(parent);
    }
    const ref = ArtifactRefSchema.parse(change.artifact);
    if (ref.byte_length > limits.maxFileBytes)
      throw new LimitExceededError(`File exceeds maxFileBytes: ${path}`);
    bytes += ref.byte_length;
    if (bytes > limits.maxTotalBytes)
      throw new LimitExceededError("Workspace exceeds maxTotalBytes");
    const data = await artifacts.get(context, ref);
    assertArtifactBytes(data, ref);
    const file: Entry = {
      path,
      sha256: ref.sha256,
      size: data.byteLength,
      mode: change.recreated ? 0o644 : (prior?.mode ?? 0o644),
    };
    files.set(path, file);
    writes.push({ ...file, data });
  }
  const next = [...files.values()];
  if (next.length > limits.maxFiles)
    throw new LimitExceededError("Workspace exceeds maxFiles");
  if (next.reduce((total, file) => total + file.size, 0) > limits.maxTotalBytes)
    throw new LimitExceededError("Workspace exceeds maxTotalBytes");
  return { writes, deletes, files: next, directories: [...directories] };
}
