import { expect, test } from "bun:test";
import {
  createExecutionRuntimeLoader,
  prewarmExecutionRuntime,
} from "./preflight";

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

test("prewarm starts one import and shares it with a real load", async () => {
  const runtime = {};
  const ready = Promise.withResolvers<typeof runtime>();
  let attempts = 0;
  const load = createExecutionRuntimeLoader(() => {
    attempts++;
    return ready.promise;
  });

  const warming = prewarmExecutionRuntime(load);
  await Promise.resolve();
  expect(attempts).toBe(1);
  const launch = load();
  ready.resolve(runtime);
  await expect(warming).resolves.toBeUndefined();
  await expect(launch).resolves.toBe(runtime);
  expect(attempts).toBe(1);
});

test("prewarm silently discards an import failure so launch can retry", async () => {
  const runtime = {};
  let attempts = 0;
  const load = createExecutionRuntimeLoader(async () => {
    if (++attempts === 1) throw new Error("fixture import failure");
    return runtime;
  });

  await expect(prewarmExecutionRuntime(load)).resolves.toBeUndefined();
  await expect(load()).resolves.toBe(runtime);
  expect(attempts).toBe(2);
});
