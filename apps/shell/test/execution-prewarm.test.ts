import { expect, test } from "bun:test";
import { createComposePrewarm } from "../src/renderer/execution-prewarm";

test("only the first nonblank edit per workbench requests prewarm", async () => {
  let calls = 0;
  const edit = createComposePrewarm(async () => {
    calls++;
  });

  await edit("  ", 0);
  expect(calls).toBe(0);
  await edit("Build", 0);
  await edit("Build a feature", 0);
  await edit("", 0);
  await edit("New prompt", 0);
  expect(calls).toBe(1);
  await edit("New project", 1);
  expect(calls).toBe(2);
});

test("a rejected prewarm RPC is silent and does not spam subsequent edits", async () => {
  let calls = 0;
  const edit = createComposePrewarm(async () => {
    calls++;
    throw new Error("fixture bridge failure");
  });

  await expect(edit("Build", 0)).resolves.toBeUndefined();
  await expect(edit("Build a feature", 0)).resolves.toBeUndefined();
  expect(calls).toBe(1);
});
