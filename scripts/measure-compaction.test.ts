import { expect, test } from "bun:test";
import { measure } from "./measure-compaction";

for (const turns of [64, 256, 1024]) {
  test(`long session keeps the target facts at a fixed input limit (${turns} background turns)`, () => {
    const result = measure(turns);
    expect(result.fitsWithoutCompaction).toBe(false);
    expect(result.recentBytes).toBeLessThanOrEqual(result.inputBytes);
    expect(result.compactBytes).toBeLessThanOrEqual(result.inputBytes);
    expect(result.available).toEqual({
      goal: 2,
      decisions: 3,
      failures: 2,
      paths: 3,
    });
    expect(result.retained).toEqual(result.available);
    expect(result.recent.failures).toBeLessThan(result.retained.failures);
  });
}
