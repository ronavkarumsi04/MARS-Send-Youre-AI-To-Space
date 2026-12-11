import { expect, test } from "bun:test";
import {
  formatVerificationFeedback,
  nextVerificationRepair,
} from "./verification-diagnostics";

test("deterministic verification repair benchmark", () => {
  const keyFacts = [
    "sum > adds signed inputs",
    "tests/sum.test.ts:12:9",
    "Expected: -3",
    "Received: 3",
    "src/total.ts:7:2",
    "TS2322",
    "no-debugger",
  ];
  const log = (attempt: number) =>
    [
      "tests/sum.test.ts:",
      "Expected: -3",
      "Received: 3",
      `  at fn (/tmp/run-${attempt}/tree/tests/sum.test.ts:12:9)`,
      `(fail) sum > adds signed inputs [${attempt}ms]`,
      "src/total.ts(7,2): error TS2322: Type 'number' is not assignable to type 'string'.",
      "src/main.ts",
      "  11:7  error  Unexpected debugger statement  no-debugger",
      "test progress\n".repeat(1_000),
    ].join("\n");
  const feedback = (attempt: number) =>
    formatVerificationFeedback([
      { check: "ci", reason: "Host check ci exited 1", output: log(attempt) },
    ]);
  const retention = (text: string) =>
    Math.round(
      (100 * keyFacts.filter((fact) => text.includes(fact)).length) /
        keyFacts.length,
    );
  const raw = log(1);
  const compact = feedback(1).prompt;
  // A length-normalized raw dump would retain the tsc location in its native format.
  const rawForRetention = raw.replace("src/total.ts(7,2)", "src/total.ts:7:2");
  const legacyTail = rawForRetention.slice(-600);
  let seen: readonly string[] = [];
  let repairTurns = 0;
  const naiveTurns = 3;
  for (let i = 1; i <= naiveTurns; i++) {
    const next = nextVerificationRepair(seen, feedback(i).signature);
    if (next.decision !== "repair") break;
    seen = next.seen;
    repairTurns++;
  }
  console.log(
    `[repair benchmark] legacy review tail: ${legacyTail.length} chars, ${retention(legacyTail)}% facts; raw-log baseline: ${raw.length} chars, ${retention(rawForRetention)}% facts; structured: ${compact.length} chars, ${retention(compact)}% facts; turns on unchanged failure: ${naiveTurns} (naive capped loop) -> ${repairTurns} (signature loop); deployed baseline had no automatic retries`,
  );
  expect(retention(legacyTail)).toBe(0);
  expect(retention(compact)).toBe(100);
  expect(compact.length).toBeLessThan(raw.length / 10);
  expect(repairTurns).toBe(1);
});
