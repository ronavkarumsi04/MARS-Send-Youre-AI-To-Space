/**
 * Bases pairing (B1): join line, one-time join key, host identity pin, safety
 * phrase, folder consent, policies, audit helpers and session sealing.
 *
 * Pure protocol and crypto logic with injectable clocks. No sockets live here.
 *
 * Crypto design (one clear choice):
 * - Identity keys are Ed25519 (host and desktop). The pin is the first 128 bits
 *   of SHA-256 over the host's Ed25519 public key in DER/SPKI form.
 * - Key agreement is X25519: the host has a long-lived X25519 agreement key, and
 *   the desktop makes a fresh ephemeral X25519 key for each pairing. The shared
 *   secret is X25519(desktop ephemeral, host agreement).
 * - The host signs the whole pairing transcript with its Ed25519 identity key.
 *   The desktop checks the pin (and optional stored host key) BEFORE it reveals
 *   the join key, then checks the signature and the safety phrase.
 * - The safety phrase follows BASES_PROTOCOL.md §2.3: HKDF-SHA256 over the join
 *   key and both agreement public keys. The session key is HKDF-SHA256 over the
 *   X25519 shared secret, bound to the session id and Base id.
 * - Session frames use AES-256-GCM with a random 96-bit nonce and AAD that
 *   carries the session id.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { homedir } from "node:os";
import { posix } from "node:path";
import type {
  BaseAuditEntry,
  BasePolicy,
  GrantedFolder,
  PairedBaseRecord,
} from "./types";
import { BASE_POLICY_LIST } from "./types";
import { safetyPhrase } from "./wordlist";

export const JOIN_KEY_PREFIX = "mars-join-";
export const JOIN_KEY_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_HOST_PORT = 7443;
export const SAFETY_SALT = "mars-base-safety-v1";
export const PROTO_VERSION = 1;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
// 160 bits = 20 random bytes = 32 base32 chars = 8 groups of 4.
const JOIN_KEY_RE =
  /^mars-join-([a-z2-7]{4})-([a-z2-7]{4})-([a-z2-7]{4})-([a-z2-7]{4})-([a-z2-7]{4})-([a-z2-7]{4})-([a-z2-7]{4})-([a-z2-7]{4})$/;
const PIN_RE = /^[0-9a-f]{4}(?:-[0-9a-f]{4}){7}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const HOST_PORT_RE =
  /^(?:(\[[0-9a-fA-F:.]+\])|([A-Za-z0-9](?:[A-Za-z0-9.-]{0,250}[A-Za-z0-9])?)):(\d{1,5})$/;
const BASE_ID_RE = /^[A-Za-z0-9_-]{3,48}$/;
const BASE_NAME_RE = /^[A-Za-z0-9 ._-]{1,48}$/;

// ---------------------------------------------------------------------------
// Errors (fixed messages; never echo secrets or raw input)
// ---------------------------------------------------------------------------

export type PairingErrorCode =
  | "bad_join_line"
  | "invalid_pin"
  | "host_pin_mismatch"
  | "host_key_changed"
  | "join_key_invalid"
  | "join_key_unknown"
  | "join_key_used"
  | "join_key_expired"
  | "invalid_request"
  | "invalid_key"
  | "bad_signature"
  | "safety_phrase_mismatch"
  | "invalid_ttl"
  | "invalid_folder"
  | "invalid_policy"
  | "revoked"
  | "audit_secret"
  | "bad_ciphertext";

export const PAIRING_ERROR_MESSAGES: Record<PairingErrorCode, string> = {
  bad_join_line: "The join line is not valid.",
  invalid_pin: "The pin is not valid.",
  host_pin_mismatch: "Host key does not match the pin. Nothing was shared.",
  host_key_changed: "Host key changed. Pair this Base again.",
  join_key_invalid: "The join key is not valid.",
  join_key_unknown: "The join key is unknown or was cancelled.",
  join_key_used: "This join key was already used.",
  join_key_expired: "This join key has expired.",
  invalid_request: "The pairing request is not valid.",
  invalid_key: "A key is not valid.",
  bad_signature: "The host signature does not match the pinned key.",
  safety_phrase_mismatch:
    "The safety phrases do not match. Stop and revoke the Base on the desktop.",
  invalid_ttl: "The join key lifetime is not valid.",
  invalid_folder: "The folder grant is not valid.",
  invalid_policy: "The policy is not valid.",
  revoked: "This Base was revoked. Pair it again with a new join line.",
  audit_secret: "An audit entry must not contain secret material.",
  bad_ciphertext: "The sealed frame is not valid.",
};

export class BasePairingError extends Error {
  constructor(readonly code: PairingErrorCode) {
    super(PAIRING_ERROR_MESSAGES[code]);
    this.name = "BasePairingError";
  }
}

function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

// ---------------------------------------------------------------------------
// Base32 join key: 20 random bytes = 160 bits = 32 chars in 8 groups of 4
// ---------------------------------------------------------------------------

function isCanonicalJoinKey(key: string): boolean {
  if (!JOIN_KEY_RE.test(key)) return false;
  try {
    return encodeJoinKey(decodeJoinKey(key)) === key;
  } catch {
    return false;
  }
}

function decodeJoinKey(key: string): Buffer {
  const match = JOIN_KEY_RE.exec(key);
  if (!match) throw new BasePairingError("join_key_invalid");
  const chars = match.slice(1).join("");
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of chars) {
    const value = BASE32.indexOf(ch);
    if (value < 0) throw new BasePairingError("join_key_invalid");
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  // 32 chars carry exactly 160 bits, so no leftover bits are allowed.
  if (bits !== 0) throw new BasePairingError("join_key_invalid");
  const out = Buffer.from(bytes);
  if (out.length !== 20) throw new BasePairingError("join_key_invalid");
  return out;
}

/** Encode exactly 20 random bytes as `mars-join-xxxx-xxxx-xxxx-xxxx-xxxx`. */
export function encodeJoinKey(bytes: Uint8Array): string {
  if (bytes.length !== 20) {
    throw new BasePairingError("join_key_invalid");
  }
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  if (out.length !== 32) throw new BasePairingError("join_key_invalid");
  const groups = out.match(/.{4}/g) ?? [];
  return `${JOIN_KEY_PREFIX}${groups.join("-")}`;
}

/** Make a new 160-bit one-time join key from the CSPRNG. */
export function generateJoinKey(): { key: string } {
  return { key: encodeJoinKey(randomBytes(20)) };
}

/** True when `key` is a well-formed, canonical join key. */
export function isJoinKey(key: string): boolean {
  return typeof key === "string" && isCanonicalJoinKey(key);
}

function assertJoinKey(key: string): void {
  if (!isJoinKey(key)) throw new BasePairingError("join_key_invalid");
}

/** SHA-256 of the join key text, hex. This is all the host stores. */
export function hashJoinKey(key: string): string {
  assertJoinKey(key);
  return createHash("sha256").update(key, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Host pins and key pairs
// ---------------------------------------------------------------------------

function formatPin(hex32: string): string {
  return (hex32.match(/.{4}/g) ?? []).join("-");
}

function isPin(pin: string): boolean {
  return typeof pin === "string" && PIN_RE.test(pin);
}

function pinToHex(pin: string): string {
  if (!isPin(pin)) throw new BasePairingError("invalid_pin");
  return pin.replace(/-/g, "");
}

/** Key bytes from SPKI DER base64url; checks the 12-byte algorithm prefix. */
function spkiKeyBytes(publicKey: string, prefix: Buffer): Buffer {
  let der: Buffer;
  try {
    der = Buffer.from(publicKey, "base64url");
  } catch {
    throw new BasePairingError("invalid_key");
  }
  if (der.length !== 44 || !der.subarray(0, 12).equals(prefix)) {
    throw new BasePairingError("invalid_key");
  }
  return der.subarray(12);
}

function ed25519PublicKey(publicKey: string): KeyObject {
  spkiKeyBytes(publicKey, ED25519_SPKI_PREFIX);
  try {
    return createPublicKey({
      key: Buffer.from(publicKey, "base64url"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new BasePairingError("invalid_key");
  }
}

function ed25519PrivateKey(privateKey: string): KeyObject {
  try {
    const key = createPrivateKey({
      key: Buffer.from(privateKey, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("type");
    return key;
  } catch {
    throw new BasePairingError("invalid_key");
  }
}

function x25519PublicKey(publicKey: string): KeyObject {
  spkiKeyBytes(publicKey, X25519_SPKI_PREFIX);
  try {
    return createPublicKey({
      key: Buffer.from(publicKey, "base64url"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new BasePairingError("invalid_key");
  }
}

function x25519PrivateKey(privateKey: string): KeyObject {
  try {
    const key = createPrivateKey({
      key: Buffer.from(privateKey, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    if (key.asymmetricKeyType !== "x25519") throw new Error("type");
    return key;
  } catch {
    throw new BasePairingError("invalid_key");
  }
}

function exportKey(key: KeyObject, type: "spki" | "pkcs8"): string {
  return Buffer.from(key.export({ type, format: "der" }) as Buffer).toString(
    "base64url",
  );
}

export interface DesktopIdentity {
  /** Ed25519 identity public key, SPKI DER base64url. */
  publicKey: string;
  /** Ed25519 identity private key, PKCS8 DER base64url. Never log this. */
  privateKey: string;
}

export interface AgreementKeyPair {
  /** X25519 public key, SPKI DER base64url. */
  publicKey: string;
  /** X25519 private key, PKCS8 DER base64url. Never log this. */
  privateKey: string;
}

export interface HostIdentity {
  /** Ed25519 identity public key, SPKI DER base64url. */
  publicKey: string;
  /** Ed25519 identity private key, PKCS8 DER base64url. Never log this. */
  privateKey: string;
  /** X25519 long-term agreement public key, SPKI DER base64url. */
  agreementPublicKey: string;
  /** X25519 long-term agreement private key, PKCS8 DER base64url. */
  agreementPrivateKey: string;
  /** First 128 bits of SHA-256 over the Ed25519 SPKI key, 8 groups of 4 hex. */
  pin: string;
}

/** First 128 bits of SHA-256 over an Ed25519 SPKI public key, as 8x4 hex. */
export function hostPin(publicKey: string): string {
  const raw = spkiKeyBytes(publicKey, ED25519_SPKI_PREFIX);
  const digest = createHash("sha256")
    .update(Buffer.concat([ED25519_SPKI_PREFIX, raw]))
    .digest();
  return formatPin(digest.subarray(0, 16).toString("hex"));
}

/** Constant-time pin check. False for any malformed pin or key. */
export function verifyHostPin(publicKey: string, pin: string): boolean {
  if (!isPin(pin)) return false;
  try {
    return safeEqualText(hostPin(publicKey), pin);
  } catch {
    return false;
  }
}

/** Make a new host identity: Ed25519 identity key, X25519 agreement key, pin. */
export function generateHostIdentity(): HostIdentity {
  const id = generateKeyPairSync("ed25519");
  const ag = generateKeyPairSync("x25519");
  const publicKey = exportKey(id.publicKey, "spki");
  return {
    publicKey,
    privateKey: exportKey(id.privateKey, "pkcs8"),
    agreementPublicKey: exportKey(ag.publicKey, "spki"),
    agreementPrivateKey: exportKey(ag.privateKey, "pkcs8"),
    pin: hostPin(publicKey),
  };
}

/** Make a new desktop identity (Ed25519). The desktop rotates it per pairing. */
export function generateDesktopIdentity(): DesktopIdentity {
  const id = generateKeyPairSync("ed25519");
  return {
    publicKey: exportKey(id.publicKey, "spki"),
    privateKey: exportKey(id.privateKey, "pkcs8"),
  };
}

/** Make a fresh X25519 ephemeral key pair for one pairing or session. */
export function generateAgreementKeyPair(): AgreementKeyPair {
  const ag = generateKeyPairSync("x25519");
  return {
    publicKey: exportKey(ag.publicKey, "spki"),
    privateKey: exportKey(ag.privateKey, "pkcs8"),
  };
}

function agreementSecret(privateKey: string, publicKey: string): Buffer {
  return diffieHellman({
    privateKey: x25519PrivateKey(privateKey),
    publicKey: x25519PublicKey(publicKey),
  });
}

// ---------------------------------------------------------------------------
// Join line: command text, host, port, pin
// ---------------------------------------------------------------------------

export interface ParsedJoinLine {
  key: string;
  /** Host name or address without the port (IPv6 stays bracketed). */
  host: string;
  port: number;
  /** `host:port` as shown in the line. */
  hostPort: string;
  pin: string;
}

function parseHostPort(value: string): { host: string; port: number } {
  const match = HOST_PORT_RE.exec(value);
  if (!match) throw new BasePairingError("bad_join_line");
  const host = match[1] ?? match[2];
  const port = Number(match[3]);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BasePairingError("bad_join_line");
  }
  return { host, port };
}

/**
 * Strictly parse `mars worker start <join key> --host <host:port> --pin <pin>`.
 * Order of `--host` and `--pin` may change; every other token is rejected.
 */
export function parseJoinKey(line: string): ParsedJoinLine {
  if (typeof line !== "string") throw new BasePairingError("bad_join_line");
  const tokens = line.trim().split(/\s+/);
  if (
    tokens.length < 8 ||
    tokens[0] !== "mars" ||
    tokens[1] !== "worker" ||
    tokens[2] !== "start"
  ) {
    throw new BasePairingError("bad_join_line");
  }
  const key = tokens[3] ?? "";
  if (!isJoinKey(key)) throw new BasePairingError("bad_join_line");
  let host: string | undefined;
  let pin: string | undefined;
  for (let i = 4; i < tokens.length; i += 2) {
    const flag = tokens[i];
    const value = tokens[i + 1];
    if (value === undefined) throw new BasePairingError("bad_join_line");
    if (flag === "--host" && host === undefined) host = value;
    else if (flag === "--pin" && pin === undefined) pin = value;
    else throw new BasePairingError("bad_join_line");
  }
  if (!host || !pin || !isPin(pin) || !verifyPinFormat(pin)) {
    throw new BasePairingError("bad_join_line");
  }
  const hp = parseHostPort(host);
  return {
    key,
    host: hp.host,
    port: hp.port,
    hostPort: `${hp.host}:${hp.port}`,
    pin,
  };
}

function verifyPinFormat(pin: string): boolean {
  try {
    pinToHex(pin);
    return true;
  } catch {
    return false;
  }
}

/** Build the full one-line join command. Port defaults to 7443. */
export function buildJoinCommand(input: {
  key: string;
  host: string;
  pin: string;
}): string {
  if (!isJoinKey(input.key) || !isPin(input.pin)) {
    throw new BasePairingError("bad_join_line");
  }
  const host = input.host.trim();
  let hostPort: string;
  if (host.startsWith("[") && host.endsWith("]")) {
    hostPort = `${host}:${DEFAULT_HOST_PORT}`;
  } else if (host.includes(":")) {
    hostPort = host;
  } else {
    hostPort = `${host}:${DEFAULT_HOST_PORT}`;
  }
  parseHostPort(hostPort);
  return `mars worker start ${input.key} --host ${hostPort} --pin ${input.pin}`;
}

// ---------------------------------------------------------------------------
// Join key store (host side): stores only SHA-256 hashes, single use, 15 min
// ---------------------------------------------------------------------------

export interface JoinKeyIssueOptions {
  ttlMs?: number;
}

export interface RedeemResult {
  ok: boolean;
  session_nonce?: string;
  error?:
    | "join_key_invalid"
    | "join_key_unknown"
    | "join_key_used"
    | "join_key_expired";
}

interface StoredJoinKey {
  hash: string;
  issued_at: number;
  expires_at: number;
  used: boolean;
}

/**
 * In-memory host store for unused join keys. Only hashes are kept; the raw key
 * exists in the caller's hands once, from `issue()`.
 */
export class JoinKeyStore {
  private readonly entries = new Map<string, StoredJoinKey>();

  constructor(private readonly clock: () => number = () => Date.now()) {}

  issue(options: JoinKeyIssueOptions = {}): {
    key: string;
    expires_at: number;
  } {
    const ttl = options.ttlMs ?? JOIN_KEY_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > JOIN_KEY_TTL_MS) {
      throw new BasePairingError("invalid_ttl");
    }
    const { key } = generateJoinKey();
    const now = this.clock();
    this.entries.set(hashJoinKey(key), {
      hash: hashJoinKey(key),
      issued_at: now,
      expires_at: now + ttl,
      used: false,
    });
    return { key, expires_at: now + ttl };
  }

  /**
   * Burn a join key. A valid key is marked used the moment it is accepted, so a
   * second redeem fails with `join_key_used` even if the later pairing fails.
   */
  redeem(key: string, nowMs: number = this.clock()): RedeemResult {
    if (!isJoinKey(key)) return { ok: false, error: "join_key_invalid" };
    const hash = hashJoinKey(key);
    const entry = this.entries.get(hash);
    if (!entry) return { ok: false, error: "join_key_unknown" };
    if (entry.used) return { ok: false, error: "join_key_used" };
    if (!Number.isFinite(nowMs) || nowMs >= entry.expires_at) {
      entry.used = true;
      return { ok: false, error: "join_key_expired" };
    }
    entry.used = true;
    return { ok: true, session_nonce: randomBytes(16).toString("base64url") };
  }

  /** Drop a key before use. Returns true when an unused key was removed. */
  cancel(key: string): boolean {
    if (!isJoinKey(key)) return false;
    return this.entries.delete(hashJoinKey(key));
  }

  /** Remove used and expired entries. Returns the number removed. */
  purgeExpired(nowMs: number = this.clock()): number {
    let removed = 0;
    for (const [hash, entry] of this.entries) {
      if (entry.used || nowMs >= entry.expires_at) {
        this.entries.delete(hash);
        removed++;
      }
    }
    return removed;
  }

  /** True when the key is known and still usable at `nowMs`. */
  has(key: string, nowMs: number = this.clock()): boolean {
    if (!isJoinKey(key)) return false;
    const entry = this.entries.get(hashJoinKey(key));
    return Boolean(entry && !entry.used && nowMs < entry.expires_at);
  }

  /** JSON view for tests and diagnostics. Holds hashes only, never raw keys. */
  toJSON(): { entries: StoredJoinKey[] } {
    return {
      entries: [...this.entries.values()].map((entry) => ({ ...entry })),
    };
  }
}

// ---------------------------------------------------------------------------
// Safety phrase, transcript, session key
// ---------------------------------------------------------------------------

/**
 * `amber-fox-42` from the pairing exchange (BASES_PROTOCOL.md §2.3).
 * ikm = join_key || worker_ephemeral_pub || host_ephemeral_pub,
 * salt = "mars-base-safety-v1", info = base_name, 8 bytes.
 */
export function deriveSafetyPhrase(args: {
  joinKey: string;
  workerAgreementPublicKey: string;
  hostAgreementPublicKey: string;
  baseName: string;
}): string {
  assertJoinKey(args.joinKey);
  const workerPub = spkiKeyBytes(
    args.workerAgreementPublicKey,
    X25519_SPKI_PREFIX,
  );
  const hostPub = spkiKeyBytes(args.hostAgreementPublicKey, X25519_SPKI_PREFIX);
  const ikm = Buffer.concat([
    Buffer.from(args.joinKey, "utf8"),
    workerPub,
    hostPub,
  ]);
  const seed = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.from(SAFETY_SALT, "utf8"),
      Buffer.from(args.baseName, "utf8"),
      8,
    ),
  );
  return safetyPhrase(seed);
}

interface TranscriptFields {
  base_id: string;
  session_id: string;
  base_name: string;
  join_key_sha256: string;
  host_public_key: string;
  host_agreement_public_key: string;
  worker_public_key: string;
  worker_agreement_public_key: string;
  safety_phrase: string;
}

function pairingTranscript(t: TranscriptFields): string {
  return JSON.stringify([
    1,
    t.base_id,
    t.session_id,
    t.base_name,
    t.join_key_sha256,
    t.host_public_key,
    t.host_agreement_public_key,
    t.worker_public_key,
    t.worker_agreement_public_key,
    t.safety_phrase,
  ]);
}

/** 32-byte session key, base64url. Bound to the session id and Base id. */
export function deriveSessionKey(args: {
  sharedSecret: Buffer | Uint8Array;
  sessionId: string;
  baseId: string;
}): string {
  const out = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(args.sharedSecret),
      Buffer.from(args.sessionId, "utf8"),
      Buffer.from(`mars-base-session-v1:${args.baseId}`, "utf8"),
      32,
    ),
  );
  return out.toString("base64url");
}

/** Constant-time compare of the local and shown safety phrases. */
export function confirmSafetyPhrase(
  localPhrase: string,
  shownPhrase: string,
): boolean {
  return safeEqualText(localPhrase.trim(), shownPhrase.trim());
}

// ---------------------------------------------------------------------------
// Session sealing: AES-256-GCM with random 96-bit nonce and session-bound AAD
// ---------------------------------------------------------------------------

function sessionCipherKey(sessionKey: string): Buffer {
  const key = Buffer.from(sessionKey, "base64url");
  if (key.length !== 32) throw new BasePairingError("bad_ciphertext");
  return key;
}

/** Seal one frame. `aad` is optional extra context, e.g. the request id. */
export function sealSession(
  sessionKey: string,
  sessionId: string,
  plaintext: string,
  aad = "",
): string {
  const key = sessionCipherKey(sessionKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${sessionId}\n${aad}`, "utf8"));
  const body = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${body.toString("base64url")}.${tag.toString("base64url")}`;
}

/** Open one sealed frame. Throws `BasePairingError("bad_ciphertext")` on any failure. */
export function openSession(
  sessionKey: string,
  sessionId: string,
  sealed: string,
  aad = "",
): string {
  try {
    const key = sessionCipherKey(sessionKey);
    const parts = sealed.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") throw new Error("format");
    const iv = Buffer.from(parts[1] ?? "", "base64url");
    const body = Buffer.from(parts[2] ?? "", "base64url");
    const tag = Buffer.from(parts[3] ?? "", "base64url");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("format");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(`${sessionId}\n${aad}`, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    throw new BasePairingError("bad_ciphertext");
  }
}

// ---------------------------------------------------------------------------
// Pairing frames (pure, transport-free) and handshake
// ---------------------------------------------------------------------------

export interface PairRequest {
  type: "pair_request";
  proto: string;
  join_key: string;
  /** Desktop Ed25519 identity public key, SPKI DER base64url. */
  worker_public_key: string;
  /** Desktop ephemeral X25519 agreement public key, SPKI DER base64url. */
  worker_agreement_public_key: string;
  device_name: string;
  nonce: string;
  os?: string;
  arch?: string;
  worker_version?: string;
}

export interface PairAccept {
  type: "pair_accept";
  proto: string;
  base_id: string;
  session_id: string;
  base_name: string;
  host_public_key: string;
  host_agreement_public_key: string;
  safety_phrase: string;
  signature: string;
}

export interface AcceptPairOptions {
  hostIdentity: HostIdentity;
  store: JoinKeyStore;
  request: PairRequest;
  nowMs?: number;
  baseName?: string;
  baseId?: string;
}

export type AcceptPairResult =
  | {
      ok: true;
      accept: PairAccept;
      record: PairedBaseRecord;
      /** Host-side copy of the session key. Never put this in a record or log. */
      session_key: string;
      audit: BaseAuditEntry[];
      shared_secret: Buffer;
    }
  | {
      ok: false;
      error: PairingErrorCode;
      message: string;
      audit: BaseAuditEntry[];
    };

function plainDeviceName(value: string | undefined): string {
  const name = (value ?? "this computer").trim();
  if (!/^[\x20-\x7e]{1,80}$/.test(name)) {
    throw new BasePairingError("invalid_request");
  }
  return name;
}

/**
 * Host side of pairing. Burns the join key on a valid request, derives the
 * safety phrase, signs the transcript, and creates a locked-down Base record
 * (no folders, `read_only` policy).
 */
export function acceptPairRequest(
  options: AcceptPairOptions,
): AcceptPairResult {
  const { hostIdentity, store, request } = options;
  const nowMs = options.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const audit: BaseAuditEntry[] = [];
  const deny = (error: PairingErrorCode): AcceptPairResult => {
    addAudit(audit, {
      at,
      action: "pair_request",
      detail: `refused: ${error}`,
      outcome: "denied",
    });
    return { ok: false, error, message: PAIRING_ERROR_MESSAGES[error], audit };
  };

  try {
    if (!request || request.type !== "pair_request") {
      return deny("invalid_request");
    }
    if (request.proto !== "mars-base/1") {
      return deny("invalid_request");
    }
    plainDeviceName(request.device_name);
    if (!/^[\x21-\x7e]{8,128}$/.test(request.nonce ?? "")) {
      return deny("invalid_request");
    }
    ed25519PublicKey(request.worker_public_key);
    x25519PublicKey(request.worker_agreement_public_key);
    ed25519PrivateKey(hostIdentity.privateKey);
    ed25519PublicKey(hostIdentity.publicKey);
    x25519PrivateKey(hostIdentity.agreementPrivateKey);
    x25519PublicKey(hostIdentity.agreementPublicKey);
    if (hostIdentity.pin !== hostPin(hostIdentity.publicKey)) {
      return deny("invalid_key");
    }
    const baseName = (options.baseName ?? "base").trim();
    if (!BASE_NAME_RE.test(baseName)) return deny("invalid_request");
    const baseId = options.baseId ?? `base-${randomBytes(4).toString("hex")}`;
    if (!BASE_ID_RE.test(baseId)) return deny("invalid_request");
    if (!isJoinKey(request.join_key)) return deny("join_key_invalid");
  } catch (error) {
    return deny(
      error instanceof BasePairingError ? error.code : "invalid_request",
    );
  }

  // Burn the key before anything else can fail. A valid-looking request uses it up.
  const redeemed = store.redeem(request.join_key, nowMs);
  if (!redeemed.ok) {
    return deny(redeemed.error ?? "join_key_unknown");
  }

  let shared: Buffer;
  let phrase: string;
  let sessionKey: string;
  let signature: string;
  let baseId: string;
  let baseName: string;
  let sessionId: string;
  let joinHash: string;
  try {
    baseName = (options.baseName ?? "base").trim();
    baseId = options.baseId ?? `base-${randomBytes(4).toString("hex")}`;
    sessionId = randomBytes(16).toString("hex");
    shared = agreementSecret(
      hostIdentity.agreementPrivateKey,
      request.worker_agreement_public_key,
    );
    joinHash = hashJoinKey(request.join_key);
    phrase = deriveSafetyPhrase({
      joinKey: request.join_key,
      workerAgreementPublicKey: request.worker_agreement_public_key,
      hostAgreementPublicKey: hostIdentity.agreementPublicKey,
      baseName,
    });
    sessionKey = deriveSessionKey({ sharedSecret: shared, sessionId, baseId });
    const transcript = pairingTranscript({
      base_id: baseId,
      session_id: sessionId,
      base_name: baseName,
      join_key_sha256: joinHash,
      host_public_key: hostIdentity.publicKey,
      host_agreement_public_key: hostIdentity.agreementPublicKey,
      worker_public_key: request.worker_public_key,
      worker_agreement_public_key: request.worker_agreement_public_key,
      safety_phrase: phrase,
    });
    signature = sign(
      null,
      Buffer.from(transcript, "utf8"),
      ed25519PrivateKey(hostIdentity.privateKey),
    ).toString("base64url");
  } catch (error) {
    return deny(error instanceof BasePairingError ? error.code : "invalid_key");
  }

  const record: PairedBaseRecord = {
    base_id: baseId,
    name: baseName,
    host_public_key: hostIdentity.publicKey,
    desktop_public_key: request.worker_public_key,
    safety_phrase: phrase,
    policy: "read_only",
    folders: [],
    paired_at: at,
    last_seen: at,
    revoked_at: null,
    version: PROTO_VERSION,
  };
  const accept: PairAccept = {
    type: "pair_accept",
    proto: "mars-base/1",
    base_id: baseId,
    session_id: sessionId,
    base_name: baseName,
    host_public_key: hostIdentity.publicKey,
    host_agreement_public_key: hostIdentity.agreementPublicKey,
    safety_phrase: phrase,
    signature,
  };
  addAudit(audit, {
    at,
    action: "pair_request",
    detail: `paired ${baseName} as ${baseId} (no folders granted)`,
    outcome: "allowed",
  });
  return {
    ok: true,
    accept,
    record,
    session_key: sessionKey,
    audit,
    shared_secret: shared,
  };
}

export type PairStepName =
  | "parse_line"
  | "pin_check"
  | "host_key_check"
  | "pair_request"
  | "pair_accept"
  | "signature_check"
  | "phrase_check"
  | "session";

export interface PairStep {
  step: PairStepName;
  outcome: "ok" | "denied";
}

export type PairingResult =
  | {
      ok: true;
      base_id: string;
      session_id: string;
      safety_phrase: string;
      /** 32-byte session key, base64url. Keep it in memory only. */
      session_key: string;
      record: PairedBaseRecord;
      host_public_key: string;
      steps: PairStep[];
      audit: BaseAuditEntry[];
    }
  | {
      ok: false;
      error: PairingErrorCode;
      message: string;
      /** True when the join key left the device (a request was sent). */
      join_key_sent: boolean;
      steps: PairStep[];
      audit: BaseAuditEntry[];
    };

export interface PairWithHostOptions {
  joinLine: string;
  hostIdentity: HostIdentity;
  store: JoinKeyStore;
  /** Optional pin typed or read out of band. Must match the line if both exist. */
  pinFromUser?: string;
  /** Stored host key from an earlier pairing; a mismatch stops before the secret. */
  expectedHostPublicKey?: string;
  /** Test hook; a fresh identity is made when omitted. */
  desktopIdentity?: DesktopIdentity;
  /** Test hook; a fresh ephemeral X25519 key is made when omitted. */
  desktopAgreement?: AgreementKeyPair;
  deviceName?: string;
  nowMs?: number;
  baseName?: string;
}

/**
 * Full pairing handshake in one pure call: worker steps and host steps share
 * the same process, as in a conformance test or CLI demo. The pin check runs
 * before the join key is put into a request; on a bad pin nothing is sent and
 * the result never contains the join key.
 */
export function pairWithHost(options: PairWithHostOptions): PairingResult {
  const steps: PairStep[] = [];
  const fail = (
    error: PairingErrorCode,
    joinKeySent: boolean,
    audit: BaseAuditEntry[] = [],
    extraSteps: PairStep[] = [],
  ): PairingResult => {
    steps.push(...extraSteps);
    return {
      ok: false,
      error,
      message: PAIRING_ERROR_MESSAGES[error],
      join_key_sent: joinKeySent,
      steps,
      audit,
    };
  };

  let parsed: ParsedJoinLine;
  try {
    parsed = parseJoinKey(options.joinLine);
    steps.push({ step: "parse_line", outcome: "ok" });
  } catch {
    return fail(
      "bad_join_line",
      false,
      [],
      [{ step: "parse_line", outcome: "denied" }],
    );
  }

  // Pick the pin to trust. An out-of-band pin must agree with the line.
  let pin = parsed.pin;
  if (options.pinFromUser !== undefined) {
    const typed = options.pinFromUser.trim();
    if (!isPin(typed)) {
      return fail(
        "invalid_pin",
        false,
        [],
        [{ step: "pin_check", outcome: "denied" }],
      );
    }
    if (typed !== parsed.pin) {
      return fail(
        "host_pin_mismatch",
        false,
        [],
        [{ step: "pin_check", outcome: "denied" }],
      );
    }
    pin = typed;
  }

  // Stored host key check (host key rotation fails closed).
  if (
    options.expectedHostPublicKey !== undefined &&
    options.expectedHostPublicKey !== options.hostIdentity.publicKey
  ) {
    return fail(
      "host_key_changed",
      false,
      [],
      [{ step: "host_key_check", outcome: "denied" }],
    );
  }
  steps.push({ step: "host_key_check", outcome: "ok" });

  // Pin check BEFORE the join key or any secret is revealed.
  if (!verifyHostPin(options.hostIdentity.publicKey, pin)) {
    return fail(
      "host_pin_mismatch",
      false,
      [],
      [{ step: "pin_check", outcome: "denied" }],
    );
  }
  steps.push({ step: "pin_check", outcome: "ok" });

  const nowMs = options.nowMs ?? Date.now();
  const desktopIdentity = options.desktopIdentity ?? generateDesktopIdentity();
  const desktopAgreement =
    options.desktopAgreement ?? generateAgreementKeyPair();
  let deviceName: string;
  try {
    deviceName = plainDeviceName(options.deviceName);
  } catch {
    return fail(
      "invalid_request",
      false,
      [],
      [{ step: "pair_request", outcome: "denied" }],
    );
  }

  const request: PairRequest = {
    type: "pair_request",
    proto: "mars-base/1",
    join_key: parsed.key,
    worker_public_key: desktopIdentity.publicKey,
    worker_agreement_public_key: desktopAgreement.publicKey,
    device_name: deviceName,
    nonce: randomBytes(16).toString("base64url"),
  };

  const accepted = acceptPairRequest({
    hostIdentity: options.hostIdentity,
    store: options.store,
    request,
    nowMs,
    ...(options.baseName !== undefined ? { baseName: options.baseName } : {}),
  });
  if (!accepted.ok) {
    steps.push({ step: "pair_request", outcome: "denied" });
    return {
      ok: false,
      error: accepted.error,
      message: accepted.message,
      join_key_sent: true,
      steps,
      audit: accepted.audit,
    };
  }
  steps.push({ step: "pair_request", outcome: "ok" });
  steps.push({ step: "pair_accept", outcome: "ok" });

  const { accept, record } = accepted;
  // The accept must come from the key we pinned.
  if (accept.host_public_key !== options.hostIdentity.publicKey) {
    return fail("bad_signature", true, accepted.audit, [
      { step: "signature_check", outcome: "denied" },
    ]);
  }
  let signatureOk = false;
  try {
    const transcript = pairingTranscript({
      base_id: accept.base_id,
      session_id: accept.session_id,
      base_name: accept.base_name,
      join_key_sha256: hashJoinKey(parsed.key),
      host_public_key: accept.host_public_key,
      host_agreement_public_key: accept.host_agreement_public_key,
      worker_public_key: desktopIdentity.publicKey,
      worker_agreement_public_key: desktopAgreement.publicKey,
      safety_phrase: accept.safety_phrase,
    });
    signatureOk = verify(
      null,
      Buffer.from(transcript, "utf8"),
      ed25519PublicKey(options.hostIdentity.publicKey),
      Buffer.from(accept.signature, "base64url"),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return fail("bad_signature", true, accepted.audit, [
      { step: "signature_check", outcome: "denied" },
    ]);
  }
  steps.push({ step: "signature_check", outcome: "ok" });

  // Both sides compute the safety phrase from the same inputs.
  let localPhrase: string;
  let sessionKey: string;
  try {
    const shared = agreementSecret(
      desktopAgreement.privateKey,
      accept.host_agreement_public_key,
    );
    localPhrase = deriveSafetyPhrase({
      joinKey: parsed.key,
      workerAgreementPublicKey: desktopAgreement.publicKey,
      hostAgreementPublicKey: accept.host_agreement_public_key,
      baseName: accept.base_name,
    });
    sessionKey = deriveSessionKey({
      sharedSecret: shared,
      sessionId: accept.session_id,
      baseId: accept.base_id,
    });
  } catch {
    return fail("invalid_key", true, accepted.audit, [
      { step: "phrase_check", outcome: "denied" },
    ]);
  }
  if (!confirmSafetyPhrase(localPhrase, accept.safety_phrase)) {
    return fail("safety_phrase_mismatch", true, accepted.audit, [
      { step: "phrase_check", outcome: "denied" },
    ]);
  }
  steps.push({ step: "phrase_check", outcome: "ok" });

  // The worker also checks that its derived session key equals the host's.
  if (!safeEqualText(sessionKey, accepted.session_key)) {
    return fail("bad_signature", true, accepted.audit, [
      { step: "session", outcome: "denied" },
    ]);
  }
  steps.push({ step: "session", outcome: "ok" });

  return {
    ok: true,
    base_id: accept.base_id,
    session_id: accept.session_id,
    safety_phrase: accept.safety_phrase,
    session_key: sessionKey,
    record,
    host_public_key: accept.host_public_key,
    steps,
    audit: accepted.audit,
  };
}

// ---------------------------------------------------------------------------
// Folder consent, policy, revoke
// ---------------------------------------------------------------------------

const DENY_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".mars",
]);
const DENY_BASENAME_RE = /^(?:\.env.*|.*\.keychain.*|login data)$/i;

function normalizeBasicPath(path: string): string {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) {
    throw new BasePairingError("invalid_folder");
  }
  if (path.includes("\0") || path.startsWith("~") || !path.startsWith("/")) {
    throw new BasePairingError("invalid_folder");
  }
  let norm = posix.normalize(path);
  if (norm.length > 1 && norm.endsWith("/")) norm = norm.slice(0, -1);
  if (norm === "/") throw new BasePairingError("invalid_folder");
  return norm;
}

function assertGrantablePath(path: string): string {
  const norm = normalizeBasicPath(path);
  const home = posix.normalize(homedir());
  // Never grant the home directory, the whole disk, or an ancestor of home.
  if (norm === home || home.startsWith(`${norm}/`)) {
    throw new BasePairingError("invalid_folder");
  }
  const segments = norm.split("/").filter(Boolean);
  for (const segment of segments) {
    if (DENY_SEGMENTS.has(segment.toLowerCase())) {
      throw new BasePairingError("invalid_folder");
    }
  }
  const base = segments.at(-1) ?? "";
  if (DENY_BASENAME_RE.test(base)) throw new BasePairingError("invalid_folder");
  return norm;
}

function assertActive(record: PairedBaseRecord): void {
  if (record.revoked_at !== null) throw new BasePairingError("revoked");
}

/**
 * Grant one folder after the person at the Base said yes. Rejects relative
 * paths, `~`, the home directory or its ancestors, whole disk, deny-list paths
 * and duplicates. The record keeps the normalized absolute path only.
 */
export function grantFolder(
  record: PairedBaseRecord,
  path: string,
  mode: "ro" | "rw",
  nowIso: string,
): PairedBaseRecord {
  assertActive(record);
  if (mode !== "ro" && mode !== "rw")
    throw new BasePairingError("invalid_folder");
  const norm = assertGrantablePath(path);
  if (record.folders.some((folder) => folder.path === norm)) {
    throw new BasePairingError("invalid_folder");
  }
  const folder: GrantedFolder = { path: norm, mode, granted_at: nowIso };
  record.folders.push(folder);
  return record;
}

/** Remove one granted folder. Returns the record; unknown paths are ignored. */
export function revokeFolder(
  record: PairedBaseRecord,
  path: string,
): PairedBaseRecord {
  assertActive(record);
  const norm = normalizeBasicPath(path);
  record.folders = record.folders.filter((folder) => folder.path !== norm);
  return record;
}

/** Change the policy. Only an explicit user action calls this. */
export function setPolicy(
  record: PairedBaseRecord,
  policy: BasePolicy,
): PairedBaseRecord {
  assertActive(record);
  if (!BASE_POLICY_LIST.includes(policy)) {
    throw new BasePairingError("invalid_policy");
  }
  record.policy = policy;
  return record;
}

/** Revoke the Base: clear folders and mark it revoked. Later calls fail closed. */
export function revokeBase(
  record: PairedBaseRecord,
  nowIso: string,
): PairedBaseRecord {
  record.folders = [];
  record.revoked_at = nowIso;
  return record;
}

export function isBaseActive(record: PairedBaseRecord): boolean {
  return record.revoked_at === null;
}

// ---------------------------------------------------------------------------
// Audit log helpers: no secrets in details
// ---------------------------------------------------------------------------

const SECRET_SHAPES: readonly RegExp[] = [
  /mars-join-/i,
  /[A-Za-z0-9_-]{32,}/,
  /(?:[0-9a-fA-F]{4}-){7}[0-9a-fA-F]{4}/,
];
const REDACTED = "[redacted]";

function scrubKnownSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join(REDACTED);
  }
  return out;
}

function hasSecretShape(text: string): boolean {
  return SECRET_SHAPES.some((pattern) => pattern.test(text));
}

/**
 * Append one audit record. Known secrets passed in `secrets` are replaced with
 * `[redacted]`; if the detail still looks like a key, token or pin, the entry
 * is refused with `audit_secret` and nothing is appended.
 */
export function addAudit(
  log: BaseAuditEntry[],
  entry: BaseAuditEntry,
  secrets: readonly string[] = [],
): BaseAuditEntry {
  const detail = scrubKnownSecrets(entry.detail, secrets);
  if (hasSecretShape(detail)) throw new BasePairingError("audit_secret");
  if (detail.length > 500) throw new BasePairingError("audit_secret");
  const safe: BaseAuditEntry = {
    at: entry.at,
    action: entry.action.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 48),
    detail,
    outcome: entry.outcome,
  };
  log.push(safe);
  return safe;
}

/** Copy audit records for display or export, redacting anything unsafe. */
export function sanitizeAudit(
  entries: readonly BaseAuditEntry[],
  secrets: readonly string[] = [],
): BaseAuditEntry[] {
  return entries.map((entry) => {
    const detail = scrubKnownSecrets(entry.detail, secrets);
    return {
      ...entry,
      detail: hasSecretShape(detail) || detail.length > 500 ? REDACTED : detail,
    };
  });
}
