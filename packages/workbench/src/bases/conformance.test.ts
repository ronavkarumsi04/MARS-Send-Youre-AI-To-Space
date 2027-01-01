/**
 * Shared Bases conformance suite (B1/B2): pairing, worker file access and
 * execute approvals working together in-process, with no sockets.
 *
 * The suite runs the same story the protocol doc describes: host issues a
 * one-time join key, worker checks the host pin before revealing the key, both
 * sides derive the safety phrase, the Base starts locked down, the user grants
 * a folder and a policy, files are read/written with hash verification, and a
 * command runs only after local consent and a user approval.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  approve,
  type BaseSessionState,
  canStart,
  consumeApproval,
  createBaseSession,
  disconnect,
  EXEC_ERRORS,
  type ExecRequest,
  executeApproved,
  HEARTBEAT_STALE_MS,
  heartbeat,
  isBaseSessionRevoked,
  isStale,
  LOCAL_USER,
  reconnect,
  requestApproval,
  resumeBase,
  revokeBaseSession,
  setLocalConsent,
  startOnce,
  stopEverything,
} from "./execute";
import {
  type AgreementKeyPair,
  BasePairingError,
  buildJoinCommand,
  confirmSafetyPhrase,
  deriveSafetyPhrase,
  generateAgreementKeyPair,
  generateHostIdentity,
  grantFolder,
  hashJoinKey,
  isBaseActive,
  JOIN_KEY_TTL_MS,
  JoinKeyStore,
  openSession,
  PAIRING_ERROR_MESSAGES,
  type PairingErrorCode,
  type PairingResult,
  pairWithHost,
  revokeBase,
  sealSession,
  setPolicy,
} from "./pairing";
import type { PairedBaseRecord } from "./types";
import {
  BaseWorkerError,
  BaseWorkspace,
  WORKER_ERRORS,
  type WorkerErrorCode,
} from "./worker";

const T0 = 1_760_000_000_000;
const ISO = new Date(T0).toISOString();
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mars-base-conf-"));
  roots.push(root);
  return root;
}

function flipPin(pin: string): string {
  const hex = pin.replace(/-/g, "");
  const first = Number.parseInt(hex[0] ?? "0", 16) ^ 1;
  const flipped = `${first.toString(16)}${hex.slice(1)}`;
  return (flipped.match(/.{4}/g) ?? []).join("-");
}

interface PairedFixture {
  host: ReturnType<typeof generateHostIdentity>;
  store: JoinKeyStore;
  key: string;
  line: string;
  result: Extract<PairingResult, { ok: true }>;
  desktopAgreement: AgreementKeyPair;
}

function pairBase(options: { baseName?: string; nowMs?: number } = {}) {
  const nowMs = options.nowMs ?? T0;
  const host = generateHostIdentity();
  const store = new JoinKeyStore(() => nowMs);
  const { key } = store.issue();
  const line = buildJoinCommand({
    key,
    host: "127.0.0.1:7443",
    pin: host.pin,
  });
  const desktopAgreement = generateAgreementKeyPair();
  const result = pairWithHost({
    joinLine: line,
    hostIdentity: host,
    store,
    nowMs,
    baseName: options.baseName ?? "studio",
    deviceName: "Ronav's desktop",
    desktopAgreement,
  });
  if (!result.ok) throw new Error(`pairing fixture failed: ${result.error}`);
  return { host, store, key, line, result, desktopAgreement };
}

function expectPairFail(
  result: PairingResult,
  error: PairingErrorCode,
): Extract<PairingResult, { ok: false }> {
  if (result.ok) throw new Error(`expected pairing failure: ${error}`);
  expect(result.error).toBe(error);
  expect(result.message).toBe(PAIRING_ERROR_MESSAGES[error]);
  return result;
}

async function expectWorkerError(
  action: Promise<unknown>,
  code: WorkerErrorCode,
): Promise<BaseWorkerError> {
  let caught: unknown;
  try {
    await action;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BaseWorkerError);
  const err = caught as BaseWorkerError;
  expect(err.code).toBe(code);
  expect(err.message).toBe(WORKER_ERRORS[code]);
  return err;
}

function expectPairingError(fn: () => unknown, code: PairingErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BasePairingError);
  expect((caught as BasePairingError).code).toBe(code);
  expect((caught as BasePairingError).message).toBe(
    PAIRING_ERROR_MESSAGES[code],
  );
}

function makeRequest(
  state: BaseSessionState,
  cwd: string,
  overrides: Partial<ExecRequest> = {},
): ExecRequest {
  return {
    session_id: state.session_id,
    request_id: "req-1",
    command: "bun test",
    cwd,
    purpose: "Run the unit tests",
    ...overrides,
  };
}

async function setupWorkspace(options: { policy?: boolean } = {}) {
  const root = await tempRoot();
  const work = join(root, "work");
  const outside = join(root, "outside");
  await mkdir(work);
  await mkdir(outside);
  const fixture = pairBase();
  const record = fixture.result.record;
  grantFolder(record, work, "rw", ISO);
  if (options.policy !== false) setPolicy(record, "full");
  return { root, work, outside, record, fixture };
}

function fullSession(record: PairedBaseRecord): BaseSessionState {
  const created = createBaseSession(record, T0);
  if (!created.ok) throw new Error(`session fixture failed: ${created.error}`);
  const consent = setLocalConsent(created.state, true, LOCAL_USER, T0);
  if (!consent.ok) throw new Error("consent fixture failed");
  return created.state;
}

describe("B1 pairing and join key", () => {
  test("happy path: pair, grant a folder, write/read/diff, approve and execute, burn the approval", async () => {
    const { work, record, fixture } = await setupWorkspace();
    const { result, host, key, desktopAgreement } = fixture;

    // The Base record starts locked down.
    expect(record.folders).toHaveLength(1);
    expect(record.policy).toBe("full");
    expect(isBaseActive(record)).toBe(true);
    expect(result.safety_phrase).toBe(record.safety_phrase);
    expect(
      confirmSafetyPhrase(result.safety_phrase, record.safety_phrase),
    ).toBe(true);
    expect(
      deriveSafetyPhrase({
        joinKey: key,
        workerAgreementPublicKey: desktopAgreement.publicKey,
        hostAgreementPublicKey: host.agreementPublicKey,
        baseName: "studio",
      }),
    ).toBe(result.safety_phrase);
    const steps = result.steps.map((step) => `${step.step}:${step.outcome}`);
    expect(steps).toContain("pin_check:ok");
    expect(steps.indexOf("pin_check:ok")).toBeLessThan(
      steps.indexOf("pair_request:ok"),
    );
    expect(steps).toContain("phrase_check:ok");
    expect(steps).toContain("session:ok");

    // Worker: hash-verified file access and audit.
    const workspace = new BaseWorkspace({
      baseId: record.base_id,
      folders: record.folders,
      policy: record.policy,
      record,
      now: () => ISO,
    });
    const beforeHash = await workspace.treeHash();
    const file = join(work, "hello.txt");
    const written = await workspace.write(file, "hello base\n");
    expect(written.changed).toBe(true);
    expect(written.sha256).toHaveLength(64);
    const read = await workspace.read(file);
    expect(read.text).toBe("hello base\n");
    expect(read.sha256).toBe(written.sha256);
    const afterHash = await workspace.treeHash();
    expect(afterHash).not.toBe(beforeHash);
    const diff = await workspace.diff();
    expect(diff.files.map((entry) => [entry.path, entry.status])).toEqual([
      [file, "added"],
    ]);
    const workerAudit = await workspace.auditLog();
    expect(
      workerAudit.some(
        (entry) => entry.action === "fs_write" && entry.outcome === "allowed",
      ),
    ).toBe(true);
    expect(
      workerAudit.some(
        (entry) => entry.action === "fs_read" && entry.outcome === "allowed",
      ),
    ).toBe(true);

    // Execute: local consent, user approval, one run, burned approval.
    const state = fullSession(record);
    const req = makeRequest(state, work);
    const requested = requestApproval(state, req, T0);
    if (!requested.ok) throw new Error(`approval failed: ${requested.error}`);
    const token = requested.token;

    const rover = approve(state, token, "rover", T0 + 1_000);
    expect(rover.ok).toBe(false);
    if (!rover.ok) expect(rover.error).toBe(EXEC_ERRORS.userOnly);

    const approved = approve(state, token, LOCAL_USER, T0 + 2_000);
    if (!approved.ok) throw new Error(`approve failed: ${approved.error}`);

    const runnerCalls: Array<{ command: string; cwd: string }> = [];
    const executed = await executeApproved(state, token, req, {
      nowMs: T0 + 3_000,
      env: { API_KEY: "super-secret-value-123" },
      maxOutputBytes: 1024,
      runner: async (input) => {
        runnerCalls.push({ command: input.command, cwd: input.cwd });
        return { exitCode: 0, stdout: "ok 3 tests\n", stderr: "" };
      },
    });
    if (!executed.ok) throw new Error(`exec failed: ${executed.error}`);
    expect(executed.approval_burned).toBe(true);
    expect(executed.result.exit_code).toBe(0);
    expect(executed.result.stdout).toBe("ok 3 tests\n");
    expect(executed.result.timed_out).toBe(false);
    expect(runnerCalls).toEqual([{ command: "bun test", cwd: work }]);

    // The approval is single use.
    const again = consumeApproval(state, token, req, T0 + 4_000);
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error).toBe(EXEC_ERRORS.approvalAlreadyUsed);
    }
    const rerun = await executeApproved(state, token, req, {
      nowMs: T0 + 4_100,
      runner: async () => {
        throw new Error("must not run");
      },
    });
    expect(rerun.ok).toBe(false);
    expect(rerun.approval_burned).toBe(false);

    const sessionAudit = state.audit;
    expect(
      sessionAudit.some(
        (entry) =>
          entry.action === "exec_approve" && entry.outcome === "allowed",
      ),
    ).toBe(true);
    expect(
      sessionAudit.some(
        (entry) =>
          entry.action === "exec_approve" && entry.outcome === "denied",
      ),
    ).toBe(true);
    expect(
      sessionAudit.some(
        (entry) => entry.action === "exec" && entry.outcome === "allowed",
      ),
    ).toBe(true);
  });

  test("a newly paired record has no folders and a read-only policy, and bad grants fail", async () => {
    const { result, key, host } = pairBase({ baseName: "field-base" });
    const record = result.record;
    expect(record.folders).toEqual([]);
    expect(record.policy).toBe("read_only");
    expect(record.revoked_at).toBeNull();
    expect(record.name).toBe("field-base");
    expect(record.version).toBe(1);
    expect(
      confirmSafetyPhrase(record.safety_phrase, result.safety_phrase),
    ).toBe(true);

    // The record holds public keys only; no secret leaks into it.
    const text = JSON.stringify(record);
    expect(text).not.toContain(key);
    expect(text).not.toContain(result.session_key);
    expect(text).not.toContain(host.privateKey);
    expect(text).not.toContain(host.agreementPrivateKey);

    const root = await tempRoot();
    const work = join(root, "work");
    await mkdir(work);
    expectPairingError(
      () => grantFolder(record, "relative/folder", "rw", ISO),
      "invalid_folder",
    );
    expectPairingError(
      () => grantFolder(record, `~${work}`, "rw", ISO),
      "invalid_folder",
    );
    expectPairingError(
      () => grantFolder(record, homedir(), "rw", ISO),
      "invalid_folder",
    );
    expect(record.folders).toEqual([]);
    grantFolder(record, work, "ro", ISO);
    expect(record.folders).toEqual([
      { path: work, mode: "ro", granted_at: ISO },
    ]);
    expectPairingError(
      () => grantFolder(record, work, "rw", ISO),
      "invalid_folder",
    );
    expect(record.folders).toHaveLength(1);
  });

  test("a wrong pin gives zero access: the join key is never sent, kept unused, and no record exists", () => {
    const host = generateHostIdentity();
    const store = new JoinKeyStore(() => T0);
    const { key } = store.issue();
    const badPin = flipPin(host.pin);

    // Pin typed out of band disagrees with the line: stop before anything else.
    const line = buildJoinCommand({
      key,
      host: "127.0.0.1:7443",
      pin: host.pin,
    });
    const typed = expectPairFail(
      pairWithHost({
        joinLine: line,
        hostIdentity: host,
        store,
        pinFromUser: badPin,
        nowMs: T0,
      }),
      "host_pin_mismatch",
    );
    expect(typed.join_key_sent).toBe(false);
    expect(typed.steps).toEqual([
      { step: "parse_line", outcome: "ok" },
      { step: "pin_check", outcome: "denied" },
    ]);
    expect(JSON.stringify(typed)).not.toContain(key);
    expect(typed.audit).toEqual([]);
    expect(store.has(key, T0)).toBe(true);

    // Pin inside the line points at the wrong host key: same fail-closed stop.
    const wrongLine = buildJoinCommand({
      key,
      host: "127.0.0.1:7443",
      pin: badPin,
    });
    const mismatch = expectPairFail(
      pairWithHost({
        joinLine: wrongLine,
        hostIdentity: host,
        store,
        nowMs: T0,
      }),
      "host_pin_mismatch",
    );
    expect(mismatch.join_key_sent).toBe(false);
    expect(mismatch.steps.some((s) => s.step === "pair_request")).toBe(false);
    expect(JSON.stringify(mismatch)).not.toContain(key);
    expect(store.toJSON().entries.every((entry) => entry.used === false)).toBe(
      true,
    );
    expect(store.has(key, T0)).toBe(true);
    expect(store.toJSON().entries).toHaveLength(1);
  });

  test("a join key works once, expires after 15 minutes, and the store keeps only its hash", () => {
    const { host, store, key, line, result } = pairBase();
    expect(key).toMatch(/^mars-join-(?:[a-z2-7]{4}-){7}[a-z2-7]{4}$/);
    expect(line).toContain(`--pin ${host.pin}`);
    expect(store.has(key, T0)).toBe(false);

    const reused = expectPairFail(
      pairWithHost({
        joinLine: line,
        hostIdentity: host,
        store,
        nowMs: T0 + 1,
        baseName: "studio",
        deviceName: "Ronav's desktop",
      }),
      "join_key_used",
    );
    expect(reused.join_key_sent).toBe(true);
    expect(reused.audit.some((entry) => entry.outcome === "denied")).toBe(true);
    expect(JSON.stringify(reused)).not.toContain(key);

    const storeText = JSON.stringify(store.toJSON());
    expect(storeText).toContain(hashJoinKey(key));
    expect(storeText).not.toContain(key);
    expect(JSON.stringify(store)).not.toContain(key);
    expect(JSON.stringify(result)).not.toContain(key);

    const host2 = generateHostIdentity();
    const store2 = new JoinKeyStore(() => T0);
    const { key: key2 } = store2.issue();
    const line2 = buildJoinCommand({
      key: key2,
      host: "127.0.0.1:7443",
      pin: host2.pin,
    });
    const before = pairWithHost({
      joinLine: line2,
      hostIdentity: host2,
      store: store2,
      nowMs: T0 + JOIN_KEY_TTL_MS,
    });
    const expired = expectPairFail(before, "join_key_expired");
    expect(expired.join_key_sent).toBe(true);
    expect(store2.has(key2, T0)).toBe(false);
  });

  test("tampered or changed host keys fail closed and produce a different safety phrase", () => {
    const fixture = pairBase();
    const { host, store, key, line, result, desktopAgreement } = fixture;
    const other = generateHostIdentity();

    // Stored host key from an earlier pairing does not match: stop before the secret.
    const store2 = new JoinKeyStore(() => T0);
    const { key: key2 } = store2.issue();
    const line2 = buildJoinCommand({
      key: key2,
      host: "127.0.0.1:7443",
      pin: other.pin,
    });
    const changed = expectPairFail(
      pairWithHost({
        joinLine: line2,
        hostIdentity: other,
        store: store2,
        expectedHostPublicKey: host.publicKey,
        nowMs: T0,
      }),
      "host_key_changed",
    );
    expect(changed.join_key_sent).toBe(false);
    expect(changed.steps).toEqual([
      { step: "parse_line", outcome: "ok" },
      { step: "host_key_check", outcome: "denied" },
    ]);
    expect(changed.steps.some((s) => s.step === "pair_request")).toBe(false);
    expect(store2.has(key2, T0)).toBe(true);

    // Old pin cannot be reused with a new host agreement key.
    const store3 = new JoinKeyStore(() => T0);
    const { key: key3 } = store3.issue();
    const tamperedLine = buildJoinCommand({
      key: key3,
      host: "127.0.0.1:7443",
      pin: host.pin,
    });
    const tampered = expectPairFail(
      pairWithHost({
        joinLine: tamperedLine,
        hostIdentity: {
          ...other,
          pin: host.pin,
        },
        store: store3,
        nowMs: T0,
      }),
      "host_pin_mismatch",
    );
    expect(tampered.join_key_sent).toBe(false);

    // The safety phrase binds the host agreement key: a swapped key changes it.
    const original = deriveSafetyPhrase({
      joinKey: key,
      workerAgreementPublicKey: desktopAgreement.publicKey,
      hostAgreementPublicKey: host.agreementPublicKey,
      baseName: "studio",
    });
    const swapped = deriveSafetyPhrase({
      joinKey: key,
      workerAgreementPublicKey: desktopAgreement.publicKey,
      hostAgreementPublicKey: other.agreementPublicKey,
      baseName: "studio",
    });
    expect(original).toBe(result.safety_phrase);
    expect(swapped).not.toBe(result.safety_phrase);

    // Sealed session frames need the derived session key and the right session.
    const sealed = sealSession(result.session_key, result.session_id, "ping");
    expect(openSession(result.session_key, result.session_id, sealed)).toBe(
      "ping",
    );
    expectPairingError(
      () => openSession(result.session_key, result.session_id, `${sealed}x`),
      "bad_ciphertext",
    );
    expectPairingError(
      () => openSession(result.session_key, "another-session", sealed),
      "bad_ciphertext",
    );
  });
});

describe("B1/B2 worker file access and audit", () => {
  test("confinement refuses escapes, secrets, device paths, symlinks and ro folders, and logs denials", async () => {
    const root = await tempRoot();
    const work = join(root, "work");
    const ro = join(root, "ro");
    const outside = join(root, "outside");
    await mkdir(work);
    await mkdir(ro);
    await mkdir(outside);
    await writeFile(join(work, ".env"), "API_KEY=super-secret-value\n");
    await writeFile(join(work, "notes.txt"), "notes\n");
    await writeFile(join(outside, "secret.txt"), "outside secret\n");
    await symlink(outside, join(work, "link"));

    const fixture = pairBase();
    const record = fixture.result.record;
    grantFolder(record, work, "rw", ISO);
    grantFolder(record, ro, "ro", ISO);
    setPolicy(record, "read_write");
    const workspace = new BaseWorkspace({
      baseId: record.base_id,
      folders: record.folders,
      policy: record.policy,
      record,
      now: () => ISO,
    });

    await expectWorkerError(workspace.read(join(work, ".env")), "secretFile");
    await expectWorkerError(
      workspace.write(join(outside, "escape.txt"), "x"),
      "outsideGrant",
    );
    await expectWorkerError(
      workspace.write(join(work, "..", "outside", "escape.txt"), "x"),
      "outsideGrant",
    );
    await expectWorkerError(
      workspace.write(join(work, "link", "x.txt"), "x"),
      "symlinkDenied",
    );
    await expectWorkerError(
      workspace.read(join(work, "link", "secret.txt")),
      "symlinkDenied",
    );
    await expectWorkerError(workspace.read("/dev/null"), "devicePath");
    await expectWorkerError(
      workspace.write("relative.txt", "x"),
      "invalidPath",
    );
    await expectWorkerError(
      workspace.write(join(ro, "new.txt"), "x"),
      "readOnlyFolder",
    );

    // Allowed operations still work beside the refusals.
    const notes = await workspace.read(join(work, "notes.txt"));
    expect(notes.text).toBe("notes\n");
    const created = await workspace.write(join(work, "new.txt"), "new\n");
    expect(created.changed).toBe(true);

    const audit = await workspace.auditLog();
    const denied = audit.filter((entry) => entry.outcome === "denied");
    expect(
      denied.some(
        (entry) =>
          entry.action === "fs_read" && entry.detail.includes("secretFile"),
      ),
    ).toBe(true);
    expect(
      denied.some(
        (entry) =>
          entry.action === "fs_write" && entry.detail.includes("outsideGrant"),
      ),
    ).toBe(true);
    expect(
      denied.some(
        (entry) =>
          entry.action === "fs_write" &&
          entry.detail.includes("readOnlyFolder"),
      ),
    ).toBe(true);
    expect(denied.some((entry) => entry.detail.includes("symlinkDenied"))).toBe(
      true,
    );
    expect(denied.some((entry) => entry.detail.includes("devicePath"))).toBe(
      true,
    );
    expect(
      audit.some(
        (entry) => entry.action === "fs_read" && entry.outcome === "allowed",
      ),
    ).toBe(true);
    const auditText = JSON.stringify(audit);
    expect(auditText).not.toContain("super-secret-value");
    expect(auditText).not.toContain("outside secret");
  });

  test("policy gates: read_only and read_write refuse execute; full requires consent and a user approval", async () => {
    const root = await tempRoot();
    const work = join(root, "work");
    await mkdir(work);
    await writeFile(join(work, "seed.txt"), "seed\n");

    const fixture = pairBase();
    const record = fixture.result.record;
    grantFolder(record, work, "rw", ISO);
    expect(record.policy).toBe("read_only");

    const workspace = new BaseWorkspace({
      baseId: record.base_id,
      folders: record.folders,
      policy: record.policy,
      record,
      now: () => ISO,
    });
    // read_only: reading works, writing fails with policyDenied.
    expect((await workspace.read(join(work, "seed.txt"))).text).toBe("seed\n");
    await expectWorkerError(
      workspace.write(join(work, "blocked.txt"), "x"),
      "policyDenied",
    );

    const readOnlySession = createBaseSession(record, T0);
    if (!readOnlySession.ok) throw new Error("session failed");
    expect(
      setLocalConsent(readOnlySession.state, true, LOCAL_USER, T0).ok,
    ).toBe(true);
    const roExec = requestApproval(
      readOnlySession.state,
      makeRequest(readOnlySession.state, work),
      T0,
    );
    expect(roExec.ok).toBe(false);
    if (!roExec.ok) expect(roExec.error).toBe(EXEC_ERRORS.policy);

    // read_write: files can change, commands still refused.
    setPolicy(record, "read_write");
    workspace.applyPolicy("read_write");
    const written = await workspace.write(join(work, "second.txt"), "two\n");
    expect(written.changed).toBe(true);
    const rwSession = createBaseSession(record, T0);
    if (!rwSession.ok) throw new Error("session failed");
    expect(setLocalConsent(rwSession.state, true, LOCAL_USER, T0).ok).toBe(
      true,
    );
    const rwExec = requestApproval(
      rwSession.state,
      makeRequest(rwSession.state, work),
      T0,
    );
    expect(rwExec.ok).toBe(false);
    if (!rwExec.ok) expect(rwExec.error).toBe(EXEC_ERRORS.policy);

    // full: consent is user-only, then a user approval is required.
    setPolicy(record, "full");
    workspace.applyPolicy("full");
    const state = createBaseSession(record, T0);
    if (!state.ok) throw new Error("session failed");
    const req = makeRequest(state.state, work);

    const noConsent = requestApproval(state.state, req, T0);
    expect(noConsent.ok).toBe(false);
    if (!noConsent.ok) expect(noConsent.error).toBe(EXEC_ERRORS.consent);

    const roverConsent = setLocalConsent(state.state, true, "rover", T0);
    expect(roverConsent.ok).toBe(false);
    if (!roverConsent.ok) expect(roverConsent.error).toBe(EXEC_ERRORS.userOnly);
    expect(state.state.local_consent).toBe(false);

    expect(setLocalConsent(state.state, true, LOCAL_USER, T0).ok).toBe(true);
    const requested = requestApproval(state.state, req, T0);
    if (!requested.ok) throw new Error("approval failed");
    const roverApprove = approve(state.state, requested.token, "rover", T0 + 1);
    expect(roverApprove.ok).toBe(false);
    if (!roverApprove.ok) {
      expect(roverApprove.error).toBe(EXEC_ERRORS.userOnly);
    }

    // Still pending after the refused Rover attempt: the user can approve.
    const userApprove = approve(
      state.state,
      requested.token,
      LOCAL_USER,
      T0 + 2,
    );
    expect(userApprove.ok).toBe(true);
    const executed = await executeApproved(state.state, requested.token, req, {
      nowMs: T0 + 3,
      runner: async () => ({ exitCode: 0, stdout: "done\n", stderr: "" }),
    });
    expect(executed.ok).toBe(true);
  });

  test("revoke clears folders and new worker and session instances fail closed", async () => {
    const { work, record } = await setupWorkspace();
    const workspace = new BaseWorkspace({
      baseId: record.base_id,
      folders: record.folders,
      policy: record.policy,
      record,
      now: () => ISO,
    });
    const file = join(work, "keep.txt");
    expect((await workspace.write(file, "before\n")).changed).toBe(true);

    // A live workspace and a live session exist before the revoke.
    const liveWorkspace = new BaseWorkspace({
      baseId: record.base_id,
      folders: record.folders,
      policy: record.policy,
      record,
      now: () => ISO,
    });
    const liveFile = join(work, "live.txt");
    expect((await liveWorkspace.write(liveFile, "live\n")).changed).toBe(true);
    const live = fullSession(record);
    const liveRequest = makeRequest(live, work);
    const pendingOne = requestApproval(live, liveRequest, T0);
    if (!pendingOne.ok) throw new Error("live approval failed");
    const pendingTwo = requestApproval(live, liveRequest, T0 + 1);
    if (!pendingTwo.ok) throw new Error("second live approval failed");
    const approved = approve(live, pendingOne.token, LOCAL_USER, T0 + 2);
    expect(approved.ok).toBe(true);

    revokeBase(record, ISO);
    expect(isBaseActive(record)).toBe(false);
    expect(record.folders).toEqual([]);
    expect(record.revoked_at).toBe(ISO);

    // The live workspace fails closed on the next call and logs the denial.
    expect(liveWorkspace.isRevoked).toBe(true);
    await expectWorkerError(liveWorkspace.read(liveFile), "revoked");
    await expectWorkerError(
      liveWorkspace.write(join(work, "after.txt"), "x"),
      "revoked",
    );
    const liveAudit = await liveWorkspace.auditLog();
    expect(
      liveAudit.some(
        (entry) => entry.outcome === "denied" && entry.action === "fs_read",
      ),
    ).toBe(true);

    // The live session sees the revoked record on the next check.
    expect(isBaseSessionRevoked(live)).toBe(true);
    expect(canStart(live)).toBe(false);
    expect(heartbeat(live, T0 + 3)).toBe(false);
    const reqAfter = requestApproval(live, liveRequest, T0 + 4);
    expect(reqAfter.ok).toBe(false);
    if (!reqAfter.ok) expect(reqAfter.error).toBe(EXEC_ERRORS.revoked);
    const approveAfter = approve(live, pendingTwo.token, LOCAL_USER, T0 + 5);
    expect(approveAfter.ok).toBe(false);
    if (!approveAfter.ok) expect(approveAfter.error).toBe(EXEC_ERRORS.revoked);
    const execAfter = await executeApproved(
      live,
      pendingOne.token,
      liveRequest,
      {
        nowMs: T0 + 6,
        runner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    );
    expect(execAfter.ok).toBe(false);
    if (!execAfter.ok) expect(execAfter.error).toBe(EXEC_ERRORS.revoked);
    const startAfter = await startOnce(
      live,
      "start-after-revoke",
      async () => "nope",
      T0 + 7,
    );
    expect(startAfter.ok).toBe(false);
    if (!startAfter.ok) expect(startAfter.error).toBe(EXEC_ERRORS.revoked);
    expect(
      live.audit.some(
        (entry) =>
          entry.outcome === "denied" && entry.detail.includes("revoked"),
      ),
    ).toBe(true);

    const reopened = new BaseWorkspace({
      baseId: record.base_id,
      folders: record.folders,
      policy: record.policy,
      record,
      now: () => ISO,
    });
    await expectWorkerError(reopened.read(file), "revoked");
    await expectWorkerError(
      reopened.write(join(work, "x.txt"), "x"),
      "revoked",
    );
    const session = createBaseSession(record, T0);
    expect(session.ok).toBe(false);
    if (!session.ok) expect(session.error).toBe(EXEC_ERRORS.revoked);
  });

  test("revokeBaseSession cuts a live session at once and cancels open approvals", async () => {
    const { work, record } = await setupWorkspace();
    const live = fullSession(record);
    const req = makeRequest(live, work);
    const pending = requestApproval(live, req, T0);
    if (!pending.ok) throw new Error("approval failed");

    revokeBaseSession(live, T0 + 1_000);
    expect(live.revoked).toBe(true);
    expect(live.connected).toBe(false);
    expect(live.pending_approvals.size).toBe(0);
    expect(canStart(live)).toBe(false);
    expect(isBaseSessionRevoked(live)).toBe(true);
    expect(reconnect(live, T0 + 2_000).ok).toBe(false);
    const mediated = consumeApproval(live, pending.token, req, T0 + 3_000);
    expect(mediated.ok).toBe(false);
    const started = await startOnce(
      live,
      "start-after-cut",
      async () => "x",
      T0 + 4_000,
    );
    expect(started.ok).toBe(false);
    expect(
      live.audit.some(
        (entry) => entry.action === "revoke" && entry.outcome === "allowed",
      ),
    ).toBe(true);
  });
});

describe("B1/B2 session lifecycle, approvals and secret hygiene", () => {
  test("stop everything cancels pending approvals and blocks starts; a lost start is never retried; a new session starts clean", async () => {
    const { work, record } = await setupWorkspace();
    const state = fullSession(record);
    const req = makeRequest(state, work);
    const requested = requestApproval(state, req, T0);
    if (!requested.ok) throw new Error("approval failed");

    let runs = 0;
    const first = await startOnce(state, "start-1", async () => {
      runs++;
      return "started";
    });
    expect(first.ok).toBe(true);
    expect(first.reused).toBe(false);
    const duplicate = await startOnce(state, "start-1", async () => {
      runs++;
      return "started again";
    });
    expect(duplicate.ok).toBe(true);
    expect(duplicate.reused).toBe(true);
    expect(runs).toBe(1);

    stopEverything(state, T0 + 1_000);
    expect(state.stopped).toBe(true);
    expect(state.connected).toBe(false);
    expect(state.pending_approvals.size).toBe(0);
    expect(canStart(state)).toBe(false);

    const afterStopApprove = approve(
      state,
      requested.token,
      LOCAL_USER,
      T0 + 1_100,
    );
    expect(afterStopApprove.ok).toBe(false);
    if (!afterStopApprove.ok) {
      expect(afterStopApprove.error).toBe(EXEC_ERRORS.approvalNotFound);
    }
    const afterStopExec = await executeApproved(state, requested.token, req, {
      nowMs: T0 + 1_200,
      runner: async () => ({ exitCode: 0, stdout: "no", stderr: "" }),
    });
    expect(afterStopExec.ok).toBe(false);

    const reconnectAfterStop = reconnect(state, T0 + 1_300);
    expect(reconnectAfterStop.ok).toBe(false);
    if (!reconnectAfterStop.ok) {
      expect(reconnectAfterStop.error).toBe(EXEC_ERRORS.stopped);
    }
    const resumeAfterStop = resumeBase(state, T0 + 1_400);
    expect(resumeAfterStop.ok).toBe(false);
    if (!resumeAfterStop.ok) {
      expect(resumeAfterStop.error).toBe(EXEC_ERRORS.stopped);
    }

    // The same start key still returns the first outcome and never runs again.
    const replay = await startOnce(state, "start-1", async () => {
      runs++;
      return "should not run";
    });
    expect(replay.ok).toBe(true);
    expect(replay.reused).toBe(true);
    expect(runs).toBe(1);
    const freshKey = await startOnce(state, "start-2", async () => {
      runs++;
      return "no";
    });
    expect(freshKey.ok).toBe(false);
    expect(freshKey.error).toBe(EXEC_ERRORS.stopped);
    expect(runs).toBe(1);

    const audit = state.audit;
    expect(
      audit.some(
        (entry) =>
          entry.action === "stop_everything" && entry.outcome === "allowed",
      ),
    ).toBe(true);

    // A new session from the same record starts locked down again and works.
    const next = createBaseSession(record, T0 + 2_000);
    if (!next.ok) throw new Error("new session failed");
    expect(next.state.local_consent).toBe(false);
    expect(canStart(next.state)).toBe(true);
    const noConsent = await startOnce(next.state, "start-1", async () => {
      runs++;
      return "x";
    });
    expect(noConsent.ok).toBe(true);
    expect(noConsent.reused).toBe(false);
    expect(runs).toBe(2);
    expect(setLocalConsent(next.state, true, LOCAL_USER, T0 + 2_100).ok).toBe(
      true,
    );
    const nextReq = makeRequest(next.state, work, { request_id: "req-2" });
    const nextApproval = requestApproval(next.state, nextReq, T0 + 2_200);
    expect(nextApproval.ok).toBe(true);
  });

  test("heartbeat, disconnect and reconnect cancel approvals and never rerun a lost start", async () => {
    const { work, record } = await setupWorkspace();
    const state = fullSession(record);
    const req = makeRequest(state, work);

    expect(heartbeat(state, T0)).toBe(true);
    expect(isStale(state, T0 + HEARTBEAT_STALE_MS)).toBe(false);
    expect(isStale(state, T0 + HEARTBEAT_STALE_MS + 1)).toBe(true);
    expect(heartbeat(state, T0 + HEARTBEAT_STALE_MS + 1)).toBe(true);
    expect(isStale(state, T0 + HEARTBEAT_STALE_MS + 1)).toBe(false);

    let runs = 0;
    const started = await startOnce(state, "key-A", async () => {
      runs++;
      return "done";
    });
    expect(started.ok).toBe(true);
    expect(runs).toBe(1);

    const requested = requestApproval(state, req, T0 + 1);
    if (!requested.ok) throw new Error("approval failed");
    disconnect(state);
    expect(state.connected).toBe(false);
    expect(state.pending_approvals.size).toBe(0);
    expect(canStart(state)).toBe(false);
    expect(isStale(state, T0 + 2)).toBe(true);
    const approveWhileDown = approve(
      state,
      requested.token,
      LOCAL_USER,
      T0 + 2,
    );
    expect(approveWhileDown.ok).toBe(false);
    if (!approveWhileDown.ok) {
      expect(approveWhileDown.error).toBe(EXEC_ERRORS.approvalNotFound);
    }
    const startWhileDown = await startOnce(state, "key-B", async () => {
      runs++;
      return "no";
    });
    expect(startWhileDown.ok).toBe(false);
    expect(startWhileDown.error).toBe(EXEC_ERRORS.notConnected);

    const back = reconnect(state, T0 + 3_000);
    expect(back.ok).toBe(true);
    expect(state.connected).toBe(true);
    expect(isStale(state, T0 + 3_000)).toBe(false);
    expect(canStart(state)).toBe(true);

    // Reconnect does not retry the start that was already launched.
    const replay = await startOnce(state, "key-A", async () => {
      runs++;
      return "replayed";
    });
    expect(replay.ok).toBe(true);
    expect(replay.reused).toBe(true);
    expect(runs).toBe(1);
    expect(state.used_approvals.size).toBe(0);
  });

  test("audit logs and error text never hold join keys, session keys, pins, env values or file bodies", async () => {
    const { work, outside, record, fixture } = await setupWorkspace({
      policy: false,
    });
    const { key, host, result } = fixture;
    setPolicy(record, "full");
    const auditTexts: string[] = [];
    const errorTexts: string[] = [];

    auditTexts.push(...result.audit.map((entry) => entry.detail));

    // A body with a marker must never reach the audit log.
    const bodyMarker = "super-secret-body-marker";
    const bodyFile = join(work, "body.txt");
    await writeFile(bodyFile, `content ${bodyMarker}\n`);
    await writeFile(join(work, ".env"), `TOKEN=${bodyMarker}\n`);
    const workspace = new BaseWorkspace({
      baseId: record.base_id,
      folders: record.folders,
      policy: record.policy,
      record,
      now: () => ISO,
    });

    try {
      await workspace.read(join(work, ".env"));
    } catch (error) {
      errorTexts.push((error as Error).message);
    }
    try {
      await workspace.write(join(outside, "escape.txt"), "x");
    } catch (error) {
      errorTexts.push((error as Error).message);
    }
    const body = await workspace.read(bodyFile);
    expect(body.text).toContain(bodyMarker);
    auditTexts.push(
      ...(await workspace.auditLog()).map((entry) => entry.detail),
    );

    const state = fullSession(record);
    const badShell = requestApproval(
      state,
      makeRequest(state, work, {
        request_id: "req-shell",
        command: "echo hi; cat .env",
      }),
      T0,
    );
    expect(badShell.ok).toBe(false);
    if (!badShell.ok) errorTexts.push(badShell.error);

    const req = makeRequest(state, work, {
      request_id: "req-exec",
      command: "echo hello",
      purpose: "Smoke test",
    });
    const requested = requestApproval(state, req, T0 + 1);
    if (!requested.ok) throw new Error("approval failed");
    const approved = approve(state, requested.token, LOCAL_USER, T0 + 2);
    if (!approved.ok) throw new Error("approve failed");

    const changed = makeRequest(state, work, {
      request_id: "req-exec",
      command: "echo changed",
      purpose: "Smoke test",
    });
    const mismatch = await executeApproved(state, requested.token, changed, {
      nowMs: T0 + 3,
      runner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) errorTexts.push(mismatch.error);

    const envValue = "super-secret-env-value";
    const executed = await executeApproved(state, requested.token, req, {
      nowMs: T0 + 4,
      env: { API_KEY: envValue, SESSION_SECRET: "another-super-secret" },
      runner: async () => ({
        exitCode: 0,
        stdout: "super-secret-stdout-ok\n",
        stderr: "",
      }),
    });
    if (!executed.ok) throw new Error(`exec failed: ${executed.error}`);
    auditTexts.push(...state.audit.map((entry) => entry.detail));

    const secrets = [
      key,
      result.session_key,
      host.pin,
      bodyMarker,
      envValue,
      "another-super-secret",
      "super-secret-stdout-ok",
    ];
    const everything = [...auditTexts, ...errorTexts];
    expect(everything.length).toBeGreaterThan(4);
    for (const text of everything) {
      for (const secret of secrets) {
        expect(text).not.toContain(secret);
      }
    }
    // Pairing, worker and session audit logs all exist and are scrubbed.
    expect(result.audit.length).toBeGreaterThan(0);
    expect((await workspace.auditLog()).length).toBeGreaterThan(0);
    expect(state.audit.length).toBeGreaterThan(0);
    expect(
      state.audit.some(
        (entry) => entry.action === "exec" && entry.outcome === "allowed",
      ),
    ).toBe(true);
  });
});
