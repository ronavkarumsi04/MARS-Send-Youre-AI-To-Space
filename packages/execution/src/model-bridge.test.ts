import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Budget, ModelConfig } from "@mars/contracts";
import { loadModelRegistry, ProviderError } from "@mars/providers";
import type { Model } from "@oh-my-pi/pi-ai";
import { type BudgetLedger, createModelBridge } from "./model-bridge";

const BUDGET: Budget = {
  max_tokens: 50_000,
  max_duration_ms: 60_000,
  max_usd: 1,
  max_depth: 4,
  max_concurrency: 2,
};

const MODEL: ModelConfig = {
  id: "stub/model",
  providerId: "stub",
  model: "stub-model",
  capabilities: { tools: true, vision: false, contextWindow: 32_768 },
  pricing: { free: true },
};

const PI_MODEL = {
  id: MODEL.id,
  name: MODEL.id,
  api: "stub",
  provider: "stub",
  baseUrl: "https://models.example/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_768,
  maxTokens: 4096,
} as unknown as Model;

function sseOk(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function createRegistry(env: Record<string, string | undefined>) {
  const root = await mkdtemp(join(tmpdir(), "mars-bridge-"));
  const marsHome = join(root, "mars-home");
  const cwd = join(root, "project");
  await mkdir(marsHome, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(
    join(marsHome, "models.json"),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "stub",
          kind: "openai-compatible",
          baseUrl: "https://models.example/v1",
          apiKeyEnv: "STUB_SECRET_KEY",
        },
      ],
      models: [MODEL],
      routes: { default: [MODEL.id] },
      policy: { allowPaid: false },
    }),
  );
  const registry = await loadModelRegistry({
    cwd,
    home: root,
    env: { ...env, MARS_HOME: marsHome },
  });
  return {
    registry,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function freshLedger(): BudgetLedger {
  return {
    deadline: Date.now() + 30_000,
    reserved_tokens: 0,
    reserved_usd: 0,
    input_tokens: 0,
    output_tokens: 0,
  };
}

describe("model bridge retry, abort, and secret redaction", () => {
  test("recovers from transient 429 Retry-After and 503 stream failures", async () => {
    const env = { STUB_SECRET_KEY: "sk-bridge-secret-1234567890" };
    const { registry, cleanup } = await createRegistry(env);
    try {
      let calls = 0;
      const sleeps: number[] = [];
      const controller = new AbortController();
      const bridge = createModelBridge({
        registry,
        selected: MODEL,
        budget: BUDGET,
        ledger: freshLedger(),
        persistLedger: async () => {},
        env,
        signal: controller.signal,
        retry: {
          maxRetries: 3,
          baseDelayMs: 100,
          maxDelayMs: 4_000,
          random: () => 1,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
        fetch: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "1" },
            });
          }
          if (calls === 2) {
            return new Response("server error", { status: 503 });
          }
          return sseOk("bridge recovered");
        },
      });
      const result = await bridge(PI_MODEL, {
        messages: [{ role: "user", content: "Hello", timestamp: 1 }],
      }).result();
      expect(result.stopReason).toBe("stop");
      expect(result.content).toEqual([
        { type: "text", text: "bridge recovered" },
      ]);
      expect(calls).toBe(3);
      expect(sleeps).toEqual([1_000, 200]);
    } finally {
      await cleanup();
    }
  });

  test("aborts immediately during retry sleep without issuing another request", async () => {
    const env = { STUB_SECRET_KEY: "sk-bridge-secret-1234567890" };
    const { registry, cleanup } = await createRegistry(env);
    try {
      let calls = 0;
      const controller = new AbortController();
      const bridge = createModelBridge({
        registry,
        selected: MODEL,
        budget: BUDGET,
        ledger: freshLedger(),
        persistLedger: async () => {},
        env,
        signal: controller.signal,
        retry: {
          maxRetries: 3,
          baseDelayMs: 5_000,
          maxDelayMs: 10_000,
        },
        fetch: async () => {
          calls += 1;
          setTimeout(
            () => controller.abort(new Error("cancelled by user")),
            25,
          );
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "10" },
          });
        },
      });
      const started = Date.now();
      const result = await bridge(PI_MODEL, {
        messages: [{ role: "user", content: "Hello", timestamp: 1 }],
      }).result();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(result.stopReason).toBe("aborted");
      expect(calls).toBe(1);
    } finally {
      await cleanup();
    }
  });

  test("fails immediately on non-retryable 401/403 with actionable message and never leaks API key", async () => {
    const secret = "opaque-custom-bridge-key-xyz987";
    const env = { STUB_SECRET_KEY: secret };
    const { registry, cleanup } = await createRegistry(env);
    try {
      for (const status of [401, 403]) {
        let calls = 0;
        const bridge = createModelBridge({
          registry,
          selected: MODEL,
          budget: BUDGET,
          ledger: freshLedger(),
          persistLedger: async () => {},
          env,
          signal: new AbortController().signal,
          retry: { maxRetries: 3, baseDelayMs: 10, sleep: async () => {} },
          fetch: async () => {
            calls += 1;
            return new Response(
              `invalid key ${secret} Authorization: Bearer ${secret}`,
              { status },
            );
          },
        });
        const result = await bridge(PI_MODEL, {
          messages: [{ role: "user", content: "Hello", timestamp: 1 }],
        }).result();
        expect(calls).toBe(1);
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toBeDefined();
        expect(result.errorMessage).not.toContain(secret);
        if (status === 401) {
          expect(result.errorMessage).toContain("STUB_SECRET_KEY");
        } else {
          expect(result.errorMessage).toContain("Access denied");
        }
      }
    } finally {
      await cleanup();
    }
  });

  test("redacts custom env secrets even if an adapter throws a ProviderError containing the raw secret", async () => {
    const secret = "my-very-secret-opaque-token-777";
    const env = { STUB_SECRET_KEY: secret };
    const { registry, cleanup } = await createRegistry(env);
    try {
      const extended = registry.extend({
        adapterFactory: () => ({
          complete: async () => {
            throw new ProviderError("stub", `Upstream echoed ${secret}`, {
              retryable: false,
            });
          },
          stream(): AsyncIterable<never> {
            return {
              [Symbol.asyncIterator]() {
                return {
                  next: () =>
                    Promise.reject(
                      new ProviderError("stub", `Upstream echoed ${secret}`, {
                        retryable: false,
                      }),
                    ),
                };
              },
            };
          },
        }),
      });
      const bridge = createModelBridge({
        registry: extended,
        selected: MODEL,
        budget: BUDGET,
        ledger: freshLedger(),
        persistLedger: async () => {},
        env,
        signal: new AbortController().signal,
        retry: { maxRetries: 0 },
      });
      const result = await bridge(PI_MODEL, {
        messages: [{ role: "user", content: "Hello", timestamp: 1 }],
      }).result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("[REDACTED]");
      expect(result.errorMessage).not.toContain(secret);
    } finally {
      await cleanup();
    }
  });
});
