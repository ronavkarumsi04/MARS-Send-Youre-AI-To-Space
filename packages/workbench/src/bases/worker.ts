/**
 * Bases worker: confined file access, hash-verified trees, snapshots and the
 * local audit log (phases B1/B2).
 *
 * Rules from BASES_PROTOCOL.md §5.1–§5.3 and ROADMAP §5:
 * - Every path is resolved against the real filesystem and must stay inside a
 *   granted folder. `..` escapes, paths outside grants, device paths and
 *   `/dev`, `/proc`, `/sys` are refused.
 * - Symlinks are refused anywhere in a Base path. This is stricter than
 *   "refuse only symlinks that resolve outside" and removes the swap-after-
 *   check risk for the common case. Only regular files and folders are used.
 * - A write needs a granted folder with mode `rw` and a policy other than
 *   `read_only`. `read_write` and `full` allow writes in `rw` folders.
 * - Secret-looking files and folders are blocked even inside a grant:
 *   `.env`, `.env.*` (except `.env.example`), `id_rsa`, `id_ed25519`, `*.pem`,
 *   `*.key`, `credentials*`, `keychain*` / `*.keychain*`, `Login Data`, and the
 *   `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker` folders.
 * - Writes are atomic (temp file in the same folder + rename). A replace with
 *   `expectedSha256` fails closed on a mismatch and changes nothing.
 * - Reads and writes are capped at 256 KiB. Binary files are refused as text
 *   but still hash-tracked for `stat`, `diff` and `treeHash`.
 * - Every allowed and denied action appends one sanitized audit entry. Entries
 *   never hold file bodies, env values, keys or tokens.
 *
 * Pure local logic with injectable clocks. No shell, no exec, no network.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import {
  type FileHandle,
  lstat,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { addAudit, isBaseActive, setPolicy } from "./pairing";
import {
  BASE_POLICY_LIST,
  type BaseAuditEntry,
  type BasePolicy,
  type GrantedFolder,
  type PairedBaseRecord,
} from "./types";

export const MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_READ_LIMIT_BYTES = MAX_FILE_BYTES;
export const MAX_LIST_ENTRIES = 1000;
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const MAX_SNAPSHOTS = 8;

// ---------------------------------------------------------------------------
// Errors (fixed messages; never echo secrets, bodies or raw paths)
// ---------------------------------------------------------------------------

export type WorkerErrorCode =
  | "invalidPath"
  | "invalidInput"
  | "invalidPolicy"
  | "revoked"
  | "outsideGrant"
  | "readOnlyFolder"
  | "policyDenied"
  | "secretFile"
  | "devicePath"
  | "symlinkDenied"
  | "notFound"
  | "notRegular"
  | "notDirectory"
  | "tooLarge"
  | "tooManyEntries"
  | "binary"
  | "conflict"
  | "writeFailed"
  | "badSnapshot";

export const WORKER_ERRORS: Record<WorkerErrorCode, string> = {
  invalidPath: "The path is not valid.",
  invalidInput: "The request is not valid.",
  invalidPolicy: "The policy is not valid.",
  revoked: "This Base was revoked. Pair it again with a new join line.",
  outsideGrant: "The path is outside the granted folders.",
  readOnlyFolder: "This folder is read-only.",
  policyDenied: "This Base policy does not allow writes.",
  secretFile: "This file looks like a secret and is blocked.",
  devicePath: "Device and system paths are not allowed.",
  symlinkDenied: "Symlinks are not allowed in Base paths.",
  notFound: "The file or folder was not found.",
  notRegular: "Only regular files and folders are allowed.",
  notDirectory: "The path is not a folder.",
  tooLarge: "The file is larger than the 256 KiB limit.",
  tooManyEntries: "The folder has more entries than the 1000 entry limit.",
  binary: "Binary files cannot be read as text.",
  conflict: "The file changed since it was read.",
  writeFailed: "The file could not be written.",
  badSnapshot: "The snapshot is not valid.",
};

export class BaseWorkerError extends Error {
  constructor(readonly code: WorkerErrorCode) {
    super(WORKER_ERRORS[code]);
    this.name = "BaseWorkerError";
  }
}

// ---------------------------------------------------------------------------
// Deny-list
// ---------------------------------------------------------------------------

const SENSITIVE_DIR_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
]);
const BLOCKED_EXACT_NAMES = new Set(["id_rsa", "id_ed25519", "login data"]);
const BLOCKED_NAME_PATTERNS: readonly RegExp[] = [
  /^credentials/i,
  /^keychain/i,
  /\.keychain/i,
  /\.pem$/i,
  /\.key$/i,
];

/** True when a file name looks like a secret and must not be served. */
export function isBlockedFileName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".env.example") return false;
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (BLOCKED_EXACT_NAMES.has(lower)) return true;
  return BLOCKED_NAME_PATTERNS.some((pattern) => pattern.test(lower));
}

function isBlockedComponent(name: string): boolean {
  return SENSITIVE_DIR_NAMES.has(name.toLowerCase()) || isBlockedFileName(name);
}

function isSecretRelativePath(relPath: string): boolean {
  const parts = relPath.split(sep).filter((part) => part !== "");
  if (parts.length === 0) return false;
  for (let index = 0; index < parts.length - 1; index++) {
    if (isBlockedComponent(parts[index] ?? "")) return true;
  }
  return isBlockedFileName(parts[parts.length - 1] ?? "");
}

const DEVICE_PREFIXES = ["/dev", "/proc", "/sys"] as const;

function isDevicePath(pathValue: string): boolean {
  if (/^\\\\[.?]\\/.test(pathValue)) return true;
  const normalized = resolve(pathValue);
  return DEVICE_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

function isInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

// ---------------------------------------------------------------------------
// Path confinement
// ---------------------------------------------------------------------------

export interface ConfinedPath {
  ok: true;
  /** Canonical absolute path inside the granted folder. */
  absPath: string;
  folder: GrantedFolder;
  /** Path relative to the granted folder root ("" for the root itself). */
  relativePath: string;
}

export interface ConfinedPathFailure {
  ok: false;
  error: string;
  code: WorkerErrorCode;
}

export type ConfinedPathResult = ConfinedPath | ConfinedPathFailure;

function confineFailure(code: WorkerErrorCode): ConfinedPathFailure {
  return { ok: false, error: WORKER_ERRORS[code], code };
}

async function lstatOrNull(pathValue: string): Promise<Stats | null> {
  try {
    return await lstat(pathValue);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Check that `requestedPath` is safe and inside one of `folders`.
 *
 * - The path must be absolute, free of NUL bytes, and not under /dev, /proc
 *   or /sys.
 * - Secret-looking relative components are refused with `secretFile`.
 * - Every existing component is lstat-checked; a symlink anywhere fails with
 *   `symlinkDenied`. A missing final component is allowed only when its parent
 *   folder exists (for writes creating new files).
 * - For `mode: "write"`, `policy` (when given) must not be `read_only` and the
 *   granted folder must have mode `rw`.
 *
 * The result never echoes the requested path or raw filesystem errors.
 */
export async function checkConfinedPath(
  folders: readonly GrantedFolder[],
  requestedPath: string,
  mode: "read" | "write",
  policy?: BasePolicy,
): Promise<ConfinedPathResult> {
  if (mode !== "read" && mode !== "write")
    return confineFailure("invalidInput");
  if (policy !== undefined && !BASE_POLICY_LIST.includes(policy)) {
    return confineFailure("invalidPolicy");
  }
  if (
    typeof requestedPath !== "string" ||
    requestedPath.length === 0 ||
    requestedPath.length > 4096 ||
    requestedPath.includes("\0") ||
    !isAbsolute(requestedPath)
  ) {
    return confineFailure("invalidPath");
  }
  const resolved = resolve(requestedPath);
  if (isDevicePath(resolved)) return confineFailure("devicePath");

  for (const folder of folders) {
    if (!folder || !isAbsolute(folder.path)) continue;
    const lexicalRoot = resolve(folder.path);
    if (!isInside(lexicalRoot, resolved)) continue;

    const rel = relative(lexicalRoot, resolved);
    if (rel !== "" && isSecretRelativePath(rel)) {
      return confineFailure("secretFile");
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(folder.path);
    } catch {
      continue;
    }
    const rootStat = await lstatOrNull(canonicalRoot);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      continue;
    }

    const segments = rel === "" ? [] : rel.split(sep);
    let current = canonicalRoot;
    let targetExists = true;
    for (let index = 0; index < segments.length; index++) {
      current = join(current, segments[index] ?? "");
      const stats = await lstatOrNull(current);
      if (!stats) {
        if (index < segments.length - 1) return confineFailure("notFound");
        targetExists = false;
        break;
      }
      if (stats.isSymbolicLink()) return confineFailure("symlinkDenied");
      if (index < segments.length - 1 && !stats.isDirectory()) {
        return confineFailure("notFound");
      }
    }

    // Defense in depth: the real target (or its existing parent) must still be
    // inside the canonical granted root.
    try {
      const real = await realpath(targetExists ? current : dirname(current));
      if (!isInside(canonicalRoot, real)) {
        return confineFailure("symlinkDenied");
      }
    } catch {
      return confineFailure("notFound");
    }

    if (mode === "write") {
      if (policy === "read_only") return confineFailure("policyDenied");
      if (folder.mode !== "rw") return confineFailure("readOnlyFolder");
    }

    return { ok: true, absPath: current, folder, relativePath: rel };
  }

  return confineFailure("outsideGrant");
}

// ---------------------------------------------------------------------------
// Small fs helpers
// ---------------------------------------------------------------------------

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function hashFile(absPath: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(absPath, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return hash.digest("hex");
}

async function atomicWrite(absPath: string, data: Buffer): Promise<void> {
  const dir = dirname(absPath);
  const temp = join(dir, `.mars-tmp-${randomBytes(8).toString("hex")}`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(data);
    await handle.sync().catch(() => {});
    await handle.close();
    handle = undefined;
    await rename(temp, absPath);
  } catch {
    if (handle) await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw new BaseWorkerError("writeFailed");
  }
}

function hashTreeFrom(files: Map<string, string>): string {
  const hash = createHash("sha256");
  const keys = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    hash.update(`${key}:${files.get(key)}\n`);
  }
  return hash.digest("hex");
}

function sanitizeDetail(text: string): string {
  const out = Array.from(text)
    .map((char) => {
      const code = char.charCodeAt(0);
      return code < 0x20 || code === 0x7f ? " " : char;
    })
    .join("");
  return out.slice(0, 120);
}

function shortRel(folder: GrantedFolder, absPath: string): string {
  const rel = relative(resolve(folder.path), absPath);
  if (rel === "") return ".";
  return rel.split(sep).join("/");
}

// ---------------------------------------------------------------------------
// BaseWorkspace
// ---------------------------------------------------------------------------

export interface BaseWorkspaceOptions {
  baseId: string;
  folders: GrantedFolder[];
  policy: BasePolicy;
  now?: () => string;
  /** When given, base id, folders, policy and revocation come from the record. */
  record?: PairedBaseRecord;
}

export interface BaseListEntry {
  name: string;
  kind: "file" | "dir";
  size: number | null;
}

export interface BaseReadResult {
  path: string;
  text: string;
  sha256: string;
  bytes: number;
}

export interface BaseWriteResult {
  path: string;
  sha256: string;
  bytes: number;
  changed: boolean;
}

export interface BaseWriteOptions {
  expectedSha256?: string;
}

export interface BaseReadOptions {
  maxBytes?: number;
}

export interface BaseStatResult {
  path: string;
  kind: "file" | "dir";
  size: number;
  sha256: string | null;
}

export type BaseDiffStatus = "added" | "modified" | "deleted";

export interface BaseDiffFile {
  path: string;
  status: BaseDiffStatus;
  beforeSha256: string | null;
  afterSha256: string | null;
}

export interface BaseDiffResult {
  files: BaseDiffFile[];
}

export interface BaseSnapshot {
  id: string;
  createdAt: string;
  fileCount: number;
  treeHash: string;
}

export interface BaseRestoreResult {
  restored: number;
  deleted: number;
  treeHash: string;
}

interface StoredSnapshot {
  createdAt: string;
  files: Map<string, Buffer>;
}

/**
 * One Base workspace: the granted folders, the active policy, a hash-verified
 * view of regular files, in-memory checkpoints and the local audit log.
 *
 * `diff()` compares against the workspace state when this object was created
 * (the baseline scan starts in the constructor). Methods throw
 * `BaseWorkerError` with fixed messages on failure and record the denial in the
 * audit log.
 */
export class BaseWorkspace {
  readonly baseId: string;
  private readonly folders: GrantedFolder[];
  private policy: BasePolicy;
  private readonly now: () => string;
  private readonly record?: PairedBaseRecord;
  /** Revocation state at construction; live records are re-checked on every call. */
  private readonly revokedAtStart: boolean;
  private readonly audit: BaseAuditEntry[] = [];
  private readonly snapshots = new Map<string, StoredSnapshot>();
  private readonly baselinePromise: Promise<Map<string, string>>;

  constructor(options: BaseWorkspaceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    if (options.record) {
      this.record = options.record;
      this.baseId = options.record.base_id;
      this.folders = options.record.folders.map((folder) => ({ ...folder }));
      this.policy = options.record.policy;
      this.revokedAtStart = !isBaseActive(options.record);
    } else {
      this.baseId = options.baseId;
      this.folders = options.folders.map((folder) => ({ ...folder }));
      this.policy = options.policy;
      this.revokedAtStart = false;
    }
    if (!BASE_POLICY_LIST.includes(this.policy)) {
      throw new BaseWorkerError("invalidPolicy");
    }
    // Start the baseline scan now so the first diff is against creation time.
    this.baselinePromise = this.scanFiles();
  }

  get currentPolicy(): BasePolicy {
    return this.policy;
  }

  get currentFolders(): GrantedFolder[] {
    return this.folders.map((folder) => ({ ...folder }));
  }

  get isRevoked(): boolean {
    return (
      this.revokedAtStart ||
      (this.record !== undefined && !isBaseActive(this.record))
    );
  }

  private assertActive(action: string): void {
    if (this.isRevoked) {
      this.fail("revoked", action, "revoked base");
    }
  }

  private auditEntry(
    action: string,
    detail: string,
    outcome: "allowed" | "denied",
  ): void {
    const entry: BaseAuditEntry = {
      at: this.now(),
      action,
      detail: sanitizeDetail(detail),
      outcome,
    };
    try {
      addAudit(this.audit, entry);
    } catch {
      // The detail looked like a key/token or was too long. Keep the fact of
      // the action, but never keep the unsafe detail.
      try {
        addAudit(this.audit, { ...entry, detail: "details withheld" });
      } catch {
        // Nothing more can be recorded safely.
      }
    }
  }

  private fail(code: WorkerErrorCode, action: string, detail?: string): never {
    this.auditEntry(action, detail ?? WORKER_ERRORS[code], "denied");
    throw new BaseWorkerError(code);
  }

  async auditLog(): Promise<BaseAuditEntry[]> {
    return this.audit.map((entry) => ({ ...entry }));
  }

  // -------------------------------------------------------------------------
  // Tree scan
  // -------------------------------------------------------------------------

  private async scanFiles(): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    for (const folder of this.folders) {
      if (!isAbsolute(folder.path)) continue;
      let root: string;
      try {
        root = await realpath(folder.path);
      } catch {
        continue;
      }
      try {
        const stats = await lstat(root);
        if (!stats.isDirectory()) continue;
        await this.walk(root, files, 0);
      } catch {
        // Unreadable folder: it contributes no files to the tree.
      }
    }
    return files;
  }

  private async walk(
    dir: string,
    files: Map<string, string>,
    depth: number,
  ): Promise<void> {
    if (depth > 32) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".mars-tmp-")) continue;
      if (entry.isSymbolicLink()) continue;
      const absPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (isBlockedComponent(entry.name)) continue;
        await this.walk(absPath, files, depth + 1);
      } else if (entry.isFile()) {
        if (isBlockedFileName(entry.name)) continue;
        try {
          files.set(absPath, await hashFile(absPath));
        } catch {
          // The file vanished or is unreadable: skip it.
        }
      }
    }
  }

  private async ensureBaseline(): Promise<Map<string, string>> {
    return this.baselinePromise;
  }

  // -------------------------------------------------------------------------
  // Operations
  // -------------------------------------------------------------------------

  async read(
    pathValue: string,
    options?: BaseReadOptions,
  ): Promise<BaseReadResult> {
    this.assertActive("fs_read");
    const requested = options?.maxBytes;
    if (
      requested !== undefined &&
      (!Number.isFinite(requested) || requested <= 0)
    ) {
      this.fail("invalidInput", "fs_read", "invalid read limit");
    }
    const limit = Math.min(
      Math.floor(requested ?? DEFAULT_READ_LIMIT_BYTES),
      MAX_FILE_BYTES,
    );
    const confined = await checkConfinedPath(
      this.folders,
      pathValue,
      "read",
      this.policy,
    );
    if (!confined.ok) {
      this.fail(confined.code, "fs_read", `blocked: ${confined.code}`);
    }
    const rel = shortRel(confined.folder, confined.absPath);
    let stats: Stats | null;
    try {
      stats = await lstatOrNull(confined.absPath);
    } catch {
      this.fail("notFound", "fs_read", `unreadable: ${rel}`);
    }
    if (!stats) this.fail("notFound", "fs_read", `missing: ${rel}`);
    if (stats.isSymbolicLink()) {
      this.fail("symlinkDenied", "fs_read", "blocked: symlinkDenied");
    }
    if (!stats.isFile()) {
      this.fail("notRegular", "fs_read", `not a file: ${rel}`);
    }
    if (stats.size > limit) {
      this.fail("tooLarge", "fs_read", `over limit: ${rel}`);
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(confined.absPath);
    } catch {
      this.fail("notFound", "fs_read", `unreadable: ${rel}`);
    }
    if (bytes.length > limit) {
      this.fail("tooLarge", "fs_read", `over limit: ${rel}`);
    }
    if (bytes.includes(0)) {
      this.fail("binary", "fs_read", `binary: ${rel}`);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      this.fail("binary", "fs_read", `binary: ${rel}`);
    }
    const digest = sha256Hex(bytes);
    this.auditEntry("fs_read", `${rel} (${bytes.length} bytes)`, "allowed");
    return {
      path: confined.absPath,
      text,
      sha256: digest,
      bytes: bytes.length,
    };
  }

  async write(
    pathValue: string,
    text: string,
    options?: BaseWriteOptions,
  ): Promise<BaseWriteResult> {
    this.assertActive("fs_write");
    if (typeof text !== "string") {
      this.fail("invalidInput", "fs_write", "content must be text");
    }
    if (
      options?.expectedSha256 !== undefined &&
      typeof options.expectedSha256 !== "string"
    ) {
      this.fail("invalidInput", "fs_write", "bad expected hash");
    }
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > MAX_FILE_BYTES) {
      this.fail("tooLarge", "fs_write", "file over 256 KiB");
    }
    const confined = await checkConfinedPath(
      this.folders,
      pathValue,
      "write",
      this.policy,
    );
    if (!confined.ok) {
      this.fail(confined.code, "fs_write", `blocked: ${confined.code}`);
    }
    const rel = shortRel(confined.folder, confined.absPath);
    let stats: Stats | null;
    try {
      stats = await lstatOrNull(confined.absPath);
    } catch {
      this.fail("notFound", "fs_write", `unreadable parent: ${rel}`);
    }
    let before: string | null = null;
    if (stats) {
      if (stats.isSymbolicLink()) {
        this.fail("symlinkDenied", "fs_write", "blocked: symlinkDenied");
      }
      if (!stats.isFile()) {
        this.fail("notRegular", "fs_write", `not a file: ${rel}`);
      }
      try {
        before = await hashFile(confined.absPath);
      } catch {
        this.fail("notFound", "fs_write", `unreadable: ${rel}`);
      }
    }
    if (
      options?.expectedSha256 !== undefined &&
      before !== options.expectedSha256
    ) {
      this.fail("conflict", "fs_write", `expected hash mismatch: ${rel}`);
    }
    const after = sha256Hex(bytes);
    await this.ensureBaseline();
    if (stats && before === after) {
      this.auditEntry("fs_write", `${rel} unchanged`, "allowed");
      return {
        path: confined.absPath,
        sha256: after,
        bytes: bytes.length,
        changed: false,
      };
    }
    try {
      await atomicWrite(confined.absPath, bytes);
    } catch (error) {
      const code =
        error instanceof BaseWorkerError ? error.code : "writeFailed";
      this.fail(code, "fs_write", `write failed: ${rel}`);
    }
    this.auditEntry("fs_write", `${rel} (${bytes.length} bytes)`, "allowed");
    return {
      path: confined.absPath,
      sha256: after,
      bytes: bytes.length,
      changed: true,
    };
  }

  async stat(pathValue: string): Promise<BaseStatResult> {
    this.assertActive("fs_stat");
    const confined = await checkConfinedPath(
      this.folders,
      pathValue,
      "read",
      this.policy,
    );
    if (!confined.ok) {
      this.fail(confined.code, "fs_stat", `blocked: ${confined.code}`);
    }
    const rel = shortRel(confined.folder, confined.absPath);
    let stats: Stats | null;
    try {
      stats = await lstatOrNull(confined.absPath);
    } catch {
      this.fail("notFound", "fs_stat", `unreadable: ${rel}`);
    }
    if (!stats) this.fail("notFound", "fs_stat", `missing: ${rel}`);
    if (stats.isSymbolicLink()) {
      this.fail("symlinkDenied", "fs_stat", "blocked: symlinkDenied");
    }
    if (stats.isDirectory()) {
      this.auditEntry("fs_stat", `${rel}/`, "allowed");
      return {
        path: confined.absPath,
        kind: "dir",
        size: stats.size,
        sha256: null,
      };
    }
    if (!stats.isFile()) {
      this.fail("notRegular", "fs_stat", `not regular: ${rel}`);
    }
    let digest: string;
    try {
      digest = await hashFile(confined.absPath);
    } catch {
      this.fail("notFound", "fs_stat", `unreadable: ${rel}`);
    }
    this.auditEntry("fs_stat", `${rel} (${stats.size} bytes)`, "allowed");
    return {
      path: confined.absPath,
      kind: "file",
      size: stats.size,
      sha256: digest,
    };
  }

  async list(dirPath: string): Promise<BaseListEntry[]> {
    this.assertActive("fs_list");
    const confined = await checkConfinedPath(
      this.folders,
      dirPath,
      "read",
      this.policy,
    );
    if (!confined.ok) {
      this.fail(confined.code, "fs_list", `blocked: ${confined.code}`);
    }
    const rel = shortRel(confined.folder, confined.absPath);
    let stats: Stats | null;
    try {
      stats = await lstatOrNull(confined.absPath);
    } catch {
      this.fail("notFound", "fs_list", `unreadable: ${rel}`);
    }
    if (!stats) this.fail("notFound", "fs_list", `missing: ${rel}`);
    if (!stats.isDirectory()) {
      this.fail("notDirectory", "fs_list", `not a folder: ${rel}`);
    }
    let entries: Dirent[];
    try {
      entries = await readdir(confined.absPath, { withFileTypes: true });
    } catch {
      this.fail("notFound", "fs_list", `unreadable: ${rel}`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const listed: BaseListEntry[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".mars-tmp-")) continue;
      if (entry.isSymbolicLink()) continue;
      if (isBlockedComponent(entry.name)) continue;
      if (entry.isDirectory()) {
        listed.push({ name: entry.name, kind: "dir", size: null });
      } else if (entry.isFile()) {
        let size: number | null = null;
        try {
          const child = await lstat(join(confined.absPath, entry.name));
          size = child.size;
        } catch {
          continue;
        }
        listed.push({ name: entry.name, kind: "file", size });
      }
    }
    if (listed.length > MAX_LIST_ENTRIES) {
      this.fail("tooManyEntries", "fs_list", `over 1000 entries: ${rel}`);
    }
    this.auditEntry("fs_list", `${rel}/ (${listed.length} entries)`, "allowed");
    return listed;
  }

  async diff(): Promise<BaseDiffResult> {
    this.assertActive("fs_diff");
    const baseline = await this.ensureBaseline();
    const current = await this.scanFiles();
    const names = new Set<string>([...baseline.keys(), ...current.keys()]);
    const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const files: BaseDiffFile[] = [];
    for (const name of sorted) {
      const beforeSha256 = baseline.get(name) ?? null;
      const afterSha256 = current.get(name) ?? null;
      let status: BaseDiffStatus;
      if (beforeSha256 === null) status = "added";
      else if (afterSha256 === null) status = "deleted";
      else if (beforeSha256 !== afterSha256) status = "modified";
      else continue;
      files.push({ path: name, status, beforeSha256, afterSha256 });
    }
    this.auditEntry("fs_diff", `${files.length} changed files`, "allowed");
    return { files };
  }

  async treeHash(): Promise<string> {
    this.assertActive("fs_tree");
    const files = await this.scanFiles();
    return hashTreeFrom(files);
  }

  async snapshot(): Promise<BaseSnapshot> {
    this.assertActive("fs_snapshot");
    const current = await this.scanFiles();
    const files = new Map<string, Buffer>();
    let total = 0;
    for (const absPath of current.keys()) {
      let data: Buffer;
      try {
        data = await readFile(absPath);
      } catch {
        this.fail("notFound", "fs_snapshot", "file vanished during snapshot");
      }
      total += data.length;
      if (total > MAX_SNAPSHOT_BYTES) {
        this.fail("tooLarge", "fs_snapshot", "snapshot over 16 MiB");
      }
      files.set(absPath, data);
    }
    const id = randomBytes(12).toString("hex");
    const createdAt = this.now();
    this.snapshots.set(id, { createdAt, files });
    while (this.snapshots.size > MAX_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) break;
      this.snapshots.delete(oldest);
    }
    this.auditEntry("fs_snapshot", `${files.size} files`, "allowed");
    return {
      id,
      createdAt,
      fileCount: files.size,
      treeHash: hashTreeFrom(current),
    };
  }

  async restore(snapshotId: string): Promise<BaseRestoreResult> {
    this.assertActive("fs_restore");
    const stored =
      typeof snapshotId === "string"
        ? this.snapshots.get(snapshotId)
        : undefined;
    if (!stored) {
      this.fail("badSnapshot", "fs_restore", "unknown snapshot");
    }
    if (this.policy === "read_only") {
      this.fail("policyDenied", "fs_restore", "restore under read-only policy");
    }
    await this.ensureBaseline();

    const current = await this.scanFiles();
    let deleted = 0;
    for (const absPath of current.keys()) {
      if (stored.files.has(absPath)) continue;
      const confined = await checkConfinedPath(
        this.folders,
        absPath,
        "write",
        this.policy,
      );
      if (!confined.ok) {
        this.fail(confined.code, "fs_restore", `blocked: ${confined.code}`);
      }
      try {
        await unlink(confined.absPath);
        deleted++;
      } catch {
        this.fail("writeFailed", "fs_restore", "could not remove added file");
      }
    }

    let restored = 0;
    for (const [absPath, data] of stored.files) {
      const confined = await checkConfinedPath(
        this.folders,
        absPath,
        "write",
        this.policy,
      );
      if (!confined.ok) {
        this.fail(confined.code, "fs_restore", `blocked: ${confined.code}`);
      }
      try {
        await atomicWrite(confined.absPath, data);
        restored++;
      } catch (error) {
        const code =
          error instanceof BaseWorkerError ? error.code : "writeFailed";
        this.fail(code, "fs_restore", "could not write restored file");
      }
    }

    const treeHash = await this.treeHash();
    this.auditEntry(
      "fs_restore",
      `${restored} restored, ${deleted} removed`,
      "allowed",
    );
    return { restored, deleted, treeHash };
  }

  /** Change the policy. Tightening to `read_only` blocks writes at once. */
  applyPolicy(policy: BasePolicy): void {
    this.assertActive("policy_change");
    if (!BASE_POLICY_LIST.includes(policy)) {
      this.auditEntry("policy_change", "invalid policy", "denied");
      throw new BaseWorkerError("invalidPolicy");
    }
    this.policy = policy;
    if (this.record) {
      setPolicy(this.record, policy);
    }
    this.auditEntry("policy_change", `policy ${policy}`, "allowed");
  }
}
