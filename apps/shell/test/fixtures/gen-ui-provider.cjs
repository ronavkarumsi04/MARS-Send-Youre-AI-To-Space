const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const fetchOriginal = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url) !== "https://openrouter.ai/api/v1/chat/completions")
    return fetchOriginal(url, options);
  const { messages, stream } = JSON.parse(options.body);
  if (!stream || !messages[0].content.includes("MetricGrid"))
    throw new Error(
      "Expected a streamed request with the Gen UI system prompt",
    );
  const reply = messages.at(-1).content;
  const initial =
    reply === "Show the deployment review for fixture-completed-verified";
  if (!initial) {
    const event = JSON.parse(reply);
    if (
      event.type !== "gen-ui.action" ||
      event.messageIndex !== 1 ||
      event.componentId !== "patch" ||
      event.event !== "accept" ||
      event.payload !== null
    )
      throw new Error("Expected a structured approval of the displayed diff");
  }
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(source) {
        const emit = (content) => {
          source.enqueue(
            encoder.encode(
              "data: " +
                JSON.stringify({
                  choices: [{ delta: { content } }],
                }) +
                "\n\n",
            ),
          );
        };
        if (initial) {
          emit(
            "### Deployment review\n\nThe staging checks are **healthy**.\n\n<gen-",
          );
          emit('ui name="MetricGrid" id="metrics">');
          const gate = join(__dirname, "gen-ui-release");
          while (!existsSync(gate))
            await delay(25, undefined, { signal: options.signal });
          emit(
            '{"metrics":[{"label":"Checks passed","value":"24 / 24","trend":"flat"},{"label":"Median latency","value":"124 ms","trend":"down"}]}</gen-',
          );
          emit("ui>\n\nReview this proposed change before continuing.\n\n");
          emit(
            '<gen-ui name="DiffViewer" id="patch">{"file":"config/staging.json","diff":"- \\"replicas\\": 2\\n+ \\"replicas\\": 3"}</gen-ui>',
          );
          emit(
            '\n\n<gen-ui name="ActionGroup" id="invalid">{"actions":"not an array"}</gen-ui>\n\nNo files were changed.',
          );
        } else {
          emit(
            "**Approval received.** The review is recorded; no files were changed.",
          );
          emit(
            '\n\n<gen-ui name="WorkbenchTask" id="task">{"taskId":"fixture-completed-verified"}</gen-ui>\n\n',
          );
          emit(
            '<gen-ui name="TaskArtifacts" id="artifacts">{"taskId":"fixture-completed-verified"}</gen-ui>',
          );
        }
        source.enqueue(encoder.encode("data: [DONE]\n\n"));
        source.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

require("./main.cjs");
