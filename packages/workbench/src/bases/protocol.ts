import { z } from "zod";

export const BaseScopeSchema = z.enum(["read", "write", "exec"]);
export type BaseScope = z.infer<typeof BaseScopeSchema>;
export const BaseStatusSchema = z.enum(["online", "disconnected", "revoked"]);
export type BaseStatus = z.infer<typeof BaseStatusSchema>;

const timestamp = z.string().datetime();
const identifier = z.string().uuid();
const label = z.string().trim().min(1).max(255);
const scopes = z.array(BaseScopeSchema).min(1).max(3);
const roots = z.array(z.string().min(1)).min(1);

export const BaseInfoSchema = z.object({
  base_id: identifier,
  label,
  hostname: label,
  platform: label,
  arch: label,
  allowed_roots: roots,
  scopes,
  status: BaseStatusSchema,
  connected_at: timestamp,
  last_seen_at: timestamp,
  revoked_at: timestamp.nullable(),
});
export type BaseInfo = z.infer<typeof BaseInfoSchema>;

export const JoinTokenInfoSchema = z.object({
  token_id: identifier,
  label: label.nullable(),
  scopes,
  expires_at: timestamp,
  used_at: timestamp.nullable(),
  revoked_at: timestamp.nullable(),
  created_at: timestamp,
});
export type JoinTokenInfo = z.infer<typeof JoinTokenInfoSchema>;

export const BASE_WS_PATH = "/v1/bases/ws";
export const BASE_REVOKED_CLOSE_CODE = 4003;
export const BASE_HANDSHAKE_MS = 5_000;
export const BASE_HEARTBEAT_MS = 10_000;
export const BASE_PAYLOAD_BYTES = 8 * 1024 * 1024;

const errorCode = z.enum([
  "base_error",
  "sandbox",
  "scope",
  "revoked",
  "auth",
  "disconnected",
  "timeout",
]);

export class BaseError extends Error {
  constructor(
    message: string,
    readonly code: z.infer<typeof errorCode> = "base_error",
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class BaseSandboxError extends BaseError {
  constructor(message = "Path is not accessible within an allowed base root") {
    super(message, "sandbox");
  }
}

export class BaseScopeError extends BaseError {
  constructor(message: string) {
    super(message, "scope");
  }
}

export class BaseRevokedError extends BaseError {
  constructor(message = "Base was revoked") {
    super(message, "revoked");
  }
}

export class BaseAuthError extends BaseError {
  constructor(message = "Invalid, expired, revoked or used base join token") {
    super(message, "auth");
  }
}

const wireError = z.object({ code: errorCode, message: z.string().max(1024) });
export function fromBaseWireError({
  code,
  message,
}: z.infer<typeof wireError>) {
  switch (code) {
    case "sandbox":
      return new BaseSandboxError(message);
    case "scope":
      return new BaseScopeError(message);
    case "revoked":
      return new BaseRevokedError(message);
    case "auth":
      return new BaseAuthError(message);
    default:
      return new BaseError(message, code);
  }
}

export const BaseRequestSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("fs.list"), path: z.string() }),
  z.object({ method: z.literal("fs.read"), path: z.string() }),
  z.object({ method: z.literal("fs.stat"), path: z.string() }),
  z.object({
    method: z.literal("fs.write"),
    path: z.string(),
    content: z.string(),
  }),
  z.object({
    method: z.literal("exec.run"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
    timeout_ms: z.number().int().positive().max(120_000).optional(),
  }),
]);
export type BaseRequest = z.infer<typeof BaseRequestSchema>;

export const baseMethodScope = {
  "fs.list": "read",
  "fs.read": "read",
  "fs.stat": "read",
  "fs.write": "write",
  "exec.run": "exec",
} as const satisfies Record<BaseRequest["method"], BaseScope>;

const fileType = z.enum(["file", "directory", "symlink", "other"]);
export const BaseFileEntrySchema = z.object({
  name: z.string(),
  type: fileType,
});
export const BaseFileStatSchema = z.object({
  type: fileType,
  size: z.number().nonnegative(),
  modified_at: timestamp,
});
export const BaseExecResultSchema = z.object({
  exit_code: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
});

export const WorkerFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    token: z.string().max(128),
    label: label.optional(),
    hostname: label,
    platform: label,
    arch: label,
    allowed_roots: roots,
  }),
  z.object({ type: z.literal("heartbeat") }),
  z.object({
    type: z.literal("response"),
    request_id: identifier,
    result: z.unknown().optional(),
    error: wireError.optional(),
  }),
]);
export type WorkerFrame = z.infer<typeof WorkerFrameSchema>;

export const HubFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("welcome"), base: BaseInfoSchema }),
  z.object({
    type: z.literal("request"),
    request_id: identifier,
    request: BaseRequestSchema,
  }),
  z.object({ type: z.literal("revoke"), reason: z.string().max(1024) }),
  z.object({ type: z.literal("error"), error: wireError }),
]);
export type HubFrame = z.infer<typeof HubFrameSchema>;

export function parseBaseFrame(frame: string): unknown {
  try {
    return JSON.parse(frame);
  } catch {
    return null;
  }
}
