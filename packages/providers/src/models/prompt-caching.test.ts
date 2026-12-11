import { expect, test } from "bun:test";
import {
  type ChatRequest,
  ChatResponseSchema,
  type ModelConfig,
} from "@mars/contracts";
import type { AdapterOptions } from "./adapter-types";
import { createAnthropicAdapter } from "./anthropic";
import { readSseFrames } from "./http";
import { createOpenAICompatibleAdapter } from "./openai-compatible";

const request: ChatRequest = {
  messages: [
    { role: "system", content: "Instructions" },
    { role: "user", content: [{ type: "text", text: "Prior question" }] },
    { role: "assistant", content: "Prior answer" },
    { role: "user", content: "Latest question" },
  ],
  tools: [
    { name: "lookup", description: "Lookup", parameters: { type: "object" } },
  ],
};
const marker = { type: "ephemeral" };
const target: ModelConfig = {
  id: "model",
  providerId: "stub",
  model: "model",
  capabilities: { tools: true, vision: false, contextWindow: 4096 },
  pricing: { free: true },
};

function fixture(
  id: string,
  opts: AdapterOptions = {},
  hostname = "stub.invalid",
) {
  const bodies: Record<string, unknown>[] = [];
  const headers: Headers[] = [];
  const kind = id === "anthropic" ? "anthropic" : "openai-compatible";
  const create =
    kind === "anthropic"
      ? createAnthropicAdapter
      : createOpenAICompatibleAdapter;
  const adapter = create(
    { id, kind, baseUrl: `https://${hostname}`, apiKeyEnv: "TEST_KEY" },
    {
      ...opts,
      fetch: async (url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        headers.push(new Headers(init?.headers));
        if (opts.fetch) return opts.fetch(url, init);
        return Response.json(
          kind === "anthropic"
            ? { type: "message", content: [], stop_reason: "end_turn" }
            : {
                choices: [{ message: { content: "" }, finish_reason: "stop" }],
              },
        );
      },
    },
  );
  return { adapter, bodies, headers };
}

test("Anthropic marks stable system, tools and history without modifying the caller's request", async () => {
  const { adapter, bodies } = fixture("anthropic", { promptCaching: true });
  const original = structuredClone(request);
  await adapter.complete(request, target);
  expect(bodies[0]).toMatchObject({
    system: [{ type: "text", text: "Instructions", cache_control: marker }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Prior question", cache_control: marker },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Prior answer" }] },
      { role: "user", content: "Latest question" },
    ],
    tools: [{ name: "lookup", cache_control: marker }],
  });
  expect(request).toEqual(original);
});

test("explicit Anthropic caching leaves empty or absent sections alone and can mark tool-result history", async () => {
  const { adapter, bodies } = fixture("anthropic", { promptCaching: true });
  await adapter.complete(
    {
      messages: [
        { role: "system", content: "" },
        { role: "user", content: "Hi" },
      ],
      tools: [],
    },
    target,
  );
  expect(bodies[0]).toEqual({
    model: "model",
    max_tokens: 1024,
    messages: [{ role: "user", content: "Hi" }],
    tools: [],
  });
  await adapter.complete(
    {
      messages: [
        { role: "user", content: "Run lookup" },
        {
          role: "assistant",
          tool_calls: [{ id: "call", name: "lookup", arguments: {} }],
        },
        { role: "tool", tool_call_id: "call", content: "Found" },
        { role: "assistant", content: "Done" },
        { role: "user", content: "Thanks" },
      ],
    },
    target,
  );
  expect(bodies[1]).toMatchObject({
    messages: [
      { role: "user", content: "Run lookup" },
      { role: "assistant" },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call",
            content: "Found",
            cache_control: marker,
          },
        ],
      },
      { role: "assistant" },
      { role: "user", content: "Thanks" },
    ],
  });
});

test("large stable Anthropic prompts are marked by default unless explicitly disabled", async () => {
  const large: ChatRequest = {
    messages: [
      { role: "system", content: "Instructions ".repeat(1000) },
      { role: "user", content: "Hello" },
    ],
  };
  for (const promptCaching of [undefined, false]) {
    const { adapter, bodies } = fixture("anthropic", {
      ...(promptCaching === false ? { promptCaching } : {}),
    });
    await adapter.complete(large, target);
    expect(Array.isArray(bodies[0]?.system)).toBe(promptCaching !== false);
  }
});

test("OpenAI routes on a stable opaque key but changes it when a tool schema changes", async () => {
  const { adapter, bodies } = fixture("openai", {}, "api.openai.com");
  await adapter.complete(request, target);
  await adapter.complete(
    {
      ...request,
      messages: [...request.messages, { role: "user", content: "Follow-up" }],
    },
    target,
  );
  await adapter.complete(
    {
      ...request,
      tools: [
        {
          name: "lookup",
          description: "Lookup",
          parameters: { type: "object", required: ["id"] },
        },
      ],
    },
    target,
  );
  const key = bodies[0]?.prompt_cache_key;
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(bodies[1]?.prompt_cache_key).toBe(key);
  expect(bodies[2]?.prompt_cache_key).not.toBe(key);
});

test("OpenAI opt-out, gateway override, and Gemini's implicit caching preserve compatible wire shapes", async () => {
  for (const [id, host, options, key] of [
    [
      "openai",
      "api.openai.com",
      { promptCaching: false, promptCacheKey: "ignored" },
      undefined,
    ],
    ["gateway", "stub.invalid", { promptCacheKey: "workspace" }, "workspace"],
    [
      "gemini",
      "generativelanguage.googleapis.com",
      { promptCaching: true, promptCacheKey: "ignored" },
      undefined,
    ],
    ["groq", "api.groq.com", { promptCaching: true }, undefined],
  ] as const) {
    const { adapter, bodies } = fixture(id, options, host);
    await adapter.complete(request, target);
    expect(bodies[0]?.prompt_cache_key).toBe(key);
    expect(bodies[0]?.messages).toEqual(request.messages);
  }
});

test("OpenRouter uses only supported message-content breakpoints", async () => {
  const { adapter, bodies } = fixture(
    "openrouter",
    { promptCaching: true },
    "openrouter.ai",
  );
  for (const model of [
    "anthropic/claude-sonnet",
    "google/gemini-2.5-flash",
    "google/gemma-3",
    "openai/gpt-4o",
  ]) {
    await adapter.complete(request, { ...target, model });
  }
  for (const body of bodies.slice(0, 2)) {
    expect(body).toMatchObject({
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: "Instructions", cache_control: marker },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Prior question", cache_control: marker },
          ],
        },
        ...request.messages.slice(2),
      ],
    });
    expect(JSON.stringify(body.tools)).not.toContain("cache_control");
  }
  for (const body of bodies.slice(2))
    expect(body.messages).toEqual(request.messages);
});

test("cache usage is reported in completions and terminal stream usage while invalid counters are ignored", async () => {
  const cases = [
    {
      id: "anthropic",
      usage: {
        input_tokens: 3,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 9,
      },
      expected: { cacheReadTokens: 0, cacheWriteTokens: 9 },
    },
    {
      id: "openai",
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        prompt_tokens_details: { cached_tokens: 1, cache_write_tokens: 0 },
      },
      expected: { cacheReadTokens: 1, cacheWriteTokens: 0 },
    },
    {
      id: "openrouter",
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: -1,
      },
      expected: { cacheReadTokens: 2 },
    },
    {
      id: "gemini",
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        prompt_tokens_details: { cached_tokens: 0.5 },
      },
      expected: {},
    },
  ];
  for (const { id, usage, expected } of cases) {
    const anthropic = id === "anthropic";
    const { adapter, bodies } = fixture(
      id,
      {
        fetch: async (_url, init) => {
          if (!JSON.parse(String(init?.body)).stream) {
            return Response.json(
              anthropic
                ? {
                    type: "message",
                    content: [],
                    stop_reason: "end_turn",
                    usage,
                  }
                : {
                    choices: [
                      { message: { content: "" }, finish_reason: "stop" },
                    ],
                    usage,
                  },
            );
          }
          const sse = anthropic
            ? [
                {
                  type: "message_start",
                  message: { usage: { ...usage, output_tokens: undefined } },
                },
                { type: "message_delta", usage: { output_tokens: 2 } },
                { type: "message_stop" },
              ]
            : [{ choices: [], usage }, "[DONE]"];
          return new Response(
            sse
              .map(
                (event) =>
                  `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`,
              )
              .join(""),
          );
        },
      },
      id === "openai" ? "api.openai.com" : "stub.invalid",
    );
    const completion = ChatResponseSchema.parse(
      await adapter.complete(request, target),
    );
    expect(completion.usage).toEqual({
      inputTokens: 3,
      outputTokens: 2,
      ...expected,
    });
    let done = false;
    for await (const event of adapter.stream(request, target)) {
      if (event.type !== "done") continue;
      done = true;
      expect(event.response.usage).toEqual(completion.usage);
    }
    expect(done).toBe(true);
    expect(bodies[1]?.stream_options).toEqual(
      id === "openai" ? { include_usage: true } : undefined,
    );
  }
});

test("cache-enabled adapter errors do not echo prompts, keys, or provider body", async () => {
  const { adapter } = fixture(
    "openai",
    {
      env: { TEST_KEY: "example-api-credential" },
      promptCacheKey: "example-cache-key",
      fetch: async () =>
        Response.json({
          error: {
            type: "rate_limit_error",
            message: "Instructions example-api-credential example-cache-key",
          },
        }),
    },
    "api.openai.com",
  );
  await expect(adapter.complete(request, target)).rejects.toMatchObject({
    status: 429,
    message: "Provider returned an error envelope (HTTP 429).",
  });
});

test("repeat serialization observes mutable tool definitions and nested arguments and refreshes credentials", async () => {
  const args = { nested: { value: "first" } };
  const input: ChatRequest = {
    messages: [
      {
        role: "assistant",
        tool_calls: [
          { id: "call", name: "lookup", arguments: Object.freeze(args) },
        ],
      },
    ],
    tools: [{ name: "lookup", description: "first", parameters: {} }],
  };
  const env = { TEST_KEY: "first-test-key" };
  const { adapter, bodies, headers } = fixture("stub", {
    env,
    headers: { Authorization: "override", "X-Test": "header" },
  });
  await adapter.complete(input, target);
  args.nested.value = "second";
  const tool = input.tools?.[0];
  if (!tool) throw new Error("Missing fixture tool");
  tool.description = "second";
  env.TEST_KEY = "second-test-key";
  await adapter.complete(input, target);
  expect(bodies[1]).toMatchObject({
    tools: [{ function: { description: "second" } }],
    messages: [
      {
        tool_calls: [
          { function: { arguments: '{"nested":{"value":"second"}}' } },
        ],
      },
    ],
  });
  expect(headers.map((entry) => entry.get("authorization"))).toEqual([
    "Bearer first-test-key",
    "Bearer second-test-key",
  ]);
  expect(headers[1]?.get("x-test")).toBe("header");
});

test("SSE preserves split UTF-8/CRLF, multiline and empty data, and dispatches a trailing unterminated frame", async () => {
  const bytes = new TextEncoder().encode(
    ": comment\r\nevent: reset\r\n\r\nevent: chunk\r\ndata: café\r\ndata:  more\r\n\r\ndata:\n\nignore: value\ndata: tail",
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const frames = [];
  for await (const frame of readSseFrames(body)) frames.push(frame);
  expect(frames).toEqual([
    { event: "chunk", data: "café\n more" },
    { event: "", data: "" },
    { event: "", data: "tail" },
  ]);
  const empty = new Response(": heartbeat\n\n").body;
  if (!empty) throw new Error("Missing fixture body");
  for await (const frame of readSseFrames(empty))
    throw new Error(`Unexpected frame: ${frame.data}`);
});
