import { describe, expect, test } from "bun:test";
import { probeOmniRoute } from "./health";
import { OmniRouteProcessError } from "./process";
import { OMNIROUTE_API_KEY_ENV } from "./provider";

describe("omniroute retry, abort, and redaction hardening", () => {
  test("probeOmniRoute recovers from 429 Retry-After and 503 with bounded retry", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const probe = await probeOmniRoute({
      url: "http://127.0.0.1:20128",
      env: { [OMNIROUTE_API_KEY_ENV]: "sk-omni-secret-1234567890" },
      retry: {
        maxRetries: 3,
        baseDelayMs: 100,
        maxDelayMs: 3_000,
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
          return new Response("temporarily unavailable", { status: 503 });
        }
        return Response.json({
          data: [{ id: "groq/llama-3.3-70b-versatile" }],
        });
      },
    });
    expect(probe.reachable).toBe(true);
    expect(probe.models_endpoint).toBe(true);
    expect(probe.authorized).toBe(true);
    expect(probe.model_count).toBe(1);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([2_000, 200]);
  });

  test("probeOmniRoute never retries non-retryable 401/403", async () => {
    for (const status of [401, 403]) {
      let calls = 0;
      const probe = await probeOmniRoute({
        url: "http://127.0.0.1:20128",
        retry: { maxRetries: 3, baseDelayMs: 10, sleep: async () => {} },
        fetch: async () => {
          calls += 1;
          return new Response("denied", { status });
        },
      });
      expect(calls).toBe(1);
      expect(probe.authorized).toBe(false);
      expect(probe.status).toBe(status);
    }
  });

  test("probeOmniRoute aborts immediately during retry sleep", async () => {
    const controller = new AbortController();
    let calls = 0;
    const started = Date.now();
    await expect(
      probeOmniRoute({
        url: "http://127.0.0.1:20128",
        signal: controller.signal,
        retry: { maxRetries: 3, baseDelayMs: 5_000, maxDelayMs: 10_000 },
        fetch: async () => {
          calls += 1;
          setTimeout(() => controller.abort(new Error("probe cancelled")), 25);
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "10" },
          });
        },
      }),
    ).rejects.toThrow("probe cancelled");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toBe(1);
  });

  test("OmniRouteProcessError redacts bearer tokens and API keys", () => {
    const error = new OmniRouteProcessError(
      "Failed with Authorization: Bearer topsecret12345678 and sk-or-v1-secret12345678",
    );
    expect(error.message).not.toContain("topsecret12345678");
    expect(error.message).not.toContain("sk-or-v1-secret12345678");
    expect(error.message).toContain("[REDACTED]");
  });
});
