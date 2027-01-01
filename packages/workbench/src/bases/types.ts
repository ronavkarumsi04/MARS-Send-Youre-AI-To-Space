/**
 * Shared plain types for Bases pairing and worker policy (phases B1/B2).
 *
 * These records hold public keys only. Private keys, join keys and session keys
 * live outside these types and are never serialized into a `PairedBaseRecord`.
 */

/** Policy for one Base. UI labels are in `BASE_POLICY_LABELS`. */
export type BasePolicy = "read_only" | "read_write" | "full";

export const BASE_POLICY_LIST: readonly BasePolicy[] = [
  "read_only",
  "read_write",
  "full",
];

export const BASE_POLICY_LABELS: Record<BasePolicy, string> = {
  read_only: "Read only",
  read_write: "Read and write",
  full: "Full, with approvals",
};

export const BASE_POLICY_DESCRIPTIONS: Record<BasePolicy, string> = {
  read_only: "Rovers can read granted folders. Nothing changes.",
  read_write:
    "Rovers can edit files in granted folders. Commands need approval.",
  full: "Files and approved commands. Each Execute action still asks first.",
};

/** One folder the user allowed on the Base. The path is absolute and normalized. */
export interface GrantedFolder {
  path: string;
  mode: "ro" | "rw";
  granted_at: string;
}

/** One line of the local audit log. Never holds secrets or file bodies. */
export interface BaseAuditEntry {
  at: string;
  action: string;
  detail: string;
  outcome: "allowed" | "denied";
}

/**
 * Durable pair record for one Base. Stored on the desktop (keychain/state) and,
 * in reduced form, on the worker. `folders` starts empty and `policy` starts as
 * `read_only`; both change only by an explicit user action.
 */
export interface PairedBaseRecord {
  base_id: string;
  name: string;
  /** Ed25519 identity public key of the host, SPKI DER base64url. */
  host_public_key: string;
  /** Ed25519 identity public key of this desktop, SPKI DER base64url. */
  desktop_public_key: string;
  safety_phrase: string;
  policy: BasePolicy;
  folders: GrantedFolder[];
  paired_at: string;
  last_seen: string;
  revoked_at: string | null;
  version: 1;
}

/**
 * Pairing-frame names from the protocol doc (§6) and their direction.
 * `W->H` is worker to host, `H->W` is host to worker.
 */
export const BASE_PAIRING_MESSAGES = {
  hello: "both",
  pair_request: "W->H",
  pair_accept: "H->W",
  safety_confirm: "W->H",
  folder_request: "H->W",
  grant_folder: "W->H",
  set_policy: "H->W",
  revoke: "both",
  error: "both",
} as const;

export type BasePairingMessageType = keyof typeof BASE_PAIRING_MESSAGES;
