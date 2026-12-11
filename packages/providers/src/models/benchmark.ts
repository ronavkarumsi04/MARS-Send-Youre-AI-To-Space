import type { ChatRequest, ModelConfig } from "@mars/contracts";
import { createAnthropicAdapter } from "./anthropic";
import { readSseFrames } from "./http";
import { createOpenAICompatibleAdapter } from "./openai-compatible";

const frameCount = 10_000;
const pairs = 5_000;
const requestCount = 500;
const rounds = 9;
const encoder = new TextEncoder();

function streamFixture(raw: string) {
  const bytes = encoder.encode(raw);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    chunks.push(bytes.subarray(offset, offset + 4096));
  }
  return () => {
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[index++];
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    });
  };
}

const sse = streamFixture(
  Array.from({ length: frameCount }, (_, index) =>
    index % 25 === 0
      ? ': heartbeat\r\nevent: chunk\r\ndata: {"value":\r\ndata: "café"}\r\n\r\n'
      : 'data: {"value":"café"}\n\n',
  ).join(""),
);

const openAIStream = streamFixture(
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{\\"value\\":\\""}}]}}]}\n\n' +
    (
      'data: {"choices":[{"delta":{"content":"café"}}]}\n\n' +
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"x"}}]}}]}\n\n'
    ).repeat(pairs) +
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
);

const anthropicStream = streamFixture(
  'event: content_block_start\ndata: {"index":1,"content_block":{"type":"tool_use","id":"call_1","name":"lookup","input":{}}}\n\n' +
    'event: content_block_delta\ndata: {"index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"value\\":\\""}}\n\n' +
    (
      'event: content_block_delta\ndata: {"index":0,"delta":{"type":"text_delta","text":"café"}}\n\n' +
      'event: content_block_delta\ndata: {"index":1,"delta":{"type":"input_json_delta","partial_json":"x"}}\n\n'
    ).repeat(pairs) +
    'event: content_block_delta\ndata: {"index":1,"delta":{"type":"input_json_delta","partial_json":"\\"}"}}\n\nevent: message_stop\ndata: {}\n\n',
);

const conversation: ChatRequest = {
  messages: [
    { role: "system", content: "Use tools to verify your work. ".repeat(100) },
    ...Array.from({ length: 10 }, (_, index): ChatRequest["messages"] => [
      { role: "user", content: `Look up entry ${index}.` },
      {
        role: "assistant",
        tool_calls: [
          {
            id: `call_${index}`,
            name: "lookup",
            arguments: Object.freeze({ value: "café".repeat(100) }),
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: `call_${index}`,
        content: "Found the entry.",
      },
    ]).flat(),
  ],
  tools: Array.from({ length: 20 }, (_, index) => ({
    name: index === 0 ? "lookup" : `tool_${index}`,
    description: "Retrieve a matching entry from the catalog.",
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 8 }, (_, key) => [
          `field_${key}`,
          { type: "string", description: "The matching catalog entry." },
        ]),
      ),
    },
  })),
};

const stub = { id: "bench", baseUrl: "https://benchmark.invalid" };
const model: ModelConfig = {
  id: "bench",
  providerId: stub.id,
  model: "bench",
  capabilities: { tools: true, vision: false, contextWindow: 8192 },
  pricing: { free: true },
};
const smallRequest: ChatRequest = {
  messages: [{ role: "user", content: "Hi" }],
};

async function benchmark(
  label: string,
  count: number,
  unit: string,
  run: () => Promise<void>,
) {
  for (let i = 0; i < 3; i++) await run();
  const samples: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  samples.sort((left, right) => left - right);
  const median = samples[Math.floor(samples.length / 2)];
  if (median === undefined) throw new Error("No benchmark samples");
  console.log(
    `${label}: ${median.toFixed(3)} ms, ${Math.round((count * 1000) / median)} ${unit}/sec`,
  );
}

async function main() {
  console.log(`Bun ${Bun.version}; median of ${rounds} runs after 3 warm-ups`);
  await benchmark(
    "SSE parser (10,000 frames)",
    frameCount,
    "frames",
    async () => {
      let seen = 0;
      for await (const frame of readSseFrames(sse())) {
        if (frame.data.includes("café")) seen++;
      }
      if (seen !== frameCount) throw new Error("Unexpected SSE frame count");
    },
  );

  for (const kind of ["anthropic", "openai-compatible"] as const) {
    const create =
      kind === "anthropic"
        ? createAnthropicAdapter
        : createOpenAICompatibleAdapter;
    const stream = kind === "anthropic" ? anthropicStream : openAIStream;
    const provider = { ...stub, kind };
    const streaming = create(provider, {
      fetch: async () => new Response(stream()),
    });
    await benchmark(
      `${kind} stream (${pairs + 2} emitted events)`,
      pairs + 2,
      "events",
      async () => {
        let seen = 0;
        for await (const event of streaming.stream(smallRequest, model)) {
          seen++;
          if (
            event.type === "done" &&
            (event.response.content.length !== pairs * 4 ||
              event.response.toolCalls[0]?.arguments.value !==
                "x".repeat(pairs))
          ) {
            throw new Error("Unexpected streamed content");
          }
        }
        if (seen !== pairs + 2)
          throw new Error("Unexpected stream event count");
      },
    );

    const reply =
      kind === "anthropic"
        ? '{"type":"message","content":[],"stop_reason":"end_turn"}'
        : '{"choices":[{"message":{"content":""},"finish_reason":"stop"}]}';
    const completion = create(provider, {
      fetch: async (_url, init) => {
        if (typeof init?.body !== "string" || init.body.length < 10_000) {
          throw new Error("Unexpected request payload");
        }
        return new Response(reply);
      },
    });
    await benchmark(
      `${kind} request serialization + stub completion (${requestCount} ops)`,
      requestCount,
      "ops",
      async () => {
        for (let i = 0; i < requestCount; i++)
          await completion.complete(conversation, model);
      },
    );
  }
}

if (import.meta.main) await main();
