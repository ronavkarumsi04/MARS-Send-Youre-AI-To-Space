import { expect, test } from "bun:test";
import { createExecutionRuntimeLoader } from "./preflight";

test("lazy execution load reports a contextual failure and retries", async () => {
  const cause = new Error("test import failure");
  const runtime = {};
  let attempts = 0;
  const load = createExecutionRuntimeLoader(async () => {
    if (++attempts === 1) throw cause;
    return runtime;
  });

  const first = load();
  expect(load()).toBe(first);
  await expect(first).rejects.toMatchObject({
    name: "ExecutionRuntimeLoadError",
    message: "Could not load the execution runtime. Retry the task.",
    cause,
  });

  const retry = load();
  expect(retry).not.toBe(first);
  await expect(retry).resolves.toBe(runtime);
  expect(load()).toBe(retry);
  expect(attempts).toBe(2);
});
