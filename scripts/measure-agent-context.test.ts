import { expect, test } from "bun:test";
import {
  measureCompaction,
  measureEditRecovery,
  measureRetrieval,
} from "./measure-agent-context";

test("query ranking finds exact paths, short identifiers and multi-term symbols", async () => {
  expect((await measureRetrieval()).ranks).toEqual([1, 1, 1]);
});

test("stale edits can be retried from live diagnostics and ambiguous patches do not write", async () => {
  expect((await measureEditRecovery()).success).toBe(1);
});

test("oversize coding history dispatches with critical definitions, failing tests and output room", async () => {
  const report = await measureCompaction();
  expect(report.dispatched).toBe(true);
  expect(report.retained).toBe(1);
  expect(report.outputReserve).toBeGreaterThanOrEqual(1024);
  expect(report.requestBytes + report.outputReserve).toBeLessThanOrEqual(
    report.window,
  );
});
