/**
 * Bases execute approvals, limits and session lifecycle (phases B1/B2).
 *
 * Rules from BASES_PROTOCOL.md §5 and ROADMAP §5:
 * - Commands need the `full` policy ("Full, with approvals") and local consent
 *   from the user at the Base. `read_only` and `read_write` never run commands.
 * - No shell by default: shell metacharacters are rejected before approval.
 * - Every Execute action asks first. The approval token is random, single-use,
 *   expires, and is bound to (session_id, request hash). Only the local user
 *   approves; a Rover can never approve its own command.
 * - Time and output size are capped. A timeout reports `timed_out: true`.
 * - Stop everything, pause, disconnect and consent-off cancel pending approvals.
 * - A lost start is not retried: `startOnce` runs a key at most once.
 * - Audit entries hold no secrets, no env values and no file bodies.
 *
 * Pure logic with injectable clocks and an injected command runner. No sockets
 * and no real process spawning live here.
 */
import { createHash, randomBytes } from "node:crypto";
import { addAudit, BasePairingError, isBaseActive } from "./pairing";
import type {
  BaseAuditEntry,
  BasePolicy,
  GrantedFolder,
  PairedBaseRecord,
} from "./types";

export const LOCAL_USER = "user";
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MAX_EXEC_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const APPROVAL_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const HEARTBEAT_STALE_MS = 15_000;
export const MAX_START_KEYS = 64;

export const EXEC_ERRORS = {
  invalidRequest: "The command request is not valid.",
  shellNotAllowed: "Commands run without a shell. Remove shell characters.",
  commandTooLong: "The command is longer than 500 characters.",
  badCwd: "The working folder must be an absolute path.",
  badPurpose: "Give a short plain purpose for this command.",
  badTtl: "The approval lifetime is not valid.",
  notConnected: "This Base is not connected.",
  paused: "This Base is paused.",
  stopped: "This Base is stopped. Start a new session to continue.",
  revoked: "This Base was revoked. Pair it again with a new join line.",
  policy: "This Base does not allow commands.",
  consent: "The user must allow commands on this Base first.",
  userOnly: "Only the local user can do this.",
  approvalNotFound: "Approval is not valid.",
  approvalNotPending: "This approval request is no longer pending.",
  approvalExpired: "This approval has expired.",
  approvalAlreadyUsed: "Approval was already used.",
  approvalNotApproved: "This approval request was not approved.",
  approvalWrongSession: "Approval does not match this session.",
  approvalWrongCommand: "Approval does not match this command.",
  badTimeout: "The command timeout is not valid.",
  timeoutTooLong: "The command timeout is above the 120 s limit.",
  badOutputLimit: "The output limit is not valid.",
  outputTooLarge: "The output limit is above the 1 MiB cap.",
  runnerFailed: "The command could not be started.",
  startFailed: "The start failed. Use a new start key to try again.",
  badStartKey: "The start key is not valid.",
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExecRequest {
  session_id: string;
  request_id: string;
  /** Plain command text without shell operators. */
  command: string;
  cwd: string;
  purpose: string;
}

export interface ExecApproval {
  token: string;
  session_id: string;
  request_hash: string;
  issued_at: number;
  expires_at: number;
  single_use: true;
}

export interface ExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  duration_ms: number;
  truncated: boolean;
}

export interface ExecRunnerInput {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  env: Record<string, string>;
}

export interface ExecRunnerOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  durationMs?: number;
}

export type ExecRunner = (input: ExecRunnerInput) => Promise<ExecRunnerOutput>;

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "cancelled"
  | "expired";

export interface PendingApproval {
  token: string;
  session_id: string;
  request_hash: string;
  request_id: string;
  command: string;
  cwd: string;
  purpose: string;
  created_at: number;
  expires_at: number;
  status: ApprovalStatus;
  approver?: string;
}

export interface StartOnceResult<T> {
  ok: boolean;
  value?: T;
  error?: string;
  /** True when this call reused an earlier start with the same key. */
  reused: boolean;
}

interface StartMemo {
  status: "running" | "succeeded" | "failed";
  promise?: Promise<StartOnceResult<unknown>> | undefined;
  outcome?: StartOnceResult<unknown> | undefined;
}

export interface BaseSessionState {
  base_id: string;
  session_id: string;
  policy: BasePolicy;
  folders: GrantedFolder[];
  local_consent: boolean;
  paused: boolean;
  stopped: boolean;
  connected: boolean;
  revoked: boolean;
  /** Live link to the paired record; a host revoke is seen on the next check. */
  record?: PairedBaseRecord;
  last_heartbeat_at: number | null;
  /** Pending and approved-but-unused approval requests by token. */
  pending_approvals: Map<string, PendingApproval>;
  /** Tokens that were consumed. A second use is refused. */
  used_approvals: Set<string>;
  audit: BaseAuditEntry[];
  /** startOnce memory keyed by start key (bounded, LRU). */
  start_keys: Map<string, StartMemo>;
}

export type Check<T> = { ok: true; value: T } | { ok: false; error: string };

export type ExecuteApprovedResult =
  | { ok: true; result: ExecResult; approval_burned: true }
  | {
      ok: false;
      error: string;
      result?: ExecResult;
      approval_burned: boolean;
    };

export interface ExecuteOptions {
  runner: ExecRunner;
  nowMs: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const fail = (error: string): { ok: false; error: string } => ({
  ok: false,
  error,
});

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

function atIso(nowMs: number): string {
  const n = Number.isFinite(nowMs) ? nowMs : 0;
  return new Date(n).toISOString();
}

function replaceControlChars(text: string, replacement: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? replacement : ch;
  }
  return out;
}

function hasControlChars(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Scrub secret shapes and bound length before an audit write. */
function safeDetail(text: string): string {
  const scrubbed = text
    .replace(/mars-join-[a-z0-9-]+/gi, "[redacted]")
    .replace(/(?:[0-9a-fA-F]{4}-){7}[0-9a-fA-F]{4}/g, "[redacted]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]");
  return replaceControlChars(scrubbed, " ").slice(0, 180);
}

function pushAudit(
  state: BaseSessionState,
  nowMs: number,
  action: string,
  detail: string,
  outcome: "allowed" | "denied",
): void {
  try {
    addAudit(state.audit, {
      at: atIso(nowMs),
      action,
      detail: safeDetail(detail),
      outcome,
    });
  } catch (error) {
    // Never let an audit scrub error block a fail-closed decision, and never
    // store the raw detail.
    const fixed =
      error instanceof BasePairingError
        ? "[redacted audit entry]"
        : "[audit entry omitted]";
    state.audit.push({
      at: atIso(nowMs),
      action: action.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 48),
      detail: fixed,
      outcome,
    });
  }
}

function cancelOpenApprovals(state: BaseSessionState): number {
  let cancelled = 0;
  for (const [token, pending] of state.pending_approvals) {
    if (pending.status === "pending" || pending.status === "approved") {
      pending.status = "cancelled";
      state.pending_approvals.delete(token);
      cancelled++;
    }
  }
  return cancelled;
}

/** A live session fails closed as soon as its paired record is revoked. */
export function isBaseSessionRevoked(state: BaseSessionState): boolean {
  return (
    state.revoked || (state.record !== undefined && !isBaseActive(state.record))
  );
}

function sessionBlocked(state: BaseSessionState): string | null {
  if (isBaseSessionRevoked(state)) return EXEC_ERRORS.revoked;
  if (state.stopped) return EXEC_ERRORS.stopped;
  if (state.paused) return EXEC_ERRORS.paused;
  if (!state.connected) return EXEC_ERRORS.notConnected;
  return null;
}

/** Plain command snippet for audit and display; never a full secret line. */
function commandSnippet(command: string): string {
  return safeDetail(command.trim()).slice(0, 60);
}

// ---------------------------------------------------------------------------
// Request validation and hashing
// ---------------------------------------------------------------------------

const SHELL_META_CHARS = new Set([";", "|", "&", "$", "`", ">", "<"]);

function hasShellMeta(text: string): boolean {
  for (const ch of text) {
    if (SHELL_META_CHARS.has(ch)) return true;
  }
  return false;
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  if (hasControlChars(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  return trimmed;
}

/**
 * Validate an Execute request. Commands are plain text with no shell operators,
 * so `&&`, `||`, pipes, redirects and command substitution never reach the host.
 */
export function validateExecRequest(
  req: unknown,
): { ok: true; request: ExecRequest } | { ok: false; error: string } {
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    return fail(EXEC_ERRORS.invalidRequest);
  }
  const raw = req as Record<string, unknown>;
  const sessionId = cleanText(raw.session_id, 128);
  if (!sessionId) return fail(EXEC_ERRORS.invalidRequest);
  const requestId = cleanText(raw.request_id, 128);
  if (!requestId) return fail(EXEC_ERRORS.invalidRequest);
  if (typeof raw.command !== "string") return fail(EXEC_ERRORS.invalidRequest);
  if (hasControlChars(raw.command)) {
    return fail(EXEC_ERRORS.shellNotAllowed);
  }
  const command = raw.command.trim();
  if (command.length === 0) return fail(EXEC_ERRORS.invalidRequest);
  if (command.length > 500) return fail(EXEC_ERRORS.commandTooLong);
  if (hasShellMeta(command)) return fail(EXEC_ERRORS.shellNotAllowed);
  if (typeof raw.cwd !== "string") return fail(EXEC_ERRORS.badCwd);
  const cwd = raw.cwd.trim();
  if (
    cwd.length === 0 ||
    cwd.length > 4096 ||
    hasControlChars(cwd) ||
    cwd.startsWith("~") ||
    !cwd.startsWith("/")
  ) {
    return fail(EXEC_ERRORS.badCwd);
  }
  const purpose = cleanText(raw.purpose, 200);
  if (!purpose) return fail(EXEC_ERRORS.badPurpose);
  return {
    ok: true,
    request: {
      session_id: sessionId,
      request_id: requestId,
      command,
      cwd,
      purpose,
    },
  };
}

/** SHA-256 hex over the canonical request fields; binds an approval to one command. */
export function hashExecRequest(session_id: string, req: ExecRequest): string {
  const canonical = canonicalJson({
    command: req.command,
    cwd: req.cwd,
    purpose: req.purpose,
    request_id: req.request_id,
    session_id,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

export type CreateBaseSessionResult =
  | { ok: true; state: BaseSessionState }
  | { ok: false; error: string };

/**
 * Make the in-memory worker session for a paired Base. Starts locked down:
 * `local_consent` is false, folders and policy come from the pair record, and
 * a revoked record fails closed.
 */
export function createBaseSession(
  record: PairedBaseRecord,
  nowMs: number,
): CreateBaseSessionResult {
  if (!isBaseActive(record)) return fail(EXEC_ERRORS.revoked);
  return {
    ok: true,
    state: {
      base_id: record.base_id,
      session_id: randomBytes(16).toString("hex"),
      policy: record.policy,
      folders: record.folders.map((folder) => ({ ...folder })),
      local_consent: false,
      paused: false,
      stopped: false,
      connected: true,
      revoked: false,
      record,
      last_heartbeat_at: nowMs,
      pending_approvals: new Map(),
      used_approvals: new Set(),
      audit: [],
      start_keys: new Map(),
    },
  };
}

/** Local consent is per Base and user-only. Turning it off cancels open approvals. */
export function setLocalConsent(
  state: BaseSessionState,
  on: boolean,
  byUser: string,
  nowMs: number = 0,
): { ok: boolean; error?: string } {
  if (byUser !== LOCAL_USER) return fail(EXEC_ERRORS.userOnly);
  if (isBaseSessionRevoked(state)) {
    pushAudit(state, nowMs, "local_consent", "refused: revoked", "denied");
    return fail(EXEC_ERRORS.revoked);
  }
  if (state.stopped) return fail(EXEC_ERRORS.stopped);
  state.local_consent = on === true;
  if (!state.local_consent) cancelOpenApprovals(state);
  pushAudit(
    state,
    nowMs,
    "local_consent",
    state.local_consent ? "user allowed commands" : "user turned off commands",
    "allowed",
  );
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Approval gate
// ---------------------------------------------------------------------------

export type RequestApprovalResult =
  | { ok: true; token: string; pending: PendingApproval }
  | { ok: false; error: string };

/**
 * Create a pending approval for one exact command. Nothing runs yet. The token
 * is random and single-use; only the local user can approve it.
 */
export function requestApproval(
  state: BaseSessionState,
  req: ExecRequest,
  nowMs: number,
  ttlMs: number = APPROVAL_TTL_MS,
): RequestApprovalResult {
  const blocked = sessionBlocked(state);
  if (blocked) {
    if (isBaseSessionRevoked(state)) {
      pushAudit(state, nowMs, "exec_request", "refused: revoked", "denied");
    }
    return fail(blocked);
  }
  if (state.policy !== "full") {
    pushAudit(state, nowMs, "exec_request", "refused: policy", "denied");
    return fail(EXEC_ERRORS.policy);
  }
  if (!state.local_consent) return fail(EXEC_ERRORS.consent);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_APPROVAL_TTL_MS) {
    return fail(EXEC_ERRORS.badTtl);
  }
  const valid = validateExecRequest(req);
  if (!valid.ok) return valid;
  const r = valid.request;
  if (r.session_id !== state.session_id) {
    return fail(EXEC_ERRORS.approvalWrongSession);
  }
  if (!Number.isFinite(nowMs)) return fail(EXEC_ERRORS.invalidRequest);
  const token = randomBytes(32).toString("base64url");
  const pending: PendingApproval = {
    token,
    session_id: state.session_id,
    request_hash: hashExecRequest(state.session_id, r),
    request_id: r.request_id,
    command: r.command,
    cwd: r.cwd,
    purpose: r.purpose,
    created_at: nowMs,
    expires_at: nowMs + ttlMs,
    status: "pending",
  };
  state.pending_approvals.set(token, pending);
  pushAudit(
    state,
    nowMs,
    "exec_request",
    `awaiting approval: ${commandSnippet(r.command)} in ${r.cwd}`,
    "allowed",
  );
  return { ok: true, token, pending };
}

/** The local user approves one pending request. A Rover is always refused. */
export function approve(
  state: BaseSessionState,
  token: string,
  approver: string,
  nowMs: number,
): { ok: true; approval: ExecApproval } | { ok: false; error: string } {
  if (approver !== LOCAL_USER) {
    pushAudit(
      state,
      nowMs,
      "exec_approve",
      "refused: not the local user",
      "denied",
    );
    return fail(EXEC_ERRORS.userOnly);
  }
  const pending = state.pending_approvals.get(token);
  if (!pending) return fail(EXEC_ERRORS.approvalNotFound);
  if (pending.status !== "pending") return fail(EXEC_ERRORS.approvalNotPending);
  if (!Number.isFinite(nowMs) || nowMs >= pending.expires_at) {
    pending.status = "expired";
    state.pending_approvals.delete(token);
    pushAudit(state, nowMs, "exec_approve", "expired", "denied");
    return fail(EXEC_ERRORS.approvalExpired);
  }
  const blocked = sessionBlocked(state);
  if (blocked) {
    pushAudit(state, nowMs, "exec_approve", `refused: ${blocked}`, "denied");
    return fail(blocked);
  }
  if (state.policy !== "full") return fail(EXEC_ERRORS.policy);
  if (!state.local_consent) return fail(EXEC_ERRORS.consent);
  pending.status = "approved";
  pending.approver = LOCAL_USER;
  pushAudit(
    state,
    nowMs,
    "exec_approve",
    `approved: ${commandSnippet(pending.command)} in ${pending.cwd}`,
    "allowed",
  );
  return {
    ok: true,
    approval: {
      token: pending.token,
      session_id: pending.session_id,
      request_hash: pending.request_hash,
      issued_at: nowMs,
      expires_at: pending.expires_at,
      single_use: true,
    },
  };
}

/** The local user says no. The request can never run afterwards. */
export function deny(
  state: BaseSessionState,
  token: string,
  reason: string,
  nowMs: number = 0,
): { ok: boolean; error?: string } {
  const pending = state.pending_approvals.get(token);
  if (!pending) return fail(EXEC_ERRORS.approvalNotFound);
  if (pending.status !== "pending") return fail(EXEC_ERRORS.approvalNotPending);
  pending.status = "denied";
  state.pending_approvals.delete(token);
  pushAudit(
    state,
    nowMs,
    "exec_denied",
    `denied: ${safeDetail(reason || "no reason given").slice(0, 80)}`,
    "denied",
  );
  return { ok: true };
}

/**
 * Check and burn an approval for one exact request. A mismatch (session or
 * request hash) is refused WITHOUT burning the approval. Success burns it, so
 * a second call fails with "Approval was already used.".
 */
export function consumeApproval(
  state: BaseSessionState,
  token: string,
  req: ExecRequest,
  nowMs: number,
): { ok: true; approval: ExecApproval } | { ok: false; error: string } {
  if (isBaseSessionRevoked(state)) return fail(EXEC_ERRORS.revoked);
  if (state.used_approvals.has(token)) {
    return fail(EXEC_ERRORS.approvalAlreadyUsed);
  }
  const pending = state.pending_approvals.get(token);
  if (!pending) return fail(EXEC_ERRORS.approvalNotFound);
  if (pending.status !== "approved") {
    return fail(EXEC_ERRORS.approvalNotApproved);
  }
  if (!Number.isFinite(nowMs) || nowMs >= pending.expires_at) {
    pending.status = "expired";
    state.pending_approvals.delete(token);
    return fail(EXEC_ERRORS.approvalExpired);
  }
  if (req.session_id !== pending.session_id) {
    return fail(EXEC_ERRORS.approvalWrongSession);
  }
  const hash = hashExecRequest(pending.session_id, req);
  if (hash !== pending.request_hash) {
    return fail(EXEC_ERRORS.approvalWrongCommand);
  }
  // Burn: one approval, one execution.
  state.pending_approvals.delete(token);
  state.used_approvals.add(token);
  pending.status = "approved";
  return {
    ok: true,
    approval: {
      token: pending.token,
      session_id: pending.session_id,
      request_hash: pending.request_hash,
      issued_at: pending.created_at,
      expires_at: pending.expires_at,
      single_use: true,
    },
  };
}

// ---------------------------------------------------------------------------
// Execution with limits
// ---------------------------------------------------------------------------

function truncateUtf8(
  text: string,
  maxBytes: number,
): { text: string; cut: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, cut: false };
  // Cut on a UTF-8 character boundary: never split a multi-byte character
  // (which would decode to U+FFFD and could exceed the byte cap). If the
  // first excluded byte is a continuation byte, walk back to the start of
  // that character and drop it whole.
  let end = Math.max(0, Math.floor(maxBytes));
  while (end > 0 && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end--;
  }
  return { text: buf.subarray(0, end).toString("utf8"), cut: true };
}

/**
 * Run one approved command through the injected runner. Refuses before burn
 * when the request, policy, consent, limits or session are not valid. The
 * approval is burned as soon as it is matched, so a failed start is not retried.
 */
export async function executeApproved(
  state: BaseSessionState,
  token: string,
  req: ExecRequest,
  opts: ExecuteOptions,
): Promise<ExecuteApprovedResult> {
  const nowMs = opts.nowMs;
  const invalid = (error: string): ExecuteApprovedResult => {
    pushAudit(state, nowMs, "exec", `refused: ${error}`, "denied");
    return { ok: false, error, approval_burned: false };
  };
  const valid = validateExecRequest(req);
  if (!valid.ok) return invalid(valid.error);
  const r = valid.request;
  if (r.session_id !== state.session_id) {
    return invalid(EXEC_ERRORS.approvalWrongSession);
  }
  if (state.policy !== "full") return invalid(EXEC_ERRORS.policy);
  if (!state.local_consent) return invalid(EXEC_ERRORS.consent);
  const blocked = sessionBlocked(state);
  if (blocked) return invalid(blocked);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return invalid(EXEC_ERRORS.badTimeout);
  }
  if (timeoutMs > MAX_EXEC_TIMEOUT_MS) {
    return invalid(EXEC_ERRORS.timeoutTooLong);
  }
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isFinite(maxOutputBytes) || maxOutputBytes <= 0) {
    return invalid(EXEC_ERRORS.badOutputLimit);
  }
  if (maxOutputBytes > MAX_OUTPUT_BYTES) {
    return invalid(EXEC_ERRORS.outputTooLarge);
  }
  const consumed = consumeApproval(state, token, r, nowMs);
  if (!consumed.ok) {
    pushAudit(state, nowMs, "exec", `refused: ${consumed.error}`, "denied");
    return { ok: false, error: consumed.error, approval_burned: false };
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (typeof value === "string") env[key] = value;
  }
  let raw: ExecRunnerOutput;
  try {
    raw = await opts.runner({
      command: r.command,
      cwd: r.cwd,
      timeoutMs,
      maxOutputBytes,
      env,
    });
  } catch {
    pushAudit(
      state,
      nowMs,
      "exec",
      `failed to start: ${commandSnippet(r.command)} in ${r.cwd}`,
      "denied",
    );
    return {
      ok: false,
      error: EXEC_ERRORS.runnerFailed,
      approval_burned: true,
    };
  }
  const timedOut = raw.timedOut === true;
  const stdout = truncateUtf8(String(raw.stdout ?? ""), maxOutputBytes);
  const stderr = truncateUtf8(String(raw.stderr ?? ""), maxOutputBytes);
  const exitCode = timedOut
    ? -1
    : Number.isFinite(raw.exitCode)
      ? Math.trunc(raw.exitCode)
      : -1;
  const duration =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
      ? Math.max(0, Math.round(raw.durationMs))
      : 0;
  const result: ExecResult = {
    exit_code: exitCode,
    stdout: stdout.text,
    stderr: stderr.text,
    timed_out: timedOut,
    duration_ms: duration,
    truncated: stdout.cut || stderr.cut,
  };
  pushAudit(
    state,
    nowMs,
    "exec",
    `${commandSnippet(r.command)} in ${r.cwd} -> exit ${exitCode}${timedOut ? " (timed out)" : ""}`,
    "allowed",
  );
  return { ok: true, result, approval_burned: true };
}

// ---------------------------------------------------------------------------
// Lifecycle: heartbeat, disconnect, reconnect, pause, stop everything
// ---------------------------------------------------------------------------

/** Record a heartbeat. A stopped Base stays disconnected. */
export function heartbeat(state: BaseSessionState, nowMs: number): boolean {
  if (state.stopped || isBaseSessionRevoked(state)) return false;
  if (!Number.isFinite(nowMs)) return false;
  state.connected = true;
  state.last_heartbeat_at = nowMs;
  return true;
}

/** True when there is no fresh heartbeat (or the Base is disconnected). */
export function isStale(
  state: BaseSessionState,
  nowMs: number,
  staleAfterMs: number = HEARTBEAT_STALE_MS,
): boolean {
  if (!state.connected || state.last_heartbeat_at === null) return true;
  return nowMs - state.last_heartbeat_at > staleAfterMs;
}

/** Drop the link and cancel every open approval. Nothing new can start. */
export function disconnect(state: BaseSessionState): void {
  state.connected = false;
  cancelOpenApprovals(state);
}

/**
 * Reconnect after a lost link. Does not retry a lost start: the start key
 * memory is kept, and pending approvals were cancelled on disconnect.
 */
export function reconnect(
  state: BaseSessionState,
  nowMs: number,
): { ok: boolean; error?: string } {
  if (isBaseSessionRevoked(state)) return fail(EXEC_ERRORS.revoked);
  if (state.stopped) return fail(EXEC_ERRORS.stopped);
  if (!Number.isFinite(nowMs)) return fail(EXEC_ERRORS.invalidRequest);
  state.connected = true;
  state.last_heartbeat_at = nowMs;
  pushAudit(state, nowMs, "reconnect", "Base reconnected", "allowed");
  return { ok: true };
}

/** Pause the Base: no approvals or executions until resume. Pending requests cancel. */
export function pauseBase(state: BaseSessionState, nowMs: number = 0): void {
  state.paused = true;
  cancelOpenApprovals(state);
  pushAudit(
    state,
    nowMs,
    "pause",
    "Base paused; open approvals cancelled",
    "allowed",
  );
}

/** Resume a paused Base. A stopped Base cannot resume. */
export function resumeBase(
  state: BaseSessionState,
  nowMs: number = 0,
): { ok: boolean; error?: string } {
  if (isBaseSessionRevoked(state)) return fail(EXEC_ERRORS.revoked);
  if (state.stopped) return fail(EXEC_ERRORS.stopped);
  state.paused = false;
  pushAudit(state, nowMs, "resume", "Base resumed", "allowed");
  return { ok: true };
}

/** Kill switch: stop everything on this Base now. */
export function stopEverything(state: BaseSessionState, nowMs: number): void {
  state.stopped = true;
  state.paused = true;
  state.connected = false;
  const cancelled = cancelOpenApprovals(state);
  pushAudit(
    state,
    nowMs,
    "stop_everything",
    `stopped all work; ${cancelled} open approval${cancelled === 1 ? "" : "s"} cancelled`,
    "allowed",
  );
}

/** Host revoke: cut access at once, drop the link and cancel open approvals. */
export function revokeBaseSession(
  state: BaseSessionState,
  nowMs: number = 0,
): void {
  state.revoked = true;
  state.connected = false;
  cancelOpenApprovals(state);
  pushAudit(state, nowMs, "revoke", "Base revoked; access cut", "allowed");
}

/** True when a new start or approval is allowed on this Base. */
export function canStart(state: BaseSessionState): boolean {
  return (
    !state.stopped &&
    !state.paused &&
    state.connected &&
    !isBaseSessionRevoked(state)
  );
}

// ---------------------------------------------------------------------------
// startOnce: lost starts are not retried
// ---------------------------------------------------------------------------

const START_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Run `run` at most once for `key` on this session. A duplicate call with the
 * same key — while the first start is still running, after it succeeded, or
 * after it failed — returns the first outcome and never runs again. A new try
 * needs a new key.
 */
export async function startOnce<T>(
  state: BaseSessionState,
  key: string,
  run: () => Promise<T>,
  _nowMs: number = 0,
): Promise<StartOnceResult<T>> {
  if (typeof key !== "string" || !START_KEY_RE.test(key)) {
    return { ok: false, error: EXEC_ERRORS.badStartKey, reused: false };
  }
  // A duplicate call for a key that was already started (or is running)
  // returns that outcome without running again, even if the link dropped, the
  // Base paused or the user pressed Stop in the meantime. A lost start is
  // never retried.
  const existing = state.start_keys.get(key);
  if (existing) {
    // Refresh LRU order for completed keys.
    if (existing.status !== "running") {
      state.start_keys.delete(key);
      state.start_keys.set(key, existing);
    }
    if (existing.status === "running" && existing.promise) {
      const outcome = (await existing.promise) as StartOnceResult<T>;
      return { ...outcome, reused: true };
    }
    const outcome = existing.outcome as StartOnceResult<T>;
    return { ...outcome, reused: true };
  }
  if (isBaseSessionRevoked(state)) {
    pushAudit(state, _nowMs, "start", "refused: revoked", "denied");
    return { ok: false, error: EXEC_ERRORS.revoked, reused: false };
  }
  if (state.stopped)
    return { ok: false, error: EXEC_ERRORS.stopped, reused: false };
  if (state.paused)
    return { ok: false, error: EXEC_ERRORS.paused, reused: false };
  if (!state.connected) {
    return { ok: false, error: EXEC_ERRORS.notConnected, reused: false };
  }

  // Bound the memory at MAX_START_KEYS. Never evict a running start.
  while (state.start_keys.size >= MAX_START_KEYS) {
    let evicted = false;
    for (const [k, memo] of state.start_keys) {
      if (memo.status !== "running") {
        state.start_keys.delete(k);
        evicted = true;
        break;
      }
    }
    if (!evicted) break;
  }

  const memo: StartMemo = { status: "running" };
  const promise = (async (): Promise<StartOnceResult<unknown>> => {
    try {
      const value = await run();
      const outcome: StartOnceResult<unknown> = {
        ok: true,
        value,
        reused: false,
      };
      memo.status = "succeeded";
      memo.outcome = outcome;
      memo.promise = undefined;
      return outcome;
    } catch {
      const outcome: StartOnceResult<unknown> = {
        ok: false,
        error: EXEC_ERRORS.startFailed,
        reused: false,
      };
      memo.status = "failed";
      memo.outcome = outcome;
      memo.promise = undefined;
      return outcome;
    }
  })();
  memo.promise = promise;
  state.start_keys.set(key, memo);
  const outcome = (await promise) as StartOnceResult<T>;
  return outcome;
}
