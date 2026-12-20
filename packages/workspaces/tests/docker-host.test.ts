import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDockerSandbox, DockerSandboxPrerequisiteError } from "../src";
import {
  defaultDockerPath,
  isDockerDaemonUnavailable,
  isLocalDockerHost,
  isSafeDockerWorkspacePath,
} from "../src/docker-host";
import { resolveDockerConfig, sandboxEnvironment } from "../src/sandbox";

const image = `mirror.gcr.io/library/busybox@sha256:${"a".repeat(64)}`;
const user = { uid: 1000, gid: 1000 };

test("the Docker default follows the Windows installation drive, not the working drive", () => {
  expect(defaultDockerPath("win32", "D:/Program Files")).toBe(
    "D:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe",
  );
  expect(defaultDockerPath("linux", "D:/Program Files")).toBe(
    "/usr/bin/docker",
  );
  expect(() => defaultDockerPath("win32", "D:relative")).toThrow();
  expect(resolveDockerConfig({ image, user }).dockerPath).toBe(
    defaultDockerPath(),
  );
});

test("Windows mount sources support common profile names but not device aliases", () => {
  expect(
    isSafeDockerWorkspacePath("C:\\Users\\ADMINI~1\\Temp\\deps", "win32"),
  ).toBe(true);
  expect(isSafeDockerWorkspacePath("d:/Users/Zoë (dev)/project", "win32")).toBe(
    true,
  );
  for (const path of [
    "C:/NUL .txt",
    "c:/dir/COM¹.txt",
    "C:/LPT2 .log",
    "C:/src/CONOUT$",
  ]) {
    expect(isSafeDockerWorkspacePath(path, "win32")).toBe(false);
  }
});

test("Windows Docker Desktop reports native pipe access failures as prerequisites", () => {
  const detail =
    "open \\\\.\\pipe\\dockerDesktopLinuxEngine: Access is denied.";
  expect(isDockerDaemonUnavailable(detail, "win32")).toBe(true);
  expect(isDockerDaemonUnavailable(detail, "linux")).toBe(false);
  expect(isLocalDockerHost("npipe:////./pipe/other\\child", "win32")).toBe(
    false,
  );
});

test("a directory is not an executable Docker prerequisite", async () => {
  const sandbox = createDockerSandbox({ image, user, dockerPath: tmpdir() });
  await expect(sandbox.verify()).rejects.toBeInstanceOf(
    DockerSandboxPrerequisiteError,
  );
});

test("a missing or inaccessible Docker CLI is a prerequisite failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars docker-"));
  try {
    const dockerPath = join(root, "docker.exe");
    const sandbox = createDockerSandbox({ image, user, dockerPath });
    await expect(sandbox.verify()).rejects.toBeInstanceOf(
      DockerSandboxPrerequisiteError,
    );
    if (process.platform !== "win32") {
      await writeFile(dockerPath, "", { mode: 0o600 });
      await expect(sandbox.verify()).rejects.toBeInstanceOf(
        DockerSandboxPrerequisiteError,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows mount paths allow local drive roots and spaces, not aliases or mount option syntax", () => {
  for (const path of ["C:\\Users\\User Name\\work", "D:/work", "C:\\"]) {
    expect(isSafeDockerWorkspacePath(path, "win32")).toBe(true);
    expect(isSafeDockerWorkspacePath(path, "linux")).toBe(false);
  }
  for (const path of [
    "C:relative",
    "\\\\server\\share\\work",
    "\\\\?\\C:\\work",
    "C:\\work\\..\\elsewhere",
    "C:/work/.. /elsewhere",
    "C:/work,readonly",
    'C:/work"',
    "C:/work:stream",
    "C:/NUL.txt",
  ]) {
    expect(isSafeDockerWorkspacePath(path, "win32")).toBe(false);
  }
  expect(isSafeDockerWorkspacePath("/safe workspace", "linux")).toBe(true);
  expect(isSafeDockerWorkspacePath("/workspace,readonly", "linux")).toBe(false);
});

test.each([
  "unix:///var/run/docker.sock",
  "unix:///Users/user/.colima/default/docker.sock",
])("local Docker socket is validated and forwarded: %s", (dockerHost) => {
  const resolved = resolveDockerConfig({ image, user, dockerHost });
  expect(sandboxEnvironment(resolved)).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: "/nonexistent",
    DOCKER_HOST: dockerHost,
  });
});

test.each([
  "",
  "tcp://localhost:2375",
  "https://docker.example",
  "ssh://user@localhost",
  "unix://relative/socket",
  "unix:///socket?remote=true",
  "unix:///socket\n",
  "unix:///socket\0",
])("non-local or malformed Docker endpoints are refused: %s", (dockerHost) => {
  expect(() => resolveDockerConfig({ image, user, dockerHost })).toThrow(
    "dockerHost must be a local unix socket or Windows named pipe",
  );
  expect(() => sandboxEnvironment({ dockerHost })).toThrow();
});

test("named pipes are accepted only on Windows", () => {
  const host = "npipe:////./pipe/docker_engine";
  expect(isLocalDockerHost(host, "win32")).toBe(true);
  expect(isLocalDockerHost(host, "darwin")).toBe(false);
  expect(isLocalDockerHost(host, "linux")).toBe(false);
  expect(isLocalDockerHost("npipe://remote/pipe/docker_engine", "win32")).toBe(
    false,
  );
});

test("a stopped or inaccessible Docker Desktop pipe is a daemon prerequisite failure", () => {
  for (const error of [
    "The system cannot find the file specified.",
    "ENOENT",
    "Access is denied.",
  ]) {
    const detail = `error during connect: open //./pipe/docker_engine: ${error}`;
    expect(isDockerDaemonUnavailable(detail, "win32")).toBe(true);
    expect(isDockerDaemonUnavailable(detail, "linux")).toBe(false);
  }
  expect(
    isDockerDaemonUnavailable(
      "dial unix /var/run/docker.sock: connect: no such file or directory",
      "linux",
    ),
  ).toBe(true);
  expect(
    isDockerDaemonUnavailable(
      "open C:/config.json: The system cannot find the file specified.",
      "win32",
    ),
  ).toBe(false);
  expect(
    isDockerDaemonUnavailable(
      "open //./pipe/docker_engine: invalid response",
      "win32",
    ),
  ).toBe(false);
});

test("sandbox Docker environment does not implicitly inherit the user's endpoint or home", () => {
  expect(sandboxEnvironment(resolveDockerConfig({ image, user }))).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: "/nonexistent",
  });
});
