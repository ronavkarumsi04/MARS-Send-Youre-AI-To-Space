import { describe, expect, test } from "bun:test";
import { VllmClient, VllmError } from "./client";
import { VLLM_PIN } from "./pin";
import { VLLM_API_KEY_ENV } from "./provider";

describe("vLLM client retry, abort, and error safety", () => {
  test("recovers from 429 Retry-After and 503 on idempotent GETs", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const client = new VllmClient({
      url: "http://127.0.0.1:8000",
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
            headers: { "retry-after": "2" },
          });
        }
        if (calls === 2) {
          return new Response("service unavailable", { status: 503 });
        }
        return Response.json({ version: VLLM_PIN.version });
      },
    });
    const version = await client.version();
    expect(version).toBe(VLLM_PIN.version);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([2_000, 200]);
  });

  test("fails immediately without retry on 401/403 with actionable message and no key leak", async () => {
    for (const status of [401, 403]) {
      let calls = 0;
      const client = new VllmClient({
        url: "http://127.0.0.1:8000",
        apiKeyEnv: VLLM_API_KEY_ENV,
        env: { [VLLM_API_KEY_ENV]: "sk-vllm-secret-1234567890" },
        retry: { maxRetries: 3, baseDelayMs: 10, sleep: async () => {} },
        fetch: async () => {
          calls += 1;
          return new Response(
            "Unauthorized sk-vllm-secret-1234567890 Authorization: Bearer leak-token-1234",
            { status },
          );
        },
      });
      let caught: unknown;
      try {
        await client.models();
      } catch (err) {
        caught = err;
      }
      expect(calls).toBe(1);
      expect(caught).toBeInstanceOf(VllmError);
      const ve = caught as VllmError;
      expect(ve.code).toBe("unauthorized");
      expect(ve.retryable).toBe(false);
      expect(ve.message).toContain(VLLM_API_KEY_ENV);
      expect(ve.message).not.toContain("sk-vllm-secret-1234567890");
      expect(ve.message).not.toContain("leak-token-1234");
    }
  });

  test("aborts immediately during retry sleep when AbortSignal fires", async () => {
    const controller = new AbortController();
    let calls = 0;
    const client = new VllmClient({
      url: "http://127.0.0.1:8000",
      signal: controller.signal,
      retry: { maxRetries: 3, baseDelayMs: 5_000, maxDelayMs: 10_000 },
      fetch: async () => {
        calls += 1;
        setTimeout(() => controller.abort(new Error("vllm aborted")), 25);
        return new Response("too many requests", {
          status: 429,
          headers: { "retry-after": "10" },
        });
      },
    });
    const started = Date.now();
    await expect(client.version()).rejects.toThrow("vllm aborted");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toBe(1);
  });

  test("VllmError redacts bearer tokens and API keys if echoed in version mismatch", async () => {
    const client = new VllmClient({
      url: "http://127.0.0.1:8000",
      fetch: async () =>
        Response.json({
          version: "0.1.0 Authorization: Bearer vllm-leaked-token-999999",
        }),
    });
    let caught: unknown;
    try {
      await client.assertPinnedVersion();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VllmError);
    expect((caught as VllmError).code).toBe("version_mismatch");
    expect((caught as VllmError).message).not.toContain(
      "vllm-leaked-token-999999",
    );
    expect((caught as VllmError).message).toContain("[REDACTED]");
  });
});
