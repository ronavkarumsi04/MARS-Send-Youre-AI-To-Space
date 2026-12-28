import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { hostname as localHostname } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import {
  BASE_HANDSHAKE_MS,
  BASE_HEARTBEAT_MS,
  BASE_PAYLOAD_BYTES,
  BASE_REVOKED_CLOSE_CODE,
  BaseAuthError,
  BaseError,
  type BaseInfo,
  type BaseRequest,
  BaseRevokedError,
  BaseSandboxError,
  BaseScopeError,
  baseMethodScope,
  fromBaseWireError,
  HubFrameSchema,
  parseBaseFrame,
  type WorkerFrame,
} from "./protocol";
import { canonicalizeAllowedRoots, resolveAllowedPath } from "./sandbox";

const MAX_FILE_BYTES = 1024 * 1024;

function fileType(entry: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}) {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";
  if (entry.isSymbolicLink()) return "symlink";
  return "other";
}

async function fileStat(path: string) {
  const info = await stat(path);
  return {
    type: fileType(info),
    size: info.size,
    modified_at: info.mtime.toISOString(),
  };
}

function sandboxRuntime() {
  const bwrap =
    process.platform === "linux" &&
    Bun.which("bwrap", { PATH: "/usr/bin:/bin" });
  if (!bwrap) {
    throw new BaseSandboxError("Base exec requires Linux with bubblewrap");
  }
  return [
    bwrap,
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--dev",
    "/dev",
  ];
}

async function readOutput(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let output = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return output + decoder.decode();
      size += value.byteLength;
      if (size > MAX_FILE_BYTES)
        throw new BaseError("Base command output is too large");
      output += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function runCommand(
  request: Extract<BaseRequest, { method: "exec.run" }>,
  roots: readonly string[],
  canWrite: boolean,
  signal: AbortSignal,
) {
  const cwd = await resolveAllowedPath(roots, request.cwd ?? ".");
  signal.throwIfAborted();
  const runtime = sandboxRuntime();
  const mountedRoots = roots.flatMap((root) => {
    if (
      ["/usr", "/bin", "/lib", "/lib64", "/dev"].some((system) => {
        const offset = relative(system, root);
        const inverse = relative(root, system);
        const outside = (path: string) =>
          path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
        return !outside(offset) || !outside(inverse);
      })
    ) {
      throw new BaseSandboxError(
        "Base exec roots must not overlap system mounts",
      );
    }
    return [canWrite ? "--bind" : "--ro-bind", root, root];
  });
  const deadline = AbortSignal.timeout(request.timeout_ms ?? 20_000);
  const proc = Bun.spawn(
    [
      ...runtime,
      ...mountedRoots,
      "--chdir",
      cwd,
      "--",
      request.command,
      ...(request.args ?? []),
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {},
      signal: AbortSignal.any([signal, deadline]),
      killSignal: "SIGKILL",
    },
  );
  try {
    const [exit_code, stdout, stderr] = await Promise.all([
      proc.exited,
      readOutput(proc.stdout),
      readOutput(proc.stderr),
    ]);
    if (deadline.aborted)
      throw new BaseError("Base command timed out", "timeout");
    signal.throwIfAborted();
    return { exit_code, stdout, stderr };
  } finally {
    if (proc.exitCode === null && proc.signalCode === null)
      proc.kill("SIGKILL");
    await proc.exited;
  }
}

async function runRequest(
  request: BaseRequest,
  base: BaseInfo,
  roots: readonly string[],
  signal: AbortSignal,
) {
  const scope = baseMethodScope[request.method];
  if (!base.scopes.includes(scope))
    throw new BaseScopeError(`Base lacks ${scope} scope`);
  if (request.method === "exec.run") {
    return runCommand(request, roots, base.scopes.includes("write"), signal);
  }

  const path = await resolveAllowedPath(roots, request.path, {
    forWrite: request.method === "fs.write",
  });
  signal.throwIfAborted();
  switch (request.method) {
    case "fs.list":
      return (await readdir(path, { withFileTypes: true })).map((entry) => ({
        name: entry.name,
        type: fileType(entry),
      }));
    case "fs.stat":
      return fileStat(path);
    case "fs.read": {
      const file = await open(
        path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      try {
        const info = await file.stat();
        if (!info.isFile())
          throw new BaseSandboxError("Base reads require a regular file");
        if (info.size > MAX_FILE_BYTES)
          throw new BaseError("Base file is too large");
        const data = Buffer.alloc(MAX_FILE_BYTES + 1);
        let offset = 0;
        while (offset < data.length) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(
            data,
            offset,
            data.length - offset,
            offset,
          );
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset > MAX_FILE_BYTES)
          throw new BaseError("Base file is too large");
        return data.toString("utf8", 0, offset);
      } finally {
        await file.close();
      }
    }
    case "fs.write": {
      if (Buffer.byteLength(request.content) > MAX_FILE_BYTES)
        throw new BaseError("Base file is too large");
      const file = await open(
        path,
        constants.O_WRONLY |
          constants.O_CREAT |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
        0o600,
      );
      try {
        if (!(await file.stat()).isFile())
          throw new BaseSandboxError("Base writes require a regular file");
        signal.throwIfAborted();
        await file.writeFile(request.content, { encoding: "utf8", signal });
        await file.truncate(Buffer.byteLength(request.content));
      } finally {
        await file.close();
      }
      return fileStat(path);
    }
  }
}

export async function startBaseWorker({
  hubUrl,
  token,
  allowedRoots,
  label,
  hostname = localHostname(),
  onRevoked,
}: {
  hubUrl: string;
  token: string;
  allowedRoots: readonly string[];
  label?: string;
  hostname?: string;
  onRevoked?: (reason: string) => void;
}) {
  const roots = await canonicalizeAllowedRoots(allowedRoots);
  const url = URL.parse(hubUrl);
  if (
    !url ||
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== "wss:" &&
      !(
        url.protocol === "ws:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
      ))
  ) {
    throw new BaseAuthError("Base hub must use wss:// or a loopback ws:// URL");
  }
  const socket = new WebSocket(url);
  const lifetime = new AbortController();
  const active = new Set<Promise<void>>();
  const joined = Promise.withResolvers<BaseInfo>();
  const closed = Promise.withResolvers<void>();
  let base: BaseInfo | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let revoked = false;

  function close() {
    lifetime.abort();
    clearInterval(heartbeat);
    socket.close();
  }

  const timeout = setTimeout(() => {
    joined.reject(new BaseAuthError("Base handshake timed out"));
    close();
  }, BASE_HANDSHAKE_MS);

  function send(frame: WorkerFrame) {
    if (socket.readyState !== WebSocket.OPEN || lifetime.signal.aborted) return;
    const data = JSON.stringify(frame);
    if (
      Buffer.byteLength(data) > BASE_PAYLOAD_BYTES &&
      frame.type === "response"
    ) {
      socket.send(
        JSON.stringify({
          type: "response",
          request_id: frame.request_id,
          error: { code: "base_error", message: "Base response is too large" },
        }),
      );
    } else {
      socket.send(data);
    }
  }

  function revoke(reason: string) {
    if (revoked) return;
    revoked = true;
    close();
    onRevoked?.(reason);
  }

  socket.addEventListener("open", () => {
    send({
      type: "hello",
      token,
      hostname,
      platform: process.platform,
      arch: process.arch,
      allowed_roots: roots,
      ...(label === undefined ? {} : { label }),
    });
  });
  socket.addEventListener("error", () => {
    joined.reject(new BaseAuthError("Could not connect to base hub"));
    close();
  });
  socket.addEventListener("close", (event) => {
    clearTimeout(timeout);
    if (event.code === BASE_REVOKED_CLOSE_CODE)
      revoke(event.reason || "Base was revoked");
    lifetime.abort();
    clearInterval(heartbeat);
    joined.reject(new BaseAuthError("Base connection closed before joining"));
    void Promise.allSettled(active).then(() => closed.resolve());
  });
  socket.addEventListener("message", ({ data }) => {
    if (lifetime.signal.aborted) return;
    const parsed = HubFrameSchema.safeParse(
      typeof data === "string" && Buffer.byteLength(data) <= BASE_PAYLOAD_BYTES
        ? parseBaseFrame(data)
        : null,
    );
    if (!parsed.success) {
      joined.reject(new BaseAuthError("Invalid base hub frame"));
      close();
      return;
    }
    const frame = parsed.data;
    if (frame.type === "error") {
      joined.reject(fromBaseWireError(frame.error));
      close();
    } else if (frame.type === "welcome" && !base) {
      base = frame.base;
      clearTimeout(timeout);
      heartbeat = setInterval(
        () => send({ type: "heartbeat" }),
        BASE_HEARTBEAT_MS,
      );
      joined.resolve(base);
    } else if (frame.type === "revoke") {
      joined.reject(new BaseRevokedError(frame.reason));
      revoke(frame.reason);
    } else if (frame.type === "request" && base) {
      const work = runRequest(frame.request, base, roots, lifetime.signal).then(
        (result) =>
          send({ type: "response", request_id: frame.request_id, result }),
        (failure: unknown) => {
          const error =
            failure instanceof BaseError
              ? failure
              : new BaseError("Base operation failed");
          send({
            type: "response",
            request_id: frame.request_id,
            error: { code: error.code, message: error.message.slice(0, 1024) },
          });
        },
      );
      active.add(work);
      void work.then(
        () => active.delete(work),
        () => {
          active.delete(work);
          close();
        },
      );
    } else {
      close();
    }
  });

  const info = await joined.promise;
  return {
    baseId: info.base_id,
    scopes: [...info.scopes],
    allowedRoots: [...roots],
    close,
    waitUntilClosed: () => closed.promise,
  };
}
