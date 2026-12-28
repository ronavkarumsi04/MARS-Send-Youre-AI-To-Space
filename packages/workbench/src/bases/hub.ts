import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { z } from "zod";
import {
  BASE_HANDSHAKE_MS,
  BASE_PAYLOAD_BYTES,
  BASE_REVOKED_CLOSE_CODE,
  BASE_WS_PATH,
  BaseAuthError,
  BaseError,
  BaseExecResultSchema,
  BaseFileEntrySchema,
  BaseFileStatSchema,
  type BaseInfo,
  BaseRequestSchema,
  BaseRevokedError,
  BaseScopeError,
  baseMethodScope,
  fromBaseWireError,
  type HubFrame,
  type JoinTokenInfo,
  JoinTokenInfoSchema,
  parseBaseFrame,
  WorkerFrameSchema,
} from "./protocol";

interface Connection {
  baseId?: string;
  handshake?: ReturnType<typeof setTimeout>;
}
type Socket = ServerWebSocket<Connection>;

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  resolve(value: unknown): void;
  reject(error: BaseError): void;
}

interface BaseRecord {
  info: BaseInfo;
  socket: Socket;
  pending: Map<string, Pending>;
}

type ExecRequest = z.infer<typeof BaseRequestSchema> & { method: "exec.run" };
type Request = z.infer<typeof BaseRequestSchema>;
type TokenOptions = {
  label?: string;
  scopes?: BaseInfo["scopes"];
  ttlMs?: number;
};

function digest(token: string) {
  return createHash("sha256").update(token).digest();
}

function timestamp() {
  return new Date().toISOString();
}

function send(socket: Socket, frame: HubFrame) {
  return socket.send(JSON.stringify(frame));
}

function rejectPending(base: BaseRecord, error: BaseError) {
  for (const pending of base.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  base.pending.clear();
}

export function createBaseHub({
  hostname = "127.0.0.1",
  port = 0,
  tokenTtlMs = 300_000,
  requestTimeoutMs = 30_000,
}: {
  hostname?: string;
  port?: number;
  tokenTtlMs?: number;
  requestTimeoutMs?: number;
} = {}) {
  const bases = new Map<string, BaseRecord>();
  const tokens = new Map<string, { hash: Buffer; info: JoinTokenInfo }>();
  let closed = false;

  const server = Bun.serve<Connection>({
    hostname,
    port,
    fetch(request, server) {
      if (new URL(request.url).pathname !== BASE_WS_PATH) {
        return new Response("Not found", { status: 404 });
      }
      if (!closed && server.upgrade(request, { data: {} })) return;
      return new Response("WebSocket upgrade required", { status: 426 });
    },
    websocket: {
      maxPayloadLength: BASE_PAYLOAD_BYTES,
      idleTimeout: 35,
      open(socket) {
        socket.data.handshake = setTimeout(
          () => socket.close(4001),
          BASE_HANDSHAKE_MS,
        );
      },
      message(socket, data) {
        const parsed = WorkerFrameSchema.safeParse(
          typeof data === "string" ? parseBaseFrame(data) : null,
        );
        if (!parsed.success) {
          socket.close(4002, "Invalid worker frame");
          return;
        }
        const frame = parsed.data;
        const baseId = socket.data.baseId;
        if (frame.type === "hello" && !baseId) {
          const hash = digest(frame.token);
          let token: JoinTokenInfo | undefined;
          for (const record of tokens.values()) {
            if (timingSafeEqual(record.hash, hash)) token = record.info;
          }
          if (
            !token ||
            token.used_at ||
            token.revoked_at ||
            Date.parse(token.expires_at) <= Date.now()
          ) {
            const error = new BaseAuthError();
            send(socket, {
              type: "error",
              error: { code: error.code, message: error.message },
            });
            socket.close(4001, "Join denied");
            return;
          }
          const now = timestamp();
          token.used_at = now;
          const info: BaseInfo = {
            base_id: randomUUID(),
            label: token.label ?? frame.label ?? frame.hostname,
            hostname: frame.hostname,
            platform: frame.platform,
            arch: frame.arch,
            allowed_roots: frame.allowed_roots,
            scopes: [...token.scopes],
            status: "online",
            connected_at: now,
            last_seen_at: now,
            revoked_at: null,
          };
          clearTimeout(socket.data.handshake);
          socket.data.baseId = info.base_id;
          bases.set(info.base_id, { info, socket, pending: new Map() });
          send(socket, { type: "welcome", base: info });
          return;
        }
        const base = baseId ? bases.get(baseId) : undefined;
        if (!base || frame.type === "hello") {
          socket.close(4002, "Unexpected worker frame");
          return;
        }
        if (base.info.status !== "online") return;
        base.info.last_seen_at = timestamp();
        if (frame.type !== "response") return;
        const pending = base.pending.get(frame.request_id);
        if (!pending) return;
        base.pending.delete(frame.request_id);
        clearTimeout(pending.timer);
        if (frame.error) pending.reject(fromBaseWireError(frame.error));
        else pending.resolve(frame.result);
      },
      close(socket) {
        clearTimeout(socket.data.handshake);
        const base = socket.data.baseId
          ? bases.get(socket.data.baseId)
          : undefined;
        if (base?.info.status === "online") {
          base.info.status = "disconnected";
          rejectPending(
            base,
            new BaseError("Base disconnected", "disconnected"),
          );
        }
      },
    },
  });

  function issueJoinToken({
    label,
    scopes = ["read"],
    ttlMs = tokenTtlMs,
  }: TokenOptions = {}) {
    if (closed) throw new BaseError("Base hub is closed", "disconnected");
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 3_600_000) {
      throw new BaseError(
        "Base join token TTL must be between 1 ms and 1 hour",
      );
    }
    const token = `mars_base_${randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    const info = JoinTokenInfoSchema.parse({
      token_id: randomUUID(),
      label: label ?? null,
      scopes: [...new Set(scopes)],
      expires_at: new Date(now + ttlMs).toISOString(),
      used_at: null,
      revoked_at: null,
      created_at: new Date(now).toISOString(),
    });
    tokens.set(info.token_id, { hash: digest(token), info });
    return { token, info: structuredClone(info) };
  }

  function revokeJoinToken(tokenId: string) {
    const token = tokens.get(tokenId)?.info;
    if (!token || token.used_at || token.revoked_at) return false;
    token.revoked_at = timestamp();
    return true;
  }

  async function request<S extends z.ZodTypeAny>(
    baseId: string,
    input: Request,
    result: S,
  ): Promise<z.infer<S>> {
    const base = bases.get(baseId);
    if (base?.info.status === "revoked") throw new BaseRevokedError();
    if (closed || base?.info.status !== "online") {
      throw new BaseError("Base is not connected", "disconnected");
    }
    const scope = baseMethodScope[input.method];
    if (!base.info.scopes.includes(scope))
      throw new BaseScopeError(`Base lacks ${scope} scope`);
    const frame: HubFrame = {
      type: "request",
      request_id: randomUUID(),
      request: BaseRequestSchema.parse(input),
    };
    const data = JSON.stringify(frame);
    if (Buffer.byteLength(data) > BASE_PAYLOAD_BYTES)
      throw new BaseError("Base request is too large");
    const response = await new Promise<unknown>((resolve, reject) => {
      const timeout =
        input.method === "exec.run" && input.timeout_ms
          ? Math.max(requestTimeoutMs, input.timeout_ms + 1_000)
          : requestTimeoutMs;
      const timer = setTimeout(() => {
        base.pending.delete(frame.request_id);
        reject(new BaseError("Base request timed out", "timeout"));
      }, timeout);
      base.pending.set(frame.request_id, { timer, resolve, reject });
      if (base.socket.send(data) === 0) {
        clearTimeout(timer);
        base.pending.delete(frame.request_id);
        reject(new BaseError("Base disconnected", "disconnected"));
      }
    });
    const parsed = result.safeParse(response);
    if (!parsed.success) throw new BaseError("Invalid base response");
    return parsed.data;
  }

  function revokeBase(baseId: string, reason = "Base was revoked") {
    const base = bases.get(baseId);
    if (!base || base.info.status === "revoked") return false;
    const wasOnline = base.info.status === "online";
    base.info.status = "revoked";
    base.info.revoked_at = timestamp();
    rejectPending(base, new BaseRevokedError(reason));
    if (wasOnline) {
      send(base.socket, { type: "revoke", reason: reason.slice(0, 1024) });
      base.socket.close(BASE_REVOKED_CLOSE_CODE, "Base revoked");
    }
    return true;
  }

  const wsUrl = new URL(BASE_WS_PATH, server.url);
  wsUrl.protocol = "ws:";
  return {
    url: wsUrl.href,
    port: server.port,
    issueJoinToken,
    revokeJoinToken,
    listBases: () =>
      [...bases.values()].map(({ info }) => structuredClone(info)),
    getBase(baseId: string) {
      const info = bases.get(baseId)?.info;
      return info ? structuredClone(info) : undefined;
    },
    listFiles: (baseId: string, path: string) =>
      request(baseId, { method: "fs.list", path }, BaseFileEntrySchema.array()),
    readFile: (baseId: string, path: string) =>
      request(
        baseId,
        { method: "fs.read", path },
        BaseFileEntrySchema.shape.name,
      ),
    statFile: (baseId: string, path: string) =>
      request(baseId, { method: "fs.stat", path }, BaseFileStatSchema),
    writeFile: (baseId: string, path: string, content: string) =>
      request(
        baseId,
        { method: "fs.write", path, content },
        BaseFileStatSchema,
      ),
    execCommand(
      baseId: string,
      command: string,
      options: { args?: string[]; cwd?: string; timeoutMs?: number } = {},
    ) {
      const input: ExecRequest = {
        method: "exec.run",
        command,
        args: options.args,
        cwd: options.cwd,
        timeout_ms: options.timeoutMs,
      };
      return request(baseId, input, BaseExecResultSchema);
    },
    revokeBase,
    async close() {
      if (closed) return;
      closed = true;
      for (const base of bases.values()) {
        if (base.info.status !== "online") continue;
        base.info.status = "disconnected";
        rejectPending(base, new BaseError("Base hub closed", "disconnected"));
        base.socket.close(1001, "Hub shutting down");
      }
      tokens.clear();
      await server.stop(true);
    },
  };
}
