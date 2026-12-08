import { posix } from "node:path";

export function isSafeDockerWorkspacePath(
  path: string,
  platform: string = process.platform,
): boolean {
  if (platform === "win32") {
    if (!/^[A-Za-z]:[\\/][A-Za-z0-9._ \\/-]*$/.test(path)) return false;
    return path
      .slice(3)
      .split(/[\\/]/)
      .every(
        (segment) =>
          !/[. ]$/.test(segment) &&
          !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment),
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
  return platform === "win32" && /^npipe:\/\/\/\/\.\/pipe\/[^/]+$/.test(host);
}
