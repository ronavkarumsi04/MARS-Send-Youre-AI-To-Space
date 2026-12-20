import { posix, win32 } from "node:path";
import { isAbsoluteHostPath } from "./paths";

export function defaultDockerPath(
  platform = process.platform,
  programFiles = process.env.ProgramFiles ?? "C:\\Program Files",
): string {
  if (platform !== "win32") return "/usr/bin/docker";
  if (!isAbsoluteHostPath(programFiles, platform))
    throw new TypeError("ProgramFiles must be an absolute local path");
  return win32.join(
    programFiles,
    "Docker",
    "Docker",
    "resources",
    "bin",
    "docker.exe",
  );
}

export function isSafeDockerWorkspacePath(
  path: string,
  platform: string = process.platform,
): boolean {
  if (platform === "win32") {
    return (
      isAbsoluteHostPath(path, platform) &&
      /^[\p{L}\p{M}\p{N}._~ ()\\/-]*$/u.test(path.slice(3))
    );
  }
  return (
    posix.isAbsolute(path) &&
    /^[A-Za-z0-9._/ -]+$/.test(path) &&
    !path.split("/").includes("..")
  );
}

export function isLocalDockerHost(
  host: string,
  platform: string = process.platform,
): boolean {
  if (/[\0\r\n?#]/.test(host)) return false;
  if (host.startsWith("unix://")) return posix.isAbsolute(host.slice(7));
  return (
    platform === "win32" &&
    /^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(host)
  );
}

export function isDockerDaemonUnavailable(
  detail: string,
  platform: string = process.platform,
): boolean {
  return (
    /cannot connect to the docker daemon|permission denied while trying to connect to the docker (?:api|daemon socket)|(?:connect|connection): (?:no such file or directory|connection refused|permission denied)/i.test(
      detail,
    ) ||
    (platform === "win32" &&
      /\bopen \/\/\.\/pipe\/[^/\r\n:]+: (?:the system cannot find the file specified\b|no such file or directory\b|ENOENT\b|access is denied\b|permission denied\b|EACCES\b|EPERM\b)/i.test(
        detail.replaceAll("\\", "/"),
      ))
  );
}
