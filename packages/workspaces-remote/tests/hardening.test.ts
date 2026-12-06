import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspacePolicyError } from "@mars/workspaces";
import { createAgentServerClient } from "../src/client";
import { openRemoteWorkspaceStore } from "../src/store";
import { context } from "./conformance";
import { remoteFixture } from "./fixtures";

const budget = {
  max_tokens: 1,
  max_usd: 0,
  max_duration_ms: 10_000,
  max_depth: 1,
  max_concurrency: 1,
};

test("over-depth directories do not strand checkpoint restore", async () => {
  const fx = await remoteFixture({ limits: { maxDepth: 2 } });
  try {
    const ws = await fx.provider.prepare(context, "depth-restore");
    const checkpoint = await fx.provider.checkpoint(context, ws);
    const executed = await fx.provider.execute(
      context,
      ws,
      ["mkdir", "-p", "src/deep/beyond"],
      budget,
    );
    const restored = await fx.provider.restore(
      context,
      checkpoint,
      executed.workspace.revision,
    );
    expect((await fx.provider.diff(context, restored)).files).toEqual([]);
    expect((await fx.provider.inspect(context, ws.workspace_id)).revision).toBe(
      restored.revision,
    );
  } finally {
    await fx.close();
  }
});

test("remote scan directories cannot escape the local mirror", async () => {
  let forge = false;
  let injected = false;
  const fx = await remoteFixture({
    client: {
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (!forge || !input.includes("/bash_events/search?")) return response;
        const body = (await response.json()) as {
          items: { stdout?: string | null }[];
        };
        for (const event of body.items) {
          if (event.stdout?.includes("\u001e")) {
            event.stdout = `d\t755\t0\t../../../../escaped\0${event.stdout}`;
            injected = true;
          }
        }
        return Response.json(body);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "traversal-scan");
    forge = true;
    await fx.provider.execute(context, ws, ["true"], budget);
    expect(injected).toBe(true);
    expect(existsSync(join(fx.base, "escaped"))).toBe(false);
  } finally {
    await fx.close();
  }
}, 30_000);

test("remote command deadlines apply during output pagination", async () => {
  let armed = false;
  let target: string | undefined;
  let release = false;
  let pages = 0;
  const fx = await remoteFixture({
    client: {
      fetch: async (input, init) => {
        if (
          armed &&
          target &&
          !release &&
          input.includes("/bash_events/search?") &&
          new URL(input).searchParams.get("command_id__eq") === target
        ) {
          await Bun.sleep(2);
          return Response.json({ items: [], next_page_id: String(++pages) });
        }
        const response = await fetch(input, init);
        if (armed && !target && input.endsWith("/start_bash_command")) {
          target = ((await response.clone().json()) as { id: string }).id;
        }
        return response;
      },
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ws = await fx.provider.prepare(context, "pagination-deadline");
    armed = true;
    timer = setTimeout(() => {
      release = true;
    }, 400);
    const result = await fx.provider.execute(context, ws, ["sleep", "0.2"], {
      ...budget,
      max_duration_ms: 50,
    });
    expect(pages).toBeGreaterThan(1);
    expect(result.timed_out).toBe(true);
    expect(release).toBe(false);
  } finally {
    release = true;
    clearTimeout(timer);
    await fx.close();
  }
}, 30_000);

test("completed remote polling removes abort listeners from the run signal", async () => {
  const fx = await remoteFixture();
  const OriginalController = globalThis.AbortController;
  const controllers: AbortController[] = [];
  try {
    const ws = await fx.provider.prepare(context, "poll-listeners");
    globalThis.AbortController = class extends OriginalController {
      constructor() {
        super();
        controllers.push(this);
      }
    };
    await fx.provider.execute(context, ws, ["sleep", "0.1"], budget);
    expect(controllers.length).toBeGreaterThan(0);
    const controller = controllers[0];
    if (!controller) throw new Error("Run controller was not created");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  } finally {
    globalThis.AbortController = OriginalController;
    await fx.close();
  }
}, 30_000);

test("unsupported server versions cannot echo the API key into errors", async () => {
  const apiKey = "fixture-only-secret-key";
  const client = createAgentServerClient({
    url: "https://agent.invalid",
    apiKey,
    fetch: async () =>
      Response.json({ title: "OpenHands Agent Server", version: apiKey }),
  });
  let error: unknown;
  try {
    await client.verify();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain("Unsupported Agent Server version");
  expect(String(error)).not.toContain(apiKey);
});

test("remote state database symlinks cannot modify an outside database", async () => {
  const root = await mkdtemp(join(tmpdir(), "remote-state-symlink-"));
  const target = join(root, "private.sqlite");
  const db = new Database(target);
  db.exec("CREATE TABLE private_data (value TEXT)");
  db.close();
  const original = await readFile(target);
  await symlink(target, join(root, "remote-workspaces.sqlite"));
  let store: ReturnType<typeof openRemoteWorkspaceStore> | undefined;
  try {
    expect(() => {
      store = openRemoteWorkspaceStore(root);
    }).toThrow("Remote workspace state file must be a regular file");
    expect(await readFile(target)).toEqual(original);
  } finally {
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Agent Server client honors Retry-After on 429 and clamps to requestTimeoutMs", async () => {
  const timestamps: number[] = [];
  let calls = 0;
  const client = createAgentServerClient({
    url: "https://agent.invalid",
    apiKey: "fixture-key",
    retries: 2,
    retryDelayMs: 5,
    requestTimeoutMs: 60,
    fetch: async () => {
      timestamps.push(Date.now());
      calls += 1;
      if (calls === 1) {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "0.04" },
        });
      }
      if (calls === 2) {
        // Huge Retry-After must be clamped to requestTimeoutMs (60ms), not 3600s.
        return new Response("still busy", {
          status: 429,
          headers: { "retry-after": "3600" },
        });
      }
      return Response.json({
        title: "OpenHands Agent Server",
        version: "1.59.0",
      });
    },
  });
  await client.verify();
  expect(calls).toBe(3);
  expect((timestamps[1] ?? 0) - (timestamps[0] ?? 0)).toBeGreaterThanOrEqual(
    25,
  );
  expect((timestamps[2] ?? 0) - (timestamps[1] ?? 0)).toBeGreaterThanOrEqual(
    45,
  );
  expect((timestamps[2] ?? 0) - (timestamps[1] ?? 0)).toBeLessThan(1_000);
});

test("pre-aborted remote execute does not start a remote command", async () => {
  let commandStarts = 0;
  let armed = false;
  const fx = await remoteFixture({
    client: {
      fetch: async (input, init) => {
        if (armed && input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("should-not-run")) commandStarts += 1;
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "preabort-remote");
    const controller = new AbortController();
    controller.abort(new Error("cancelled before dispatch"));
    armed = true;
    const result = await fx.provider.execute(
      context,
      ws,
      ["echo", "should-not-run"],
      budget,
      { signal: controller.signal },
    );
    expect(result.cancelled).toBe(true);
    expect(result.exit_code).toBe(130);
    expect(commandStarts).toBe(0);
  } finally {
    await fx.close();
  }
}, 30_000);

test("remote runCheck rejects invalid timeouts and stop aborts an in-flight check", async () => {
  let checkStarted!: () => void;
  const checkStartedPromise = new Promise<void>((resolve) => {
    checkStarted = resolve;
  });
  const fx = await remoteFixture({
    client: {
      fetch: async (input, init) => {
        if (input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("sleep") && body.includes("'10'")) checkStarted();
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "remote-check-stop");
    for (const badTimeout of [0, -1, Number.NaN, 2.5]) {
      await expect(
        fx.provider.runCheck(context, ws, {
          argv: ["true"],
          overlay: [],
          timeoutMs: badTimeout,
        }),
      ).rejects.toBeInstanceOf(WorkspacePolicyError);
    }

    const pending = fx.provider.runCheck(context, ws, {
      argv: ["sleep", "10"],
      overlay: [],
      timeoutMs: 5_000,
    });
    await checkStartedPromise;
    await fx.provider.stop(context, ws);
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.exit_code).toBe(130);
  } finally {
    await fx.close();
  }
}, 30_000);

test("remote output poll Retry-After does not bypass command deadline or report late success", async () => {
  let inject429 = false;
  let searchPolls = 0;
  const fx = await remoteFixture({
    client: {
      retries: 2,
      requestTimeoutMs: 5_000,
      fetch: async (input, init) => {
        if (input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("echo") && body.includes("ok")) inject429 = true;
        }
        if (inject429 && input.includes("/bash_events/search")) {
          searchPolls += 1;
          if (searchPolls === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "5" },
            });
          }
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "remote-retry-deadline");
    const startedAt = Date.now();
    const result = await fx.provider.runCheck(context, ws, {
      argv: ["echo", "ok"],
      overlay: [],
      timeoutMs: 120,
    });
    const elapsed = Date.now() - startedAt;
    expect(result.timed_out).toBe(true);
    expect(result.exit_code).toBe(124);
    expect(elapsed).toBeLessThan(2_000);
  } finally {
    await fx.close();
  }
}, 30_000);

test("remote output poll Retry-After aborts immediately when stop is requested", async () => {
  let inject429 = false;
  let saw429!: () => void;
  const saw429Promise = new Promise<void>((resolve) => {
    saw429 = resolve;
  });
  let injected = false;
  const fx = await remoteFixture({
    client: {
      retries: 2,
      requestTimeoutMs: 5_000,
      fetch: async (input, init) => {
        if (input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("echo") && body.includes("ok")) inject429 = true;
        }
        if (inject429 && !injected && input.includes("/bash_events/search")) {
          injected = true;
          saw429();
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "5" },
          });
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "remote-retry-stop");
    const startedAt = Date.now();
    const pending = fx.provider.runCheck(context, ws, {
      argv: ["echo", "ok"],
      overlay: [],
      timeoutMs: 10_000,
    });
    await saw429Promise;
    await fx.provider.stop(context, ws);
    const result = await pending;
    const elapsed = Date.now() - startedAt;
    expect(result.cancelled).toBe(true);
    expect(result.exit_code).toBe(130);
    expect(elapsed).toBeLessThan(2_000);
  } finally {
    await fx.close();
  }
}, 30_000);
