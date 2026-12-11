import { expect, test } from "bun:test";
import {
  extractVerificationDiagnostics,
  formatVerificationFeedback,
  nextVerificationRepair,
} from "./verification-diagnostics";

test("extracts Bun, Jest, tsc, ESLint and Biome failures without progress noise", () => {
  const log = [
    "tests/sum.test.ts:",
    "Expected: 3",
    "Received: -1",
    "      at <anonymous> (/workspace/tests/sum.test.ts:9:12)",
    "(fail) sum > adds positive numbers [1.52ms]",
    "1 test failed:",
    "(fail) sum > adds positive numbers [1.52ms]",
    "FAIL tests/items.test.ts",
    "  ● items › keeps insertion order",
    "- Expected  - 1",
    "+ Received  + 1",
    '-   "first",',
    '+   "second",',
    "      at Object.<anonymous> (tests/items.test.ts:5:8)",
    "src/main.ts(8,4): error TS2322: Type 'number' is not assignable to type 'string'.",
    "/workspace/src/main.ts",
    "  11:7  error  Unexpected debugger statement  no-debugger",
    "src/other.ts:3:2 lint/style/useConst  FIXABLE  ━━━━━",
    "  × This let declares a variable that is only assigned once.",
    "2 pass",
  ].join("\n");
  expect(extractVerificationDiagnostics(log)).toEqual([
    {
      kind: "test",
      name: "sum > adds positive numbers",
      location: "tests/sum.test.ts:9:12",
      details: ["Expected: 3", "Received: -1"],
    },
    {
      kind: "test",
      name: "items › keeps insertion order",
      location: "tests/items.test.ts:5:8",
      details: [
        "- Expected  - 1",
        "+ Received  + 1",
        '-   "first",',
        '+   "second",',
      ],
    },
    {
      kind: "typecheck",
      location: "src/main.ts:8:4",
      code: "TS2322",
      message: "Type 'number' is not assignable to type 'string'.",
    },
    {
      kind: "lint",
      location: "src/main.ts:11:7",
      code: "no-debugger",
      message: "Unexpected debugger statement",
    },
    {
      kind: "lint",
      location: "src/other.ts:3:2",
      code: "lint/style/useConst",
      message: "This let declares a variable that is only assigned once.",
    },
  ]);
});

test("signatures ignore formatting, temporary roots and elapsed time, not changed failures", () => {
  const failure = (root: string, result: number, duration: number) => ({
    check: "tests",
    reason: "Host check tests exited 1",
    output: [
      "Expected: 3",
      `Received: ${result}`,
      `    at fn (${root}/tests/sum.test.ts:9:12)`,
      `\x1b[31m(fail) sum > adds [${duration}ms]\x1b[0m`,
    ].join("\n"),
  });
  const first = formatVerificationFeedback([failure("/tmp/run1/tree", 2, 10)]);
  const repeat = formatVerificationFeedback([failure("/tmp/run2/tree", 2, 70)]);
  const changed = formatVerificationFeedback([
    failure("/tmp/run3/tree", 1, 10),
  ]);
  expect(first.signature).toBe(repeat.signature);
  expect(first.signature).not.toBe(changed.signature);
  const initial = nextVerificationRepair([], first.signature);
  expect(initial).toEqual({ decision: "repair", seen: [first.signature] });
  expect(nextVerificationRepair(initial.seen, repeat.signature).decision).toBe(
    "repeated",
  );
  expect(nextVerificationRepair(initial.seen, changed.signature).decision).toBe(
    "repair",
  );
  expect(nextVerificationRepair(["one", "two", "three"], "four").decision).toBe(
    "limit",
  );
});

test("bounds diagnostics and only falls back to a short unstructured tail", () => {
  const unknown = formatVerificationFeedback([
    {
      check: "generic",
      reason: "Exit 1",
      output: `${"x".repeat(3_000)}\nBuild wrapper failed`,
    },
  ]);
  expect(unknown.prompt).toContain("Build wrapper failed");
  expect(unknown.prompt.length).toBeLessThan(1_000);
  const many = formatVerificationFeedback(
    Array.from({ length: 64 }, (_, index) => ({
      check: `check-${index}`,
      reason: "Exit 1",
      output: `src/file.ts(1,2): error TS2322: ${"y".repeat(5_000)}\nUNRELATED CHATTER`,
    })),
  );
  expect(many.prompt.length).toBeLessThanOrEqual(4_000);
  expect(many.prompt).toContain("TS2322");
  expect(many.prompt).not.toContain("UNRELATED CHATTER");
  expect(many.prompt).toContain("omitted");
});
