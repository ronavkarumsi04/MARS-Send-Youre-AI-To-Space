import { lstat } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import {
  hasUnsupportedPathCharacters,
  isSecretPath,
  relativePathProblem,
} from "@mars/contracts";
import { WorkspacePolicyError } from "./errors";
import type { WorkspaceLimits } from "./tree";

export { isSecretPath as isSecret } from "@mars/contracts";

export const ignoredNames = new Set([
  ".git",
  ".hg",
  ".svn",
  ".mars",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  ".gradle",
  ".terraform",
]);

// Win32 aliases device names even with extensions or spaces before the dot.
const windowsDevice =
  /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;

function isWindowsSegment(segment: string): boolean {
  return !/[<>:"|?*]|[. ]$/.test(segment) && !windowsDevice.test(segment);
}

export function isAbsoluteHostPath(
  path: string,
  platform = process.platform,
): boolean {
  if (platform !== "win32") return posix.isAbsolute(path);
  // win32.isAbsolute also accepts current-drive roots and device namespaces.
  return (
    /^[A-Za-z]:[\\/]/.test(path) &&
    !hasUnsupportedPathCharacters(path) &&
    path.slice(3).split(/[\\/]/).every(isWindowsSegment)
  );
}

export function isSupportedWorkspacePath(
  path: string,
  platform = process.platform,
): boolean {
  return (
    relativePathProblem(path) === null &&
    (platform !== "win32" || path.split("/").every(isWindowsSegment))
  );
}

export function workspacePathKey(
  path: string,
  platform = process.platform,
): string {
  if (platform !== "win32") return path;
  // NTFS upcases individual UTF-16 units, never expanding a name (ß ≠ ss).
  const upper = path.toUpperCase();
  if (upper.length === path.length) return upper;
  return path
    .split("")
    .map((unit) => {
      const folded = unit.toUpperCase();
      return folded.length === 1 ? folded : unit;
    })
    .join("");
}

export function workspacePathsOverlap(
  left: string,
  right: string,
  platform = process.platform,
): boolean {
  const a = workspacePathKey(left, platform);
  const b = workspacePathKey(right, platform);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function workspaceExclusionMatcher(
  patterns: readonly string[],
  platform = process.platform,
): (path: string) => boolean {
  const rules = patterns.map((rule) => workspacePathKey(rule, platform));
  return (path) => {
    const key = workspacePathKey(path, platform);
    return rules.some((rule) =>
      rule.endsWith("/") ? key.startsWith(rule) : key === rule,
    );
  };
}

export function relativeWorkspacePath(
  root: string,
  candidate: string,
  platform = process.platform,
): string | null {
  const paths = platform === "win32" ? win32 : posix;
  const relative = paths.relative(root, candidate);
  if (paths.isAbsolute(relative)) return null;
  const path = relative.split(paths.sep).join("/");
  return isSupportedWorkspacePath(path, platform) ? path : null;
}

export function isIgnored(
  path: string,
  extraIgnores: readonly string[] = [],
): boolean {
  return path.split("/").some((segment) => {
    const normalizedSegment = segment.toLowerCase();
    if (ignoredNames.has(normalizedSegment)) return true;
    return extraIgnores.some((pattern) => {
      const normalizedPattern = pattern.toLowerCase();
      return normalizedPattern.includes("*")
        ? new RegExp(
            `^${normalizedPattern.split("*").map(escapeRegex).join(".*")}$`,
          ).test(normalizedSegment)
        : normalizedPattern === normalizedSegment;
    });
  });
}

export function validateRelativePath(
  path: string,
  limits: WorkspaceLimits,
  extraIgnores: readonly string[] = [],
): string {
  if (!isSupportedWorkspacePath(path)) {
    throw new WorkspacePolicyError("Invalid relative workspace path");
  }
  const segments = path.split("/");
  if (
    Buffer.byteLength(path, "utf8") > limits.maxPathBytes ||
    segments.length > limits.maxDepth
  ) {
    throw new WorkspacePolicyError("Workspace path exceeds policy limits");
  }
  if (isIgnored(path, extraIgnores) || isSecretPath(path)) {
    throw new WorkspacePolicyError("Workspace path is ignored or secret");
  }
  return segments.join("/");
}

export async function resolveSafePath(
  root: string,
  relativePath: string,
): Promise<string> {
  if (!isAbsoluteHostPath(root) || !isSupportedWorkspacePath(relativePath)) {
    throw new WorkspacePolicyError("Invalid relative workspace path");
  }
  const segments = relativePath.split("/");
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === undefined)
      throw new WorkspacePolicyError("Invalid relative workspace path");
    current = join(current, segment);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink())
        throw new WorkspacePolicyError("Symlink paths are not allowed");
      if (i < segments.length - 1 && !stat.isDirectory()) {
        throw new WorkspacePolicyError(
          "A workspace path parent is not a directory",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return current;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
