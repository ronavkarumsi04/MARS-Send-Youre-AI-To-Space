import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

const posixFallbacks = [
  "/usr/local/bin/docker",
  "/opt/homebrew/bin/docker",
  "/Applications/Docker.app/Contents/Resources/bin/docker",
  "/usr/bin/docker",
];

function dockerFallbacks(windows: boolean, programFiles: string | undefined) {
  if (!windows) return posixFallbacks;
  return programFiles && /^[A-Za-z]:[\\/]/.test(programFiles)
    ? [
        win32.join(
          programFiles,
          "Docker",
          "Docker",
          "resources",
          "bin",
          "docker.exe",
        ),
      ]
    : [];
}

export function dockerHelperPath(executable: string, path: string | undefined) {
  const windows = process.platform === "win32";
  const { delimiter, dirname } = windows ? win32 : posix;
  return [
    ...new Set([
      ...(path ?? "").split(delimiter).filter(Boolean),
      dirname(executable),
      ...dockerFallbacks(windows, process.env.ProgramFiles).map(dirname),
    ]),
  ].join(delimiter);
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function resolveDockerPath(
  options: {
    path?: string;
    platform?: string;
    programFiles?: string;
    isExecutable?: (candidate: string) => boolean;
  } = {},
): string | undefined {
  const windows = (options.platform ?? process.platform) === "win32";
  const paths = windows ? win32 : posix;
  const candidates = [
    ...(options.path ?? process.env.PATH ?? "")
      .split(paths.delimiter)
      .map((directory) =>
        windows ? directory.replace(/^"(.*)"$/, "$1") : directory,
      )
      .filter(Boolean)
      .filter((directory) => !windows || /^[A-Za-z]:[\\/]/.test(directory))
      .map((directory) =>
        paths.resolve(paths.join(directory, windows ? "docker.exe" : "docker")),
      ),
    ...dockerFallbacks(
      windows,
      options.programFiles ?? process.env.ProgramFiles,
    ),
  ];
  return candidates.find(options.isExecutable ?? isExecutable);
}
