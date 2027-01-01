import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { validateViewPlan } from "./view-plan";

/**
 * Cross-language parity fixtures for View tools.
 *
 * The same JSON cases in `packages/contracts/fixtures/view-plan-fixtures.json`
 * are checked here (TypeScript host contract) and by
 * `apps/desktop/src/viewplan_parity.rs` (Rust desktop validator). Both sides
 * must accept and reject the same plans.
 */
interface FixtureCase {
  name: string;
  plan: unknown;
  ok: boolean;
}
interface Fixtures {
  artifactIds: string[];
  cases: FixtureCase[];
}

const fixtures: Fixtures = JSON.parse(
  readFileSync(
    new URL("../fixtures/view-plan-fixtures.json", import.meta.url),
    "utf8",
  ),
);

const artifactExists = (id: string) => fixtures.artifactIds.includes(id);

test("the shared fixture file has enough accept and reject cases", () => {
  expect(fixtures.cases.length).toBeGreaterThanOrEqual(24);
  expect(fixtures.cases.filter((c) => c.ok).length).toBeGreaterThanOrEqual(20);
  expect(fixtures.cases.filter((c) => !c.ok).length).toBeGreaterThanOrEqual(30);
  expect(new Set(fixtures.cases.map((c) => c.name)).size).toBe(
    fixtures.cases.length,
  );
});

for (const testCase of fixtures.cases) {
  test(`parity fixture: ${testCase.name} -> ${testCase.ok ? "accept" : "reject"}`, () => {
    const result = validateViewPlan(testCase.plan, artifactExists);
    expect(result.ok).toBe(testCase.ok);
    if (!result.ok) {
      expect(result.error.length).toBeGreaterThan(0);
    }
  });
}
