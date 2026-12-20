import { expect, jest, test } from "bun:test";
import { KILL_GRACE_MS, killProcessGroup } from "./process-group";

const MISSING_PGID = 2 ** 30;

test("kill grace stays at 5000 ms", () => {
  expect(KILL_GRACE_MS).toBe(5000);
});

test("a missing process group without fallback is not escalated", () => {
  expect(killProcessGroup(MISSING_PGID)).toBeNull();
});

test("a real process group ignoring SIGTERM is escalated to SIGKILL", async () => {
  const child = Bun.spawn(
    ["sh", "-c", "trap '' TERM; echo ready; exec sleep 30"],
    {
      detached: true,
      stdout: "pipe",
    },
  );
  try {
    const ready = await child.stdout.getReader().read();
    expect(ready.done).toBe(false);
    expect(killProcessGroup(child.pid, { graceMs: 10 })).not.toBeNull();
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }
});

test("a missing process group falls back to SIGTERM then SIGKILL", () => {
  jest.useFakeTimers();
  try {
    const signals: string[] = [];
    const escalate = killProcessGroup(MISSING_PGID, {
      fallback: (signal) => signals.push(signal),
    });
    expect(escalate).not.toBeNull();
    jest.advanceTimersByTime(KILL_GRACE_MS - 1);
    expect(signals).toEqual(["SIGTERM"]);
    jest.advanceTimersByTime(1);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  } finally {
    jest.useRealTimers();
  }
});
