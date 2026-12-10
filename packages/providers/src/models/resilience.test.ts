import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRequest, ModelConfig, ProviderConfig } from "@mars/contracts";
import { createAnthropicAdapter } from "./anthropic";
import { NoModelAvailableError, ProviderError } from "./errors";
import { parseRetryAfter, retryAfterFromHeaders } from "./http";
import { createOpenAICompatibleAdapter } from "./openai-compatible";
import { redactSecrets } from "./redact";
import { loadModelRegistry } from "./registry";
import { computeBackoffDelayMs, sleepWithSignal } from "./retry";
import { ModelRouter } from "./router";

const CHAT_REQUEST: ChatRequest = {
  messages: [{ role: "user", content: "Hello" }],
};

function makeModel(
  id: string,
  providerId: string,
  overrides: Partial<ModelConfig> = {},
): ModelConfig {
  return {
    id,
    providerId,
    model: id,
    capabilities: { tools: true, vision: false, contextWindow: 8192 },
    pricing: { free: true },
    ...overrides,
  };
}

function makeProvider(
  id: string,
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id,
    kind: "openai-compatible",
    baseUrl: "https://models.example/v1",
    apiKeyEnv: "TEST_PROVIDER_API_KEY",
    ...overrides,
  };
}

function openaiOkResponse(content = "ok"): Response {
  return Response.json({
    choices: [
      {
        message: { content, tool_calls: [] },
        finish_reason: "stop",
      },
    ],
  });
}

function openaiSseResponse(chunks: string[]): Response {
  const payload = `${chunks
    .map(
      (text) =>
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    )
    .join(
      "",
    )}data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function anthropicOkResponse(text = "ok"): Response {
  return Response.json({
    type: "message",
    model: "claude-test",
    stop_reason: "end_turn",
    content: [{ type: "text", text }],
  });
}

function anthropicSseResponse(chunks: string[]): Response {
  const frames = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-test", usage: { input_tokens: 4 } } })}\n\n`,
    ...chunks.map(
      (text) =>
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    ),
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  return new Response(frames.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("backoff, Retry-After, and AbortSignal sleep", () => {
  test("computes bounded exponential backoff with deterministic jitter", () => {
    const policy = {
      baseDelayMs: 200,
      maxDelayMs: 1_000,
      jitterRatio: 0.25,
    };
    expect(computeBackoffDelayMs(0, { ...policy, random: () => 0 })).toBe(150);
    expect(computeBackoffDelayMs(0, { ...policy, random: () => 1 })).toBe(200);
    expect(computeBackoffDelayMs(1, { ...policy, random: () => 0.5 })).toBe(
      350,
    );
    expect(computeBackoffDelayMs(2, { ...policy, random: () => 1 })).toBe(800);
    // Clamped at maxDelayMs
    expect(computeBackoffDelayMs(5, { ...policy, random: () => 1 })).toBe(
      1_000,
    );
    expect(computeBackoffDelayMs(5, { ...policy, random: () => 0 })).toBe(750);
  });

  test("honors explicit retryAfterMs and caps it at maxDelayMs", () => {
    expect(computeBackoffDelayMs(0, { maxDelayMs: 5_000 }, 2_500)).toBe(2_500);
    expect(computeBackoffDelayMs(0, { maxDelayMs: 5_000 }, 60_000)).toBe(5_000);
    expect(computeBackoffDelayMs(0, { maxDelayMs: 5_000 }, 0)).toBe(0);
  });

  test("parses Retry-After seconds, HTTP dates, retry-after-ms, and rejects blank/invalid values", () => {
    expect(parseRetryAfter("3")).toBe(3_000);
    expect(parseRetryAfter("  1.5  ")).toBe(1_500);
    expect(parseRetryAfter("   ")).toBeUndefined();
    expect(parseRetryAfter("-5")).toBeUndefined();
    expect(parseRetryAfter("not-a-date")).toBeUndefined();
    const futureDate = new Date(Date.now() + 5_000).toUTCString();
    const parsedDate = parseRetryAfter(futureDate);
    expect(parsedDate).toBeDefined();
    expect(parsedDate ?? 0).toBeGreaterThan(2_000);
    expect(parsedDate ?? 0).toBeLessThanOrEqual(6_000);

    const headers = new Headers({
      "retry-after-ms": "450",
      "retry-after": "5",
    });
    expect(retryAfterFromHeaders(headers)).toBe(450);
  });

  test("sleepWithSignal aborts immediately when pre-aborted or aborted mid-sleep", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("already cancelled"));
    await expect(sleepWithSignal(10_000, preAborted.signal)).rejects.toThrow(
      "already cancelled",
    );

    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(new Error("aborted mid-sleep")), 20);
    await expect(sleepWithSignal(10_000, controller.signal)).rejects.toThrow(
      "aborted mid-sleep",
    );
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("adapter retry and failure injection", () => {
  test("OpenAI-compatible complete recovers from 429 with Retry-After and 503", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const adapter = createOpenAICompatibleAdapter(makeProvider("openai"), {
      env: { TEST_PROVIDER_API_KEY: "sk-test-secret-1234567890" },
      retry: {
        maxRetries: 3,
        baseDelayMs: 100,
        maxDelayMs: 5_000,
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
        return openaiOkResponse("recovered");
      },
    });
    const result = await adapter.complete(
      CHAT_REQUEST,
      makeModel("m1", "openai"),
    );
    expect(result.content).toBe("recovered");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([2_000, 200]);
  });

  test("Anthropic complete and stream recover from 429 Retry-After and 502", async () => {
    let completeCalls = 0;
    const completeSleeps: number[] = [];
    const anthropicProvider = makeProvider("anthropic", {
      kind: "anthropic",
      baseUrl: "https://api.anthropic.test",
      apiKeyEnv: "ANTHROPIC_API_KEY",
    });
    const completeAdapter = createAnthropicAdapter(anthropicProvider, {
      env: { ANTHROPIC_API_KEY: "sk-ant-secret-9876543210" },
      retry: {
        maxRetries: 2,
        baseDelayMs: 100,
        maxDelayMs: 4_000,
        random: () => 1,
        sleep: async (ms) => {
          completeSleeps.push(ms);
        },
      },
      fetch: async () => {
        completeCalls += 1;
        if (completeCalls === 1) {
          return new Response("slow down", {
            status: 429,
            headers: { "retry-after": "3" },
          });
        }
        return anthropicOkResponse("anthropic-ok");
      },
    });
    const completeResult = await completeAdapter.complete(
      CHAT_REQUEST,
      makeModel("claude-test", "anthropic"),
    );
    expect(completeResult.content).toBe("anthropic-ok");
    expect(completeCalls).toBe(2);
    expect(completeSleeps).toEqual([3_000]);

    let streamCalls = 0;
    const streamSleeps: number[] = [];
    const streamAdapter = createAnthropicAdapter(anthropicProvider, {
      env: { ANTHROPIC_API_KEY: "sk-ant-secret-9876543210" },
      retry: {
        maxRetries: 2,
        baseDelayMs: 150,
        maxDelayMs: 4_000,
        random: () => 1,
        sleep: async (ms) => {
          streamSleeps.push(ms);
        },
      },
      fetch: async () => {
        streamCalls += 1;
        if (streamCalls === 1) {
          return new Response("bad gateway", { status: 502 });
        }
        return anthropicSseResponse(["hello ", "world"]);
      },
    });
    let text = "";
    for await (const event of streamAdapter.stream(
      CHAT_REQUEST,
      makeModel("claude-test", "anthropic"),
    )) {
      if (event.type === "text-delta") text += event.text;
    }
    expect(text).toBe("hello world");
    expect(streamCalls).toBe(2);
    expect(streamSleeps).toEqual([150]);
  });

  test("stream retries before first delta, but never retries after emitting content", async () => {
    let preDeltaCalls = 0;
    const preDeltaAdapter = createOpenAICompatibleAdapter(
      makeProvider("stub"),
      {
        retry: {
          maxRetries: 2,
          baseDelayMs: 10,
          sleep: async () => {},
        },
        fetch: async () => {
          preDeltaCalls += 1;
          if (preDeltaCalls === 1) throw new Error("ECONNRESET");
          return openaiSseResponse(["recovered-stream"]);
        },
      },
    );
    let recovered = "";
    for await (const event of preDeltaAdapter.stream(
      CHAT_REQUEST,
      makeModel("m1", "stub"),
    )) {
      if (event.type === "text-delta") recovered += event.text;
    }
    expect(recovered).toBe("recovered-stream");
    expect(preDeltaCalls).toBe(2);

    let postDeltaCalls = 0;
    const postDeltaAdapter = createOpenAICompatibleAdapter(
      makeProvider("stub"),
      {
        retry: {
          maxRetries: 3,
          baseDelayMs: 10,
          sleep: async () => {},
        },
        fetch: async () => {
          postDeltaCalls += 1;
          const encoder = new TextEncoder();
          let step = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (step === 0) {
                step += 1;
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`,
                  ),
                );
              } else {
                controller.error(new Error("socket dropped"));
              }
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      },
    );
    const emitted: string[] = [];
    await expect(
      (async () => {
        for await (const event of postDeltaAdapter.stream(
          CHAT_REQUEST,
          makeModel("m1", "stub"),
        )) {
          if (event.type === "text-delta") emitted.push(event.text);
        }
      })(),
    ).rejects.toMatchObject({ name: "ProviderError", retryable: false });
    expect(emitted).toEqual(["partial"]);
    expect(postDeltaCalls).toBe(1);
  });

  test("abort during retry sleep cancels immediately without issuing another request", async () => {
    const controller = new AbortController();
    let calls = 0;
    const adapter = createOpenAICompatibleAdapter(makeProvider("stub"), {
      signal: controller.signal,
      retry: {
        maxRetries: 3,
        baseDelayMs: 5_000,
        maxDelayMs: 10_000,
      },
      fetch: async () => {
        calls += 1;
        setTimeout(() => controller.abort(new Error("user cancelled")), 25);
        return new Response("too many requests", {
          status: 429,
          headers: { "retry-after": "10" },
        });
      },
    });
    const started = Date.now();
    await expect(
      adapter.complete(CHAT_REQUEST, makeModel("m1", "stub")),
    ).rejects.toThrow("user cancelled");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toBe(1);
  });

  test("non-retryable 401/402/403/400/404/422/501 and quota-exhausted 429 fail immediately without retry", async () => {
    for (const [status, expectedCode, expectedHint] of [
      [401, "invalid_api_key", "TEST_PROVIDER_API_KEY"],
      [402, "quota_exceeded", "billing"],
      [403, "forbidden", "permissions"],
      [400, "bad_request", "rejected the request"],
      [404, "not_found", "not found"],
      [422, "bad_request", "rejected the request"],
      [501, "bad_request", "does not support"],
    ] as const) {
      let calls = 0;
      const adapter = createOpenAICompatibleAdapter(makeProvider("stub"), {
        env: { TEST_PROVIDER_API_KEY: "sk-live-do-not-leak-99999999" },
        retry: { maxRetries: 3, baseDelayMs: 10, sleep: async () => {} },
        fetch: async () => {
          calls += 1;
          return new Response(
            `raw secret sk-live-do-not-leak-99999999 Authorization: Bearer secret-token-abc`,
            { status },
          );
        },
      });
      let caught: unknown;
      try {
        await adapter.complete(CHAT_REQUEST, makeModel("m1", "stub"));
      } catch (err) {
        caught = err;
      }
      expect(calls).toBe(1);
      expect(caught).toBeInstanceOf(ProviderError);
      const pe = caught as ProviderError;
      expect(pe.code).toBe(expectedCode);
      expect(pe.retryable).toBe(false);
      expect(pe.message).toContain(expectedHint);
      expect(pe.message).not.toContain("sk-live-do-not-leak-99999999");
      expect(pe.message).not.toContain("secret-token-abc");
    }

    // HTTP 429 with structured insufficient_quota is non-retryable quota_exceeded
    let quotaCalls = 0;
    const quotaAdapter = createOpenAICompatibleAdapter(makeProvider("stub"), {
      retry: { maxRetries: 3, baseDelayMs: 10, sleep: async () => {} },
      fetch: async () => {
        quotaCalls += 1;
        return Response.json(
          {
            error: {
              code: "insufficient_quota",
              message: "Echoing sk-secret-should-never-appear-12345",
            },
          },
          { status: 429 },
        );
      },
    });
    let quotaError: unknown;
    try {
      await quotaAdapter.complete(CHAT_REQUEST, makeModel("m1", "stub"));
    } catch (err) {
      quotaError = err;
    }
    expect(quotaCalls).toBe(1);
    expect(quotaError).toBeInstanceOf(ProviderError);
    expect((quotaError as ProviderError).code).toBe("quota_exceeded");
    expect((quotaError as ProviderError).retryable).toBe(false);
    expect((quotaError as ProviderError).message).toContain("quota or billing");
    expect((quotaError as ProviderError).message).not.toContain(
      "sk-secret-should-never-appear-12345",
    );
  });

  test("unreachable endpoint produces actionable error without leaking URL credentials", async () => {
    const adapter = createOpenAICompatibleAdapter(makeProvider("stub"), {
      fetch: async () => {
        throw new Error(
          "connect ECONNREFUSED https://user:supersecret@models.example/v1?api_key=sk-leak-1234567890",
        );
      },
    });
    let caught: unknown;
    try {
      await adapter.complete(CHAT_REQUEST, makeModel("m1", "stub"));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const pe = caught as ProviderError;
    expect(pe.code).toBe("unreachable");
    expect(pe.retryable).toBe(true);
    expect(pe.timedOut).toBe(false);
    expect(pe.message).toContain("unreachable");
    expect(pe.message).not.toContain("supersecret");
    expect(pe.message).not.toContain("sk-leak-1234567890");
  });
});

describe("secret redaction and router stream cancellation", () => {
  test("redactSecrets masks API keys, auth headers, bearer tokens, URL creds, and custom secrets", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      "x-api-key: my-anthropic-key-xyz",
      "key=sk-ant-api03-1234567890abcdef",
      "openai=sk-proj-abcdef1234567890",
      "openrouter=sk-or-v1-abcdef1234567890",
      "url=https://admin:topsecret@proxy.example/v1?api_key=querysecret&ok=1",
      "custom=custom-opaque-secret-value",
    ].join(" | ");

    const cleaned = redactSecrets(raw, ["custom-opaque-secret-value"]);
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(cleaned).not.toContain("my-anthropic-key-xyz");
    expect(cleaned).not.toContain("sk-ant-api03-1234567890abcdef");
    expect(cleaned).not.toContain("sk-proj-abcdef1234567890");
    expect(cleaned).not.toContain("sk-or-v1-abcdef1234567890");
    expect(cleaned).not.toContain("topsecret");
    expect(cleaned).not.toContain("querysecret");
    expect(cleaned).not.toContain("custom-opaque-secret-value");
    expect(cleaned).toContain("ok=1");
    expect(cleaned).toContain("[REDACTED]");

    const pe = new ProviderError(
      "stub",
      "Failed with Authorization: Bearer secretToken12345678 and sk-ant-abcdef12345678",
      { retryable: false },
    );
    expect(pe.message).not.toContain("secretToken12345678");
    expect(pe.message).not.toContain("sk-ant-abcdef12345678");

    const nma = new NoModelAvailableError([
      {
        modelId: "m1",
        reason: "x-api-key: leaked-key-9999999",
      },
    ]);
    expect(nma.message).not.toContain("leaked-key-9999999");
  });

  test("ModelRouter.stream respects AbortSignal during retry sleep without falling back", async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-resilience-"));
    try {
      const marsHome = join(root, "mars-home");
      const cwd = join(root, "project");
      await mkdir(marsHome, { recursive: true });
      await mkdir(cwd, { recursive: true });
      await writeFile(
        join(marsHome, "models.json"),
        JSON.stringify({
          version: 1,
          providers: [
            makeProvider("a", {
              baseUrl: "https://a.example/v1",
              apiKeyEnv: undefined,
            }),
            makeProvider("b", {
              baseUrl: "https://b.example/v1",
              apiKeyEnv: undefined,
            }),
          ],
          models: [makeModel("first", "a"), makeModel("second", "b")],
          routes: { default: ["first", "second"] },
          policy: { allowPaid: false },
        }),
      );
      const registry = await loadModelRegistry({
        cwd,
        home: root,
        env: { MARS_HOME: marsHome },
      });
      const controller = new AbortController();
      let calls = 0;
      const router = new ModelRouter(registry, {
        retry: { maxRetries: 3, baseDelayMs: 5_000, maxDelayMs: 10_000 },
        adapterOptions: {
          fetch: async () => {
            calls += 1;
            setTimeout(
              () => controller.abort(new Error("stream cancelled")),
              25,
            );
            return new Response("busy", {
              status: 429,
              headers: { "retry-after": "10" },
            });
          },
        },
      });
      const started = Date.now();
      await expect(
        (async () => {
          for await (const _event of router.stream(
            CHAT_REQUEST,
            {},
            controller.signal,
          )) {
            // drain
          }
        })(),
      ).rejects.toThrow("stream cancelled");
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(calls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
