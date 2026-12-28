import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { BaseSandboxError } from "./protocol";

export async function canonicalizeAllowedRoots(roots: readonly string[]) {
  if (!roots.length)
    throw new BaseSandboxError("At least one base root is required");
  const canonical = await Promise.all(
    roots.map(async (root) => {
      if (!root || root.includes("\0"))
        throw new BaseSandboxError("Invalid base root");
      try {
        const path = await realpath(root);
        if (!(await stat(path)).isDirectory()) throw new BaseSandboxError();
        return path;
      } catch {
        throw new BaseSandboxError("Base roots must be existing directories");
      }
    }),
  );
  return [...new Set(canonical)];
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function resolveAllowedPath(
  allowedRoots: readonly string[],
  requestedPath: string,
  { forWrite = false }: { forWrite?: boolean } = {},
): Promise<string> {
  const first = allowedRoots[0];
  if (!first || !requestedPath || requestedPath.includes("\0")) {
    throw new BaseSandboxError();
  }
  const separator = sep === "\\" ? /[\\/]/ : /\//;
  if (requestedPath.split(separator).includes(".."))
    throw new BaseSandboxError();
  const path = resolve(first, requestedPath);
  let ancestor = path;
  while (true) {
    try {
      // lstat detects dangling symlinks rather than treating them as missing write targets.
      await lstat(ancestor);
    } catch (error) {
      const parent = resolve(ancestor, "..");
      if (!forWrite || !missing(error) || parent === ancestor) {
        throw new BaseSandboxError();
      }
      ancestor = parent;
      continue;
    }
    break;
  }
  try {
    const canonical = resolve(
      await realpath(ancestor),
      relative(ancestor, path),
    );
    if (
      allowedRoots.some((root) => {
        const offset = relative(root, canonical);
        return (
          offset !== ".." &&
          !offset.startsWith(`..${sep}`) &&
          !isAbsolute(offset)
        );
      })
    ) {
      return canonical;
    }
  } catch {
    throw new BaseSandboxError();
  }
  throw new BaseSandboxError();
}
