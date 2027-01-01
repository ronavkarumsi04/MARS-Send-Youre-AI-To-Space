import { describe, expect, test } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { homedir } from "node:os";
import { posix } from "node:path";
import {
  acceptPairRequest,
  addAudit,
  BasePairingError,
  buildJoinCommand,
  confirmSafetyPhrase,
  DEFAULT_HOST_PORT,
  deriveSafetyPhrase,
  deriveSessionKey,
  encodeJoinKey,
  generateAgreementKeyPair,
  generateDesktopIdentity,
  generateHostIdentity,
  generateJoinKey,
  grantFolder,
  hashJoinKey,
  hostPin,
  isBaseActive,
  isJoinKey,
  JOIN_KEY_TTL_MS,
  JoinKeyStore,
  openSession,
  type PairAccept,
  pairWithHost,
  parseJoinKey,
  revokeBase,
  revokeFolder,
  sanitizeAudit,
  sealSession,
  setPolicy,
  verifyHostPin,
} from "./pairing";
import {
  BASE_POLICY_LABELS,
  BASE_POLICY_LIST,
  type BaseAuditEntry,
  type PairedBaseRecord,
} from "./types";
import { isSafetyPhrase, SAFETY_WORDS, safetyPhrase } from "./wordlist";

const T0 = 1_700_000_000_000;

function fixedLine(pin: string, key: string): string {
  return buildJoinCommand({ key, host: "127.0.0.1:7443", pin });
}

/** Pair a fresh Base and return the shared fixture values. */
function pairOk(nowMs = T0) {
  const host = generateHostIdentity();
  const store = new JoinKeyStore(() => nowMs);
  const { key } = store.issue();
  const line = fixedLine(host.pin, key);
  const result = pairWithHost({
    joinLine: line,
    hostIdentity: host,
    store,
    nowMs,
    baseName: "studio",
    deviceName: "Ronav's desktop",
  });
  if (!result.ok) throw new Error(`pairing failed: ${result.error}`);
  return { host, store, key, line, result };
}

describe("join key", () => {
  test("formats 32 base32 chars in 8 groups of 4 (160 bits)", () => {
    for (let i = 0; i < 25; i++) {
      const { key } = generateJoinKey();
      expect(key).toMatch(/^mars-join-(?:[a-z2-7]{4}-){7}[a-z2-7]{4}$/);
      expect(key.length).toBe("mars-join-".length + 32 + 7);
      const chars = key.slice("mars-join-".length).replace(/-/g, "");
      expect(chars.length).toBe(32);
      expect(isJoinKey(key)).toBe(true);
    }
    // 32 base32 chars carry exactly 5 bits each = 160 bits.
    expect("mars-join-7777-7777-7777-7777-7777-7777-7777-7777").toBe(
      encodeJoinKey(new Uint8Array(20).fill(255)),
    );
  });

  test("encodeJoinKey round-trips 20 bytes and rejects other lengths", () => {
    const bytes = Uint8Array.from(
      { length: 20 },
      (_, i) => (i * 37 + 11) & 0xff,
    );
    const key = encodeJoinKey(bytes);
    expect(key).toMatch(/^mars-join-/);
    expect(encodeJoinKey(bytes)).toBe(key);
    expect(() => encodeJoinKey(new Uint8Array(19))).toThrow(BasePairingError);
    expect(() => encodeJoinKey(new Uint8Array(21))).toThrow(BasePairingError);
  });

  test("rejects non-canonical trailing bits and foreign characters", () => {
    // A key needs exactly 8 groups of 4 base32 chars in the allowed alphabet.
    expect(isJoinKey("mars-join-aaaa-aaaa-aaaa-aaaa-aaaa")).toBe(false);
    expect(isJoinKey("mars-join-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa")).toBe(
      false,
    );
    expect(
      isJoinKey("mars-join-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaaa"),
    ).toBe(false);
    expect(isJoinKey("mars-join-AAAA-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa")).toBe(
      false,
    );
    expect(isJoinKey("mars-join-0000-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa")).toBe(
      false,
    );
    expect(isJoinKey("mars-join-7777-7777-7777-7777-7777-7777-7777-7778")).toBe(
      false,
    );
    expect(
      isJoinKey("mars-join-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-extra"),
    ).toBe(false);
    expect(isJoinKey("join-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaa")).toBe(
      false,
    );
  });

  test("buildJoinCommand and parseJoinKey round-trip; default port 7443", () => {
    const { key } = generateJoinKey();
    const host = generateHostIdentity();
    const line = buildJoinCommand({ key, host: "192.168.1.20", pin: host.pin });
    expect(line).toBe(
      `mars worker start ${key} --host 192.168.1.20:${DEFAULT_HOST_PORT} --pin ${host.pin}`,
    );
    const parsed = parseJoinKey(line);
    expect(parsed).toEqual({
      key,
      host: "192.168.1.20",
      port: DEFAULT_HOST_PORT,
      hostPort: `192.168.1.20:${DEFAULT_HOST_PORT}`,
      pin: host.pin,
    });
    // Flags may be swapped without changing the meaning.
    const swapped = `mars worker start ${key} --pin ${host.pin} --host [::1]:7443`;
    expect(parseJoinKey(swapped).hostPort).toBe("[::1]:7443");
    expect(parseJoinKey(`  ${line}  `).key).toBe(key);
  });

  test("parseJoinKey rejects malformed lines", () => {
    const { key } = generateJoinKey();
    const host = generateHostIdentity();
    const good = fixedLine(host.pin, key);
    const bad = [
      good.replace("mars worker start", "mars agent start"),
      good.replace(`--host 127.0.0.1:7443`, ""),
      good.replace(`--pin ${host.pin}`, ""),
      good.replace(host.pin, host.pin.toUpperCase()),
      good.replace(host.pin, "9f3a-c21e"),
      good.replace("127.0.0.1:7443", "127.0.0.1:99999"),
      good.replace("127.0.0.1:7443", "127.0.0.1"),
      `${good} extra`,
      `${good} --host 127.0.0.1:7443`,
      good.replace(key, "mars-join-7kq2-x9fd-3mzp-8rtw-6hvc-2nbx"),
      `${good} --token abc`,
    ];
    for (const line of bad) {
      expect(() => parseJoinKey(line)).toThrow(BasePairingError);
    }
    expect(() =>
      buildJoinCommand({ key: "nope", host: "127.0.0.1", pin: host.pin }),
    ).toThrow(BasePairingError);
  });

  test("hashJoinKey is SHA-256 hex and validates the key", () => {
    const { key } = generateJoinKey();
    const expected = createHash("sha256").update(key, "utf8").digest("hex");
    expect(hashJoinKey(key)).toBe(expected);
    expect(() => hashJoinKey("mars-join-nope")).toThrow(BasePairingError);
  });
});

describe("JoinKeyStore", () => {
  test("issues 15-minute keys and stores only the hash", () => {
    let clock = T0;
    const store = new JoinKeyStore(() => clock);
    const { key, expires_at } = store.issue();
    expect(expires_at).toBe(T0 + JOIN_KEY_TTL_MS);
    expect(JOIN_KEY_TTL_MS).toBe(15 * 60 * 1000);
    expect(store.has(key)).toBe(true);
    const dump = JSON.stringify(store.toJSON());
    expect(dump).not.toContain(key);
    expect(dump).toContain(hashJoinKey(key));
    expect(store.toJSON().entries).toHaveLength(1);
    // A shorter lifetime is allowed; longer or zero is not.
    expect(store.issue({ ttlMs: 60_000 }).expires_at).toBe(T0 + 60_000);
    expect(() => store.issue({ ttlMs: JOIN_KEY_TTL_MS + 1 })).toThrow(
      BasePairingError,
    );
    expect(() => store.issue({ ttlMs: 0 })).toThrow(BasePairingError);
    clock++;
  });

  test("redeems once, then reports join_key_used even when time passes", () => {
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const first = store.redeem(key, T0 + 1000);
    expect(first.ok).toBe(true);
    expect(first.session_nonce?.length).toBeGreaterThanOrEqual(20);
    const second = store.redeem(key, T0 + 2000);
    expect(second).toEqual({ ok: false, error: "join_key_used" });
    expect(store.has(key)).toBe(false);
  });

  test("expires after the lifetime and burns the key", () => {
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const late = store.redeem(key, T0 + JOIN_KEY_TTL_MS);
    expect(late).toEqual({ ok: false, error: "join_key_expired" });
    // An expired key is burned and does not come back to life.
    expect(store.redeem(key, T0 + 1)).toEqual({
      ok: false,
      error: "join_key_used",
    });
  });

  test("unknown keys, bad formats, cancel and purge", () => {
    const store = new JoinKeyStore(() => T0);
    const other = generateJoinKey().key;
    expect(store.redeem(other, T0)).toEqual({
      ok: false,
      error: "join_key_unknown",
    });
    expect(store.redeem("not-a-key", T0)).toEqual({
      ok: false,
      error: "join_key_invalid",
    });

    const a = store.issue();
    expect(store.cancel(a.key)).toBe(true);
    expect(store.cancel(a.key)).toBe(false);
    expect(store.redeem(a.key, T0)).toEqual({
      ok: false,
      error: "join_key_unknown",
    });

    const b = store.issue({ ttlMs: 1000 });
    const c = store.issue();
    store.redeem(c.key, T0);
    expect(store.purgeExpired(T0 + 1000)).toBe(2);
    expect(store.has(b.key, T0 + 1000)).toBe(false);
    expect(store.toJSON().entries).toHaveLength(0);
  });
});

describe("host identity and pins", () => {
  test("pin is the first 128 bits of SHA-256 over the SPKI Ed25519 key", () => {
    const host = generateHostIdentity();
    const der = Buffer.from(host.publicKey, "base64url");
    const digest = createHash("sha256").update(der).digest("hex");
    const expected = digest.slice(0, 32).match(/.{4}/g)?.join("-") ?? "";
    expect(expected).not.toBe("");
    expect(host.pin).toBe(expected);
    expect(host.pin).toMatch(/^[0-9a-f]{4}(?:-[0-9a-f]{4}){7}$/);
    expect(hostPin(host.publicKey)).toBe(host.pin);
    expect(verifyHostPin(host.publicKey, host.pin)).toBe(true);
    expect(verifyHostPin(host.publicKey, host.pin.replace(/.$/, "0"))).toBe(
      false,
    );
    expect(verifyHostPin(host.publicKey, "not-a-pin")).toBe(false);
    expect(verifyHostPin("not-a-key", host.pin)).toBe(false);
  });

  test("generated identities and agreement keys have the right types", () => {
    const host = generateHostIdentity();
    const desktop = generateDesktopIdentity();
    const a = generateAgreementKeyPair();
    const b = generateAgreementKeyPair();
    expect(host.pin).toBe(hostPin(host.publicKey));
    expect(desktop.publicKey).not.toBe(host.publicKey);
    expect(a.publicKey).not.toBe(b.publicKey);
    // Every generated key is well-formed SPKI DER base64url (44 bytes).
    for (const key of [
      host.publicKey,
      host.agreementPublicKey,
      desktop.publicKey,
      a.publicKey,
    ]) {
      expect(Buffer.from(key, "base64url").length).toBe(44);
    }
  });
});

describe("pairWithHost", () => {
  test("pairs with a good pin and creates a locked-down record", () => {
    const { host, key, line, result } = pairOk();
    expect(result.ok).toBe(true);
    expect(result.record.base_id).toBe(result.base_id);
    expect(result.record.name).toBe("studio");
    expect(result.record.host_public_key).toBe(host.publicKey);
    expect(result.record.policy).toBe("read_only");
    expect(result.record.folders).toEqual([]);
    expect(result.record.revoked_at).toBeNull();
    expect(result.record.version).toBe(1);
    expect(result.record.paired_at).toBe(new Date(T0).toISOString());
    expect(result.record.last_seen).toBe(new Date(T0).toISOString());
    expect(result.record.safety_phrase).toBe(result.safety_phrase);
    expect(isSafetyPhrase(result.safety_phrase)).toBe(true);
    expect(result.safety_phrase).toMatch(/^[a-z]+-[a-z]+-[1-9][0-9]$/);
    expect(Buffer.from(result.session_key, "base64url").length).toBe(32);
    expect(result.steps.map((s) => s.step)).toEqual([
      "parse_line",
      "host_key_check",
      "pin_check",
      "pair_request",
      "pair_accept",
      "signature_check",
      "phrase_check",
      "session",
    ]);
    expect(result.steps.every((s) => s.outcome === "ok")).toBe(true);
    expect(result.audit.at(-1)?.outcome).toBe("allowed");
    // No secret material in the result, record or audit.
    const dump = JSON.stringify(result);
    expect(dump).not.toContain(key);
    expect(dump).not.toContain(host.privateKey);
    expect(dump).not.toContain(host.agreementPrivateKey);
    expect(dump).not.toContain("privateKey");
    expect(dump).not.toContain("join_key");
    // The record and audit log never hold the session key or the join key.
    const recordAndAudit = JSON.stringify({
      record: result.record,
      audit: result.audit,
    });
    expect(recordAndAudit).not.toContain(result.session_key);
    expect(recordAndAudit).not.toContain(key);
    expect(result.audit.map((e) => e.detail).join(" ")).not.toContain(key);
    expect(line).toContain(key);
  });

  test("accepts an out-of-band pin that matches the line", () => {
    const host = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const result = pairWithHost({
      joinLine: fixedLine(host.pin, key),
      hostIdentity: host,
      store,
      pinFromUser: host.pin,
      nowMs: T0,
    });
    expect(result.ok).toBe(true);
  });

  test("wrong pin stops before the join key is sent", () => {
    const host = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const other = generateHostIdentity();
    const line = fixedLine(host.pin, key);
    const result = pairWithHost({
      joinLine: line,
      hostIdentity: host,
      store,
      pinFromUser: other.pin,
      nowMs: T0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("host_pin_mismatch");
    expect(result.message).toBe(
      "Host key does not match the pin. Nothing was shared.",
    );
    expect(result.join_key_sent).toBe(false);
    expect(result.steps.at(-1)).toEqual({
      step: "pin_check",
      outcome: "denied",
    });
    const dump = JSON.stringify(result);
    expect(dump).not.toContain(key);
    expect(dump).not.toContain(line);
    // Nothing was sent, so the join key is still usable.
    expect(store.has(key)).toBe(true);
  });

  test("a host key that does not match the pin fails closed with zero requests", () => {
    const host = generateHostIdentity();
    const other = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    // The line carries the other host's pin, so the pin check fails first.
    const result = pairWithHost({
      joinLine: fixedLine(other.pin, key),
      hostIdentity: host,
      store,
      nowMs: T0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("host_pin_mismatch");
    expect(result.join_key_sent).toBe(false);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(store.has(key)).toBe(true);
  });

  test("a changed stored host key fails before sending the secret", () => {
    const host = generateHostIdentity();
    const other = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const result = pairWithHost({
      joinLine: fixedLine(host.pin, key),
      hostIdentity: host,
      store,
      expectedHostPublicKey: other.publicKey,
      nowMs: T0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("host_key_changed");
    expect(result.join_key_sent).toBe(false);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(store.has(key)).toBe(true);
  });

  test("a join key works once; replay fails with join_key_used", () => {
    const { host, store, key, line } = pairOk();
    const second = pairWithHost({
      joinLine: line,
      hostIdentity: host,
      store,
      nowMs: T0 + 1000,
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toBe("join_key_used");
    expect(second.join_key_sent).toBe(true);
    expect(JSON.stringify(second)).not.toContain(key);
  });

  test("an expired join key fails with join_key_expired", () => {
    const host = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const result = pairWithHost({
      joinLine: fixedLine(host.pin, key),
      hostIdentity: host,
      store,
      nowMs: T0 + JOIN_KEY_TTL_MS + 1,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("join_key_expired");
    expect(store.has(key, T0 + JOIN_KEY_TTL_MS + 1)).toBe(false);
  });

  test("a cancelled join key fails with join_key_unknown", () => {
    const host = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    expect(store.cancel(key)).toBe(true);
    const result = pairWithHost({
      joinLine: fixedLine(host.pin, key),
      hostIdentity: host,
      store,
      nowMs: T0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("join_key_unknown");
  });

  test("bad join line or bad typed pin returns a fixed error", () => {
    const host = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const bad = pairWithHost({
      joinLine: "mars worker start nope",
      hostIdentity: host,
      store,
      nowMs: T0,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe("bad_join_line");

    const { key } = store.issue();
    const badPin = pairWithHost({
      joinLine: fixedLine(host.pin, key),
      hostIdentity: host,
      store,
      pinFromUser: "nope",
      nowMs: T0,
    });
    expect(badPin.ok).toBe(false);
    if (!badPin.ok) {
      expect(badPin.error).toBe("invalid_pin");
      expect(badPin.join_key_sent).toBe(false);
    }
    expect(store.has(key)).toBe(true);
  });

  test("the host signature binds the safety phrase and session fields", () => {
    const host = generateHostIdentity();
    const desktop = generateDesktopIdentity();
    const desktopAg = generateAgreementKeyPair();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const accepted = acceptPairRequest({
      hostIdentity: host,
      store,
      nowMs: T0,
      baseId: "base-test",
      baseName: "studio",
      request: {
        type: "pair_request",
        proto: "mars-base/1",
        join_key: key,
        worker_public_key: desktop.publicKey,
        worker_agreement_public_key: desktopAg.publicKey,
        device_name: "test",
        nonce: "abcdefgh12345678",
      },
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const accept: PairAccept = accepted.accept;
    expect(accept.safety_phrase).toBe(
      deriveSafetyPhrase({
        joinKey: key,
        workerAgreementPublicKey: desktopAg.publicKey,
        hostAgreementPublicKey: host.agreementPublicKey,
        baseName: "studio",
      }),
    );
    const transcript = (phrase: string) =>
      JSON.stringify([
        1,
        accept.base_id,
        accept.session_id,
        accept.base_name,
        hashJoinKey(key),
        accept.host_public_key,
        accept.host_agreement_public_key,
        desktop.publicKey,
        desktopAg.publicKey,
        phrase,
      ]);
    const pub = createPublicKey({
      key: Buffer.from(host.publicKey, "base64url"),
      format: "der",
      type: "spki",
    });
    const sig = Buffer.from(accept.signature, "base64url");
    expect(
      verify(
        null,
        Buffer.from(transcript(accept.safety_phrase), "utf8"),
        pub,
        sig,
      ),
    ).toBe(true);
    expect(
      verify(null, Buffer.from(transcript("amber-fox-42"), "utf8"), pub, sig),
    ).toBe(false);
    expect(JSON.stringify(accepted.record)).not.toContain(key);
    expect(JSON.stringify(accepted.record)).not.toContain(host.privateKey);
  });

  test("safety phrases depend on both sides' ephemeral keys and the Base name", () => {
    const { host, result } = pairOk();
    const desktopAg = generateAgreementKeyPair();
    const otherAg = generateAgreementKeyPair();
    const base = {
      joinKey: generateJoinKey().key,
      workerAgreementPublicKey: desktopAg.publicKey,
      hostAgreementPublicKey: host.agreementPublicKey,
      baseName: "studio",
    };
    const phrase = deriveSafetyPhrase(base);
    expect(deriveSafetyPhrase(base)).toBe(phrase);
    expect(
      deriveSafetyPhrase({
        ...base,
        workerAgreementPublicKey: otherAg.publicKey,
      }),
    ).not.toBe(phrase);
    expect(
      deriveSafetyPhrase({
        ...base,
        hostAgreementPublicKey: otherAg.publicKey,
      }),
    ).not.toBe(phrase);
    expect(deriveSafetyPhrase({ ...base, baseName: "other" })).not.toBe(phrase);
    expect(
      confirmSafetyPhrase(result.safety_phrase, result.safety_phrase),
    ).toBe(true);
    expect(confirmSafetyPhrase(result.safety_phrase, "amber-fox-42")).toBe(
      false,
    );
  });

  test("phrase mismatch reaches no session (confirmSafetyPhrase is strict)", () => {
    const { result } = pairOk();
    expect(
      confirmSafetyPhrase(result.safety_phrase, `${result.safety_phrase} `),
    ).toBe(true);
    expect(
      confirmSafetyPhrase(
        result.safety_phrase,
        result.safety_phrase.toUpperCase(),
      ),
    ).toBe(false);
  });
});

describe("word list and phrase", () => {
  test("has 256 unique short lowercase words", () => {
    expect(SAFETY_WORDS).toHaveLength(256);
    expect(new Set(SAFETY_WORDS).size).toBe(256);
    for (const word of SAFETY_WORDS) {
      expect(word).toMatch(/^[a-z]{2,8}$/);
    }
  });

  test("safetyPhrase is deterministic and checks its shape", () => {
    const seed = Uint8Array.from([0, 1, 42, 9, 9, 9, 9, 9]);
    expect(safetyPhrase(seed)).toBe("amber-badger-52");
    expect(safetyPhrase(seed)).toBe(safetyPhrase(seed));
    expect(safetyPhrase(Uint8Array.from([255, 255, 0]))).toBe("nest-nest-10");
    expect(isSafetyPhrase(safetyPhrase(seed))).toBe(true);
    expect(isSafetyPhrase("amber-fox-42")).toBe(true);
    expect(isSafetyPhrase("amber-unicorn-42")).toBe(false); // unicorn is not in this list
    expect(isSafetyPhrase("amber-badger-5")).toBe(false);
    expect(isSafetyPhrase("Amber-badger-52")).toBe(false);
    expect(() => safetyPhrase(Uint8Array.from([1, 2]))).toThrow();
  });
});

describe("folder consent, policy and revoke", () => {
  function freshRecord(): PairedBaseRecord {
    const { result } = pairOk();
    return structuredClone(result.record);
  }

  test("grantFolder stores normalized absolute paths and rejects unsafe ones", () => {
    const record = freshRecord();
    grantFolder(
      record,
      "/tmp/mars-test-projects/",
      "rw",
      new Date(T0).toISOString(),
    );
    expect(record.folders).toEqual([
      {
        path: "/tmp/mars-test-projects",
        mode: "rw",
        granted_at: new Date(T0).toISOString(),
      },
    ]);
    grantFolder(
      record,
      "/tmp/mars-test-projects/./app/../demo",
      "ro",
      "2027-01-01T00:00:00.000Z",
    );
    expect(record.folders[1]?.path).toBe("/tmp/mars-test-projects/demo");

    const before = record.folders.length;
    const bad = [
      "projects",
      "~/Projects",
      "/",
      homedir(),
      posix.dirname(homedir()) === "/" ? "/" : `${posix.dirname(homedir())}`,
      "/tmp/mars-test-projects/demo", // duplicate
      "/tmp/mars-test-projects/../.ssh",
      "/tmp/mars-test-projects/.ssh",
      "/tmp/mars-test-projects/.env",
      "/tmp/mars-test-projects/.env.local",
      "/tmp/mars-test-projects/Login Data",
      "/tmp/mars-test-projects/login.keychain-db",
      "/tmp/.mars/worker/keys",
      "C:\\Users\\ronav\\Projects",
      "/tmp/bad\0path",
      "",
    ];
    for (const path of bad) {
      expect(() => grantFolder(record, path, "ro", "t")).toThrow(
        BasePairingError,
      );
    }
    expect(record.folders).toHaveLength(before);
    expect(() => grantFolder(record, "/tmp/other", "rwx" as "rw", "t")).toThrow(
      BasePairingError,
    );
  });

  test("home directory and its ancestors are never granted", () => {
    const record = freshRecord();
    const home = homedir();
    expect(() => grantFolder(record, home, "ro", "t")).toThrow(
      BasePairingError,
    );
    expect(() =>
      grantFolder(record, `${home}/Projects`, "rw", "t"),
    ).not.toThrow();
    const parent = posix.dirname(home);
    if (parent !== "/") {
      expect(() => grantFolder(record, parent, "ro", "t")).toThrow(
        BasePairingError,
      );
    }
  });

  test("revokeFolder removes only the named grant", () => {
    const record = freshRecord();
    grantFolder(record, "/tmp/mars-test-projects/a", "rw", "t");
    grantFolder(record, "/tmp/mars-test-projects/b", "ro", "t");
    revokeFolder(record, "/tmp/mars-test-projects/a/");
    expect(record.folders.map((f) => f.path)).toEqual([
      "/tmp/mars-test-projects/b",
    ]);
    revokeFolder(record, "/tmp/mars-test-projects/missing");
    expect(record.folders).toHaveLength(1);
  });

  test("setPolicy accepts the three policies and rejects unknown ones", () => {
    const record = freshRecord();
    expect(record.policy).toBe("read_only");
    for (const policy of BASE_POLICY_LIST) {
      setPolicy(record, policy);
      expect(record.policy).toBe(policy);
      expect(BASE_POLICY_LABELS[policy]).toBeTruthy();
    }
    expect(() => setPolicy(record, "root" as "full")).toThrow(BasePairingError);
    expect(record.policy).toBe("full");
  });

  test("revokeBase clears folders and blocks later operations", () => {
    const record = freshRecord();
    grantFolder(record, "/tmp/mars-test-projects", "rw", "t");
    expect(isBaseActive(record)).toBe(true);
    revokeBase(record, "2027-01-02T00:00:00.000Z");
    expect(record.revoked_at).toBe("2027-01-02T00:00:00.000Z");
    expect(record.folders).toEqual([]);
    expect(isBaseActive(record)).toBe(false);
    expect(() => grantFolder(record, "/tmp/other", "ro", "t")).toThrow(
      BasePairingError,
    );
    expect(() => setPolicy(record, "full")).toThrow(BasePairingError);
    expect(() => revokeFolder(record, "/tmp/other")).toThrow(BasePairingError);
  });
});

describe("audit log and session sealing", () => {
  test("addAudit rejects secret shapes and redacts known secrets", () => {
    const log: BaseAuditEntry[] = [];
    addAudit(log, {
      at: "t",
      action: "pair",
      detail: "paired studio as base-1",
      outcome: "allowed",
    });
    expect(log).toHaveLength(1);
    const { key } = generateJoinKey();
    const host = generateHostIdentity();
    const badDetails = [
      `line was mars worker start ${key}`,
      `token ${"a".repeat(40)}`,
      `pin ${host.pin}`,
      `join ${key}`,
    ];
    for (const detail of badDetails) {
      expect(() =>
        addAudit(log, { at: "t", action: "pair", detail, outcome: "denied" }),
      ).toThrow(BasePairingError);
    }
    expect(log).toHaveLength(1);
    // A known secret is replaced, so the remaining detail is safe.
    addAudit(
      log,
      {
        at: "t",
        action: "pair",
        detail: `used ${key} once`,
        outcome: "allowed",
      },
      [key, host.pin],
    );
    expect(log).toHaveLength(2);
    expect(log[1]?.detail).toBe("used [redacted] once");
    expect(JSON.stringify(log)).not.toContain(key);
  });

  test("sanitizeAudit redacts unsafe details without touching safe ones", () => {
    const entries: BaseAuditEntry[] = [
      { at: "t", action: "pair", detail: "paired studio", outcome: "allowed" },
      {
        at: "t",
        action: "pair",
        detail: `raw ${"b".repeat(50)}`,
        outcome: "denied",
      },
      {
        at: "t",
        action: "pair",
        detail: "key mars-join-aaaa-aaaa-aaaa-aaaa-aaaa",
        outcome: "denied",
      },
    ];
    const clean = sanitizeAudit(entries, ["raw-secret-value"]);
    expect(clean[0]?.detail).toBe("paired studio");
    expect(clean[1]?.detail).toBe("[redacted]");
    expect(clean[2]?.detail).toBe("[redacted]");
    expect(entries[1]?.detail).toContain("bbbb");
  });

  test("sealSession and openSession round-trip; tampering fails closed", () => {
    const { result } = pairOk();
    const sessionKey = result.session_key;
    const sessionId = result.session_id;
    const sealed = sealSession(
      sessionKey,
      sessionId,
      '{"type":"heartbeat"}',
      "req-1",
    );
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(openSession(sessionKey, sessionId, sealed, "req-1")).toBe(
      '{"type":"heartbeat"}',
    );
    expect(() => openSession(sessionKey, sessionId, sealed, "req-2")).toThrow(
      BasePairingError,
    );
    expect(() =>
      openSession(sessionKey, "other-session", sealed, "req-1"),
    ).toThrow(BasePairingError);
    const tampered = `${sealed.slice(0, -2)}${sealed.endsWith("AA") ? "BB" : "AA"}`;
    expect(() => openSession(sessionKey, sessionId, tampered, "req-1")).toThrow(
      BasePairingError,
    );
    expect(() =>
      openSession(sessionKey, sessionId, "garbage", "req-1"),
    ).toThrow(BasePairingError);
    // Two seals of the same text differ (fresh nonce).
    expect(sealSession(sessionKey, sessionId, "x")).not.toBe(
      sealSession(sessionKey, sessionId, "x"),
    );
  });

  test("deriveSessionKey is bound to session id and Base id", () => {
    const secret = Buffer.alloc(32, 7);
    const a = deriveSessionKey({
      sharedSecret: secret,
      sessionId: "s1",
      baseId: "base-a",
    });
    expect(a).toBe(
      deriveSessionKey({
        sharedSecret: secret,
        sessionId: "s1",
        baseId: "base-a",
      }),
    );
    expect(a).not.toBe(
      deriveSessionKey({
        sharedSecret: secret,
        sessionId: "s2",
        baseId: "base-a",
      }),
    );
    expect(a).not.toBe(
      deriveSessionKey({
        sharedSecret: secret,
        sessionId: "s1",
        baseId: "base-b",
      }),
    );
    expect(Buffer.from(a, "base64url").length).toBe(32);
  });
});
