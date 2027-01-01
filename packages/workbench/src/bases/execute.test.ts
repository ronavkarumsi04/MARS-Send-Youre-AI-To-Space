import { describe, expect, test } from "bun:test";
import {
  APPROVAL_TTL_MS,
  approve,
  type BaseSessionState,
  canStart,
  consumeApproval,
  createBaseSession,
  DEFAULT_MAX_OUTPUT_BYTES,
  deny,
  disconnect,
  EXEC_ERRORS,
  type ExecRequest,
  type ExecRunner,
  type ExecRunnerInput,
  executeApproved,
  HEARTBEAT_STALE_MS,
  hashExecRequest,
  heartbeat,
  isStale,
  MAX_APPROVAL_TTL_MS,
  MAX_EXEC_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  MAX_START_KEYS,
  pauseBase,
  reconnect,
  requestApproval,
  resumeBase,
  setLocalConsent,
  startOnce,
  stopEverything,
  validateExecRequest,
} from "./execute";
import type { BasePolicy, PairedBaseRecord } from "./types";

function makeRecord(
  overrides: Partial<PairedBaseRecord> = {},
): PairedBaseRecord {
  return {
    base_id: "base-1",
    name: "Studio Mac",
    host_public_key: "host-pub",
    desktop_public_key: "desktop-pub",
    safety_phrase: "amber-fox-42",
    policy: "full",
    folders: [
      {
        path: "/tmp/project",
        mode: "rw",
        granted_at: "2026-12-01T00:00:00.000Z",
      },
    ],
    paired_at: "2026-12-01T00:00:00.000Z",
    last_seen: "2026-12-01T00:00:00.000Z",
    revoked_at: null,
    version: 1,
    ...overrides,
  };
}

function makeSession(
  policy: BasePolicy = "full",
  opts: { consent?: boolean } = {},
): BaseSessionState {
  const created = createBaseSession(makeRecord({ policy }), 1_000);
  if (!created.ok) throw new Error("session fixture failed");
  if (opts.consent !== false) {
    const consent = setLocalConsent(created.state, true, "user", 1_000);
    if (!consent.ok) throw new Error("consent fixture failed");
  }
  return created.state;
}

function makeRequest(
  state: BaseSessionState,
  overrides: Partial<ExecRequest> = {},
): ExecRequest {
  return {
    session_id: state.session_id,
    request_id: "req-1",
    command: "bun test",
    cwd: "/tmp/project",
    purpose: "Run the unit tests",
    ...overrides,
  };
}

async function approvedToken(
  state: BaseSessionState,
  req: ExecRequest,
  nowMs = 2_000,
): Promise<string> {
  const requested = requestApproval(state, req, nowMs);
  if (!requested.ok) throw new Error(`request failed: ${requested.error}`);
  const approved = approve(state, requested.token, "user", nowMs + 1);
  if (!approved.ok) throw new Error(`approve failed: ${approved.error}`);
  return requested.token;
}

function okRunner(
  calls: ExecRunnerInput[] = [],
  output: Partial<Awaited<ReturnType<ExecRunner>>> = {},
): ExecRunner {
  return async (input) => {
    calls.push(input);
    return {
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
      durationMs: 12,
      ...output,
    };
  };
}

const SIGNAL = "sk-abcdefghijklmnopqrstuvwxyz0123456789";

describe("validateExecRequest", () => {
  test("accepts a plain command request", () => {
    const valid = validateExecRequest({
      session_id: "sess-1",
      request_id: "req-1",
      command: "  bun test  ",
      cwd: "/tmp/project",
      purpose: "Run the unit tests",
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.request.command).toBe("bun test");
      expect(valid.request.cwd).toBe("/tmp/project");
    }
  });

  test("rejects every shell metacharacter and newlines", () => {
    for (const bad of [
      "echo hi; rm -rf /",
      "cat a | head",
      "bun test && echo done",
      "bun test || true",
      "echo $(whoami)",
      "echo `whoami`",
      "echo hi > out.txt",
      "cat < in.txt",
      "echo a &",
      "echo $HOME",
      "echo hi\necho there",
      "echo hi\r\necho there",
    ]) {
      const result = validateExecRequest({
        session_id: "s",
        request_id: "r",
        command: bad,
        cwd: "/tmp/project",
        purpose: "p",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe(EXEC_ERRORS.shellNotAllowed);
    }
  });

  test("rejects empty, oversize, relative cwd and bad purpose", () => {
    const base = {
      session_id: "s",
      request_id: "r",
      command: "ls",
      cwd: "/tmp/project",
      purpose: "list files",
    };
    expect(validateExecRequest(null).ok).toBe(false);
    expect(validateExecRequest("ls").ok).toBe(false);
    expect(validateExecRequest({ ...base, command: "   " }).ok).toBe(false);
    const tooLong = validateExecRequest({ ...base, command: "a".repeat(501) });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toBe(EXEC_ERRORS.commandTooLong);
    const relative = validateExecRequest({ ...base, cwd: "project/sub" });
    expect(relative.ok).toBe(false);
    if (!relative.ok) expect(relative.error).toBe(EXEC_ERRORS.badCwd);
    expect(validateExecRequest({ ...base, cwd: "~/project" }).ok).toBe(false);
    expect(validateExecRequest({ ...base, cwd: "  " }).ok).toBe(false);
    const badPurpose = validateExecRequest({
      ...base,
      purpose: "x".repeat(201),
    });
    expect(badPurpose.ok).toBe(false);
    if (!badPurpose.ok) expect(badPurpose.error).toBe(EXEC_ERRORS.badPurpose);
    expect(validateExecRequest({ ...base, purpose: "" }).ok).toBe(false);
  });

  test("hashExecRequest is stable across key order and changes with any field", () => {
    const a: ExecRequest = {
      session_id: "sess",
      request_id: "req",
      command: "bun test",
      cwd: "/tmp/project",
      purpose: "run tests",
    };
    const reordered: ExecRequest = {
      purpose: "run tests",
      cwd: "/tmp/project",
      command: "bun test",
      request_id: "req",
      session_id: "sess",
    };
    expect(hashExecRequest("sess", a)).toBe(hashExecRequest("sess", reordered));
    expect(hashExecRequest("sess", a)).not.toBe(
      hashExecRequest("sess", { ...a, command: "bun test --watch" }),
    );
    expect(hashExecRequest("sess", a)).not.toBe(
      hashExecRequest("sess", { ...a, request_id: "req-2" }),
    );
    expect(hashExecRequest("sess", a)).not.toBe(hashExecRequest("other", a));
    expect(hashExecRequest("sess", a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("approval lifecycle", () => {
  test("request, approve and consume burns the single-use token", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const requested = requestApproval(state, req, 2_000);
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;
    expect(requested.token.length).toBeGreaterThanOrEqual(32);
    expect(requested.pending.status).toBe("pending");
    expect(requested.pending.expires_at).toBe(2_000 + APPROVAL_TTL_MS);
    expect(state.pending_approvals.get(requested.token)?.request_hash).toBe(
      hashExecRequest(state.session_id, req),
    );

    const approved = approve(state, requested.token, "user", 2_500);
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.approval.single_use).toBe(true);
      expect(approved.approval.request_hash).toBe(
        hashExecRequest(state.session_id, req),
      );
    }

    const first = consumeApproval(state, requested.token, req, 3_000);
    expect(first.ok).toBe(true);
    expect(state.pending_approvals.has(requested.token)).toBe(false);
    expect(state.used_approvals.has(requested.token)).toBe(true);

    const second = consumeApproval(state, requested.token, req, 3_100);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toBe(EXEC_ERRORS.approvalAlreadyUsed);
  });

  test("a rover can never approve; the user still can afterwards", () => {
    const state = makeSession();
    const req = makeRequest(state);
    const requested = requestApproval(state, req, 2_000);
    if (!requested.ok) throw new Error("expected pending approval");

    const denied = approve(state, requested.token, "rover", 2_100);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toBe(EXEC_ERRORS.userOnly);
    expect(state.pending_approvals.get(requested.token)?.status).toBe(
      "pending",
    );
    expect(state.audit.some((e) => e.outcome === "denied")).toBe(true);

    const ok = approve(state, requested.token, "user", 2_200);
    expect(ok.ok).toBe(true);
  });

  test("expired approvals fail and are removed", () => {
    const state = makeSession();
    const req = makeRequest(state);
    const requested = requestApproval(state, req, 2_000, 1_000);
    if (!requested.ok) throw new Error("expected pending approval");
    const expired = approve(state, requested.token, "user", 3_000);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error).toBe(EXEC_ERRORS.approvalExpired);
    expect(state.pending_approvals.has(requested.token)).toBe(false);
  });

  test("an approval for a different command or session is refused and not burned", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const token = await approvedToken(state, req);

    const wrongCommand = consumeApproval(
      state,
      token,
      { ...req, command: "bun test --watch" },
      3_000,
    );
    expect(wrongCommand.ok).toBe(false);
    if (!wrongCommand.ok) {
      expect(wrongCommand.error).toBe(EXEC_ERRORS.approvalWrongCommand);
    }
    expect(state.pending_approvals.get(token)?.status).toBe("approved");

    const wrongSession = consumeApproval(
      state,
      token,
      { ...req, session_id: "other-session" },
      3_100,
    );
    expect(wrongSession.ok).toBe(false);
    if (!wrongSession.ok) {
      expect(wrongSession.error).toBe(EXEC_ERRORS.approvalWrongSession);
    }

    const ok = consumeApproval(state, token, req, 3_200);
    expect(ok.ok).toBe(true);
  });

  test("consume before approve fails, deny removes the request", () => {
    const state = makeSession();
    const req = makeRequest(state);
    const first = requestApproval(state, req, 2_000);
    if (!first.ok) throw new Error("expected pending approval");
    const early = consumeApproval(state, first.token, req, 2_100);
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.error).toBe(EXEC_ERRORS.approvalNotApproved);

    const denied = deny(state, first.token, "not now", 2_200);
    expect(denied.ok).toBe(true);
    const after = approve(state, first.token, "user", 2_300);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.error).toBe(EXEC_ERRORS.approvalNotFound);
  });

  test("requestApproval rejects wrong session, bad ttl and invalid request", () => {
    const state = makeSession();
    const wrong = requestApproval(
      state,
      makeRequest(state, { session_id: "elsewhere" }),
      2_000,
    );
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error).toBe(EXEC_ERRORS.approvalWrongSession);

    const tooLong = requestApproval(
      state,
      makeRequest(state),
      2_000,
      MAX_APPROVAL_TTL_MS + 1,
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toBe(EXEC_ERRORS.badTtl);

    const zero = requestApproval(state, makeRequest(state), 2_000, 0);
    expect(zero.ok).toBe(false);

    const bad = requestApproval(
      state,
      makeRequest(state, { command: "ls; rm -rf /" }),
      2_000,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe(EXEC_ERRORS.shellNotAllowed);
  });
});

describe("policy and local consent", () => {
  test("read_only and read_write refuse approvals and execution", async () => {
    for (const policy of ["read_only", "read_write"] as const) {
      const state = makeSession(policy);
      const req = makeRequest(state);
      const requested = requestApproval(state, req, 2_000);
      expect(requested.ok).toBe(false);
      if (!requested.ok) expect(requested.error).toBe(EXEC_ERRORS.policy);
      const ran = await executeApproved(state, "any-token", req, {
        runner: okRunner(),
        nowMs: 2_000,
      });
      expect(ran.ok).toBe(false);
      if (!ran.ok) {
        expect(ran.error).toBe(EXEC_ERRORS.policy);
        expect(ran.approval_burned).toBe(false);
      }
      expect(state.audit.some((e) => e.outcome === "denied")).toBe(true);
    }
  });

  test("local consent is user-only and needed before any approval request", () => {
    const state = makeSession("full", { consent: false });
    const req = makeRequest(state);
    const blocked = requestApproval(state, req, 2_000);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe(EXEC_ERRORS.consent);

    const rover = setLocalConsent(state, true, "rover", 2_000);
    expect(rover.ok).toBe(false);
    if (!rover.ok) expect(rover.error).toBe(EXEC_ERRORS.userOnly);
    expect(state.local_consent).toBe(false);

    expect(setLocalConsent(state, true, "user", 2_100).ok).toBe(true);
    expect(state.local_consent).toBe(true);
    expect(requestApproval(state, req, 2_200).ok).toBe(true);
  });

  test("turning consent off cancels pending approvals", () => {
    const state = makeSession();
    const req = makeRequest(state);
    const requested = requestApproval(state, req, 2_000);
    if (!requested.ok) throw new Error("expected pending approval");
    expect(setLocalConsent(state, false, "user", 2_100).ok).toBe(true);
    expect(state.local_consent).toBe(false);
    expect(state.pending_approvals.size).toBe(0);
    const rejected = approve(state, requested.token, "user", 2_200);
    expect(rejected.ok).toBe(false);
  });
});

describe("executeApproved", () => {
  test("runs one approved command and burns the approval", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const token = await approvedToken(state, req);
    const calls: ExecRunnerInput[] = [];
    const ran = await executeApproved(state, token, req, {
      runner: okRunner(calls, {
        exitCode: 3,
        stdout: "all good\n",
        durationMs: 42,
      }),
      nowMs: 3_000,
      env: { MARS_TEST: "1" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "bun test",
      cwd: "/tmp/project",
      timeoutMs: 30_000,
      maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
      env: { MARS_TEST: "1" },
    });
    expect(ran.ok).toBe(true);
    if (ran.ok) {
      expect(ran.approval_burned).toBe(true);
      expect(ran.result).toMatchObject({
        exit_code: 3,
        stdout: "all good\n",
        stderr: "",
        timed_out: false,
        duration_ms: 42,
        truncated: false,
      });
    }
    const again = await executeApproved(state, token, req, {
      runner: okRunner(calls),
      nowMs: 3_100,
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toBe(EXEC_ERRORS.approvalAlreadyUsed);
    expect(calls).toHaveLength(1);
    expect(
      state.audit.some((e) => e.outcome === "allowed" && e.action === "exec"),
    ).toBe(true);
  });

  test("timeout reports timed_out with exit -1", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const token = await approvedToken(state, req);
    const ran = await executeApproved(state, token, req, {
      runner: okRunner([], {
        timedOut: true,
        exitCode: 130,
        durationMs: 120_000,
      }),
      nowMs: 3_000,
      timeoutMs: MAX_EXEC_TIMEOUT_MS,
    });
    expect(ran.ok).toBe(true);
    if (ran.ok) {
      expect(ran.result.timed_out).toBe(true);
      expect(ran.result.exit_code).toBe(-1);
      expect(ran.result.duration_ms).toBe(120_000);
    }
  });

  test("output over the cap is truncated and marked", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const token = await approvedToken(state, req);
    const ran = await executeApproved(state, token, req, {
      runner: okRunner([], {
        stdout: "x".repeat(500),
        stderr: "界".repeat(50),
      }),
      nowMs: 3_000,
      maxOutputBytes: 40,
    });
    expect(ran.ok).toBe(true);
    if (ran.ok) {
      expect(ran.result.truncated).toBe(true);
      expect(Buffer.byteLength(ran.result.stdout, "utf8")).toBeLessThanOrEqual(
        40,
      );
      expect(Buffer.byteLength(ran.result.stderr, "utf8")).toBeLessThanOrEqual(
        40,
      );
    }
  });

  test("limit checks fail before burning the approval", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const token = await approvedToken(state, req);
    const tooLong = await executeApproved(state, token, req, {
      runner: okRunner(),
      nowMs: 3_000,
      timeoutMs: MAX_EXEC_TIMEOUT_MS + 1,
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.error).toBe(EXEC_ERRORS.timeoutTooLong);
      expect(tooLong.approval_burned).toBe(false);
    }
    const tooBig = await executeApproved(state, token, req, {
      runner: okRunner(),
      nowMs: 3_000,
      maxOutputBytes: MAX_OUTPUT_BYTES + 1,
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error).toBe(EXEC_ERRORS.outputTooLarge);
    const zero = await executeApproved(state, token, req, {
      runner: okRunner(),
      nowMs: 3_000,
      timeoutMs: 0,
    });
    expect(zero.ok).toBe(false);
    if (!zero.ok) expect(zero.error).toBe(EXEC_ERRORS.badTimeout);

    // None of the refused calls burned the approval.
    const calls: ExecRunnerInput[] = [];
    const ok = await executeApproved(state, token, req, {
      runner: okRunner(calls),
      nowMs: 3_100,
    });
    expect(ok.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("a runner failure burns the approval and is not retried", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const token = await approvedToken(state, req);
    let calls = 0;
    const runner: ExecRunner = async () => {
      calls++;
      throw new Error("spawn exploded");
    };
    const failed = await executeApproved(state, token, req, {
      runner,
      nowMs: 3_000,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error).toBe(EXEC_ERRORS.runnerFailed);
      expect(failed.approval_burned).toBe(true);
    }
    const second = await executeApproved(state, token, req, {
      runner: okRunner(),
      nowMs: 3_100,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toBe(EXEC_ERRORS.approvalAlreadyUsed);
    expect(calls).toBe(1);
  });

  test("execute refuses wrong policy, missing consent, stopped or disconnected Base", async () => {
    const noConsent = makeSession("full", { consent: false });
    const reqA = makeRequest(noConsent);
    const ranA = await executeApproved(noConsent, "token", reqA, {
      runner: okRunner(),
      nowMs: 2_000,
    });
    expect(ranA.ok).toBe(false);
    if (!ranA.ok) expect(ranA.error).toBe(EXEC_ERRORS.consent);

    const state = makeSession();
    const req = makeRequest(state);
    const token = await approvedToken(state, req);
    disconnect(state);
    const offline = await executeApproved(state, token, req, {
      runner: okRunner(),
      nowMs: 3_000,
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.error).toBe(EXEC_ERRORS.notConnected);

    const state2 = makeSession();
    const req2 = makeRequest(state2);
    const token2 = await approvedToken(state2, req2);
    pauseBase(state2, 3_000);
    const paused = await executeApproved(state2, token2, req2, {
      runner: okRunner(),
      nowMs: 3_100,
    });
    expect(paused.ok).toBe(false);
    if (!paused.ok) expect(paused.error).toBe(EXEC_ERRORS.paused);

    const state3 = makeSession();
    const req3 = makeRequest(state3);
    const token3 = await approvedToken(state3, req3);
    stopEverything(state3, 3_000);
    const stopped = await executeApproved(state3, token3, req3, {
      runner: okRunner(),
      nowMs: 3_100,
    });
    expect(stopped.ok).toBe(false);
    if (!stopped.ok) expect(stopped.error).toBe(EXEC_ERRORS.stopped);
    expect(stopped.approval_burned).toBe(false);
  });
});

describe("lifecycle: heartbeat, pause, disconnect, stop everything", () => {
  test("heartbeat and staleness", () => {
    const state = makeSession();
    state.last_heartbeat_at = 10_000;
    expect(isStale(state, 10_000 + HEARTBEAT_STALE_MS)).toBe(false);
    expect(isStale(state, 10_000 + HEARTBEAT_STALE_MS + 1)).toBe(true);
    expect(heartbeat(state, 20_000)).toBe(true);
    expect(state.last_heartbeat_at).toBe(20_000);
    expect(isStale(state, 20_001)).toBe(false);

    disconnect(state);
    expect(isStale(state, 20_002)).toBe(true);
    stopEverything(state, 21_000);
    expect(heartbeat(state, 22_000)).toBe(false);
    expect(state.connected).toBe(false);
  });

  test("pause cancels open approvals and blocks until resume", () => {
    const state = makeSession();
    const req = makeRequest(state);
    const requested = requestApproval(state, req, 2_000);
    if (!requested.ok) throw new Error("expected pending approval");
    pauseBase(state, 2_100);
    expect(state.paused).toBe(true);
    expect(canStart(state)).toBe(false);
    expect(state.pending_approvals.size).toBe(0);
    const blocked = requestApproval(state, req, 2_200);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe(EXEC_ERRORS.paused);
    const approved = approve(state, requested.token, "user", 2_300);
    expect(approved.ok).toBe(false);

    expect(resumeBase(state, 2_400).ok).toBe(true);
    expect(state.paused).toBe(false);
    expect(canStart(state)).toBe(true);
    expect(requestApproval(state, req, 2_500).ok).toBe(true);
  });

  test("disconnect cancels pending approvals; reconnect does not restart a lost start", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const requested = requestApproval(state, req, 2_000);
    if (!requested.ok) throw new Error("expected pending approval");

    // A start began before the link dropped.
    let release!: (value: string) => void;
    let runs = 0;
    const first = startOnce(
      state,
      "start-1",
      () => {
        runs++;
        return new Promise<string>((resolve) => {
          release = resolve;
        });
      },
      2_100,
    );
    disconnect(state);
    expect(state.connected).toBe(false);
    expect(state.pending_approvals.size).toBe(0);
    const blocked = requestApproval(state, req, 2_200);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toBe(EXEC_ERRORS.notConnected);

    expect(reconnect(state, 5_000).ok).toBe(true);
    expect(state.connected).toBe(true);

    release("started");
    const firstOutcome = await first;
    expect(firstOutcome.ok).toBe(true);
    if (firstOutcome.ok) expect(firstOutcome.value).toBe("started");

    // A duplicate start with the same key after reconnect does not run again.
    const again = await startOnce(
      state,
      "start-1",
      async () => {
        runs++;
        return "second";
      },
      5_100,
    );
    expect(runs).toBe(1);
    expect(again.reused).toBe(true);
    if (again.ok) expect(again.value).toBe("started");

    // A new key is allowed after reconnect.
    const fresh = await startOnce(
      state,
      "start-2",
      async () => {
        runs++;
        return "fresh";
      },
      5_200,
    );
    expect(runs).toBe(2);
    expect(fresh.ok).toBe(true);
    if (fresh.ok) expect(fresh.value).toBe("fresh");
  });

  test("stop everything cancels approvals, blocks starts and writes an audit entry", async () => {
    const state = makeSession();
    const req = makeRequest(state);
    const requested = requestApproval(state, req, 2_000);
    if (!requested.ok) throw new Error("expected pending approval");

    stopEverything(state, 2_500);
    expect(state.stopped).toBe(true);
    expect(state.paused).toBe(true);
    expect(state.connected).toBe(false);
    expect(canStart(state)).toBe(false);
    expect(state.pending_approvals.size).toBe(0);
    expect(state.audit.some((e) => e.action === "stop_everything")).toBe(true);

    const blockedReq = requestApproval(state, req, 2_600);
    expect(blockedReq.ok).toBe(false);
    if (!blockedReq.ok) expect(blockedReq.error).toBe(EXEC_ERRORS.stopped);
    const blockedApprove = approve(state, requested.token, "user", 2_700);
    expect(blockedApprove.ok).toBe(false);

    expect(resumeBase(state, 2_800).ok).toBe(false);
    expect(reconnect(state, 2_900).ok).toBe(false);
    const startBlocked = await startOnce(
      state,
      "key-after-stop",
      async () => 1,
      3_000,
    );
    expect(startBlocked.ok).toBe(false);
    if (!startBlocked.ok) expect(startBlocked.error).toBe(EXEC_ERRORS.stopped);

    // Even Stop does not make an already-started key run twice.
    let runs = 0;
    const state2 = makeSession();
    const done = await startOnce(
      state2,
      "once",
      async () => {
        runs++;
        return "v";
      },
      3_000,
    );
    expect(done.ok).toBe(true);
    stopEverything(state2, 3_100);
    const replay = await startOnce(
      state2,
      "once",
      async () => {
        runs++;
        return "v2";
      },
      3_200,
    );
    expect(runs).toBe(1);
    expect(replay.reused).toBe(true);
    if (replay.ok) expect(replay.value).toBe("v");
  });

  test("createBaseSession closes a revoked record and copies policy and folders", () => {
    const revoked = createBaseSession(
      makeRecord({ revoked_at: "2026-12-02T00:00:00.000Z" }),
      1_000,
    );
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error).toBe(EXEC_ERRORS.revoked);

    const fresh = createBaseSession(
      makeRecord({ policy: "read_write" }),
      1_000,
    );
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.state.policy).toBe("read_write");
    expect(fresh.state.folders).toEqual(makeRecord().folders);
    expect(fresh.state.local_consent).toBe(false);
    expect(fresh.state.connected).toBe(true);
    expect(fresh.state.session_id.length).toBeGreaterThanOrEqual(16);
  });
});

describe("startOnce", () => {
  test("dedupes concurrent and repeated starts for one key", async () => {
    const state = makeSession();
    let runs = 0;
    let release!: (value: number) => void;
    const run = () => {
      runs++;
      return new Promise<number>((resolve) => {
        release = resolve;
      });
    };
    const a = startOnce(state, "job-1", run, 1_000);
    const b = startOnce(state, "job-1", run, 1_001);
    release(7);
    const [ra, rb] = await Promise.all([a, b]);
    expect(runs).toBe(1);
    expect(ra.ok).toBe(true);
    expect(rb.ok).toBe(true);
    expect(ra.reused).toBe(false);
    expect(rb.reused).toBe(true);
    if (ra.ok) expect(ra.value).toBe(7);
    if (rb.ok) expect(rb.value).toBe(7);

    const c = await startOnce(state, "job-1", run, 1_002);
    expect(runs).toBe(1);
    expect(c.reused).toBe(true);
    if (c.ok) expect(c.value).toBe(7);

    let secondRuns = 0;
    const d = await startOnce(
      state,
      "job-2",
      async () => {
        secondRuns++;
        return 9;
      },
      1_003,
    );
    expect(secondRuns).toBe(1);
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.value).toBe(9);
  });

  test("a failed start is not retried with the same key", async () => {
    const state = makeSession();
    let runs = 0;
    const boom = async () => {
      runs++;
      throw new Error("lost");
    };
    const first = await startOnce(state, "lost-1", boom, 1_000);
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error).toBe(EXEC_ERRORS.startFailed);
    const second = await startOnce(state, "lost-1", boom, 1_001);
    expect(runs).toBe(1);
    expect(second.ok).toBe(false);
    expect(second.reused).toBe(true);

    let freshRuns = 0;
    const fresh = await startOnce(
      state,
      "lost-2",
      async () => {
        freshRuns++;
        return "ok";
      },
      1_002,
    );
    expect(freshRuns).toBe(1);
    expect(fresh.ok).toBe(true);
  });

  test("rejects bad keys, paused, disconnected or stopped state and bounds memory", async () => {
    const state = makeSession();
    for (const bad of ["", "has space", "x".repeat(129), "semi;colon", "a/b"]) {
      const result = await startOnce(state, bad, async () => 1, 1_000);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe(EXEC_ERRORS.badStartKey);
    }

    const paused = makeSession();
    pauseBase(paused, 1_000);
    const pausedResult = await startOnce(paused, "p1", async () => 1, 1_000);
    expect(pausedResult.ok).toBe(false);
    if (!pausedResult.ok) expect(pausedResult.error).toBe(EXEC_ERRORS.paused);

    const offline = makeSession();
    disconnect(offline);
    const offlineResult = await startOnce(offline, "o1", async () => 1, 1_000);
    expect(offlineResult.ok).toBe(false);
    if (!offlineResult.ok)
      expect(offlineResult.error).toBe(EXEC_ERRORS.notConnected);

    const bounded = makeSession();
    for (let i = 0; i < MAX_START_KEYS + 10; i++) {
      const result = await startOnce(bounded, `key-${i}`, async () => i, i);
      expect(result.ok).toBe(true);
    }
    expect(bounded.start_keys.size).toBeLessThanOrEqual(MAX_START_KEYS);
    // Oldest keys were evicted; recent keys are kept.
    expect(bounded.start_keys.has(`key-${MAX_START_KEYS + 9}`)).toBe(true);
    expect(bounded.start_keys.has("key-0")).toBe(false);
  });
});

describe("audit redaction", () => {
  test("audit entries never contain secret shapes or typed env values", async () => {
    const state = makeSession();
    const req = makeRequest(state, {
      command: `echo ${SIGNAL}`,
      purpose: "check token",
    });
    const token = await approvedToken(state, req);
    const ran = await executeApproved(state, token, req, {
      runner: okRunner([], { stdout: `out ${SIGNAL}` }),
      nowMs: 3_000,
      env: { API_KEY: SIGNAL },
    });
    expect(ran.ok).toBe(true);
    deny(state, "missing-token", `reason ${SIGNAL}`, 3_100);
    const serialized = JSON.stringify(state.audit);
    expect(serialized).not.toContain(SIGNAL);
    expect(serialized).not.toContain("mars-join-");
    expect(serialized).not.toContain("API_KEY");
    expect(state.audit.length).toBeGreaterThan(2);
  });
});
