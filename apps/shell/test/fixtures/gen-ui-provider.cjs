const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const fetchOriginal = globalThis.fetch;
const card = (name, id, props) =>
  `\n\n<gen-ui name="${name}" id="${id}">${JSON.stringify(props)}</gen-ui>`;
const longValue = "artifact-output-content-identifier-1234567890".repeat(3);
const workspace = dirname(__dirname);
const decisions = [
  card("PlanChecklist", "release-plan", {
    title: "Release verification",
    steps: [
      { id: "build", label: "Build desktop bundle", status: "passed" },
      {
        id: "responsive",
        label: "Check desktop and narrow layouts",
        status: "running",
        notes: "Verify the chat cards and confirm decisions survive a reload.",
      },
      { id: "snapshot", label: "Compare snapshot baseline", status: "failed" },
      { id: "sign", label: "Verify installer signing", status: "pending" },
      { id: "publish", label: "Publish from this session", status: "skipped" },
    ],
  }),
  card("CommandPreview", "verify-command", {
    title: "Write local verification marker",
    command: `printf '%s\\n' '${longValue}' > '${join(workspace, "gen-ui-command-ran")}'`,
    cwd: workspace,
    risk: "medium",
    permissions: ["Write verification marker", "No network requested"],
  }),
  card("MetricGrid", "verification-metrics", {
    title: "Existing cards",
    metrics: [{ label: "Checks", value: 5 }],
  }),
  card("InteractiveTable", "verification-data", {
    columns: ["Check", "Output identifier", "Status"],
    rows: [["Desktop", longValue, "Ready"]],
  }),
  card("ActionGroup", "verification-choices", {
    actions: [{ id: "explain", label: "Explain the verification results" }],
  }),
  card("ParameterForm", "verification-options", {
    fields: [
      {
        id: "view",
        label: "Viewport",
        type: "select",
        options: ["Desktop", "Narrow"],
      },
    ],
  }),
  card("DiffViewer", "verification-diff", {
    file: "verification.txt",
    diff: `- baseline\n+ ${longValue}`,
  }),
  card("WorkbenchTask", "verification-task", {
    taskId: "fixture-completed-verified",
  }),
  card("TaskArtifacts", "verification-artifacts", {
    taskId: "fixture-completed-verified",
  }),
].join("");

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
  const preview = reply === "Show the release verification plan and command";
  let event;
  if (!initial && !preview) {
    event = JSON.parse(reply);
    const expected = {
      patch: "accept",
      "release-plan": "approvePlan",
      "verify-command": "allowCommandOnce",
    };
    if (
      event.type !== "gen-ui.action" ||
      event.messageIndex !== 1 ||
      !Object.hasOwn(expected, event.componentId) ||
      event.event !== expected[event.componentId] ||
      event.payload !== null
    )
      throw new Error("Expected a structured decision on a displayed card");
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
        } else if (preview) {
          emit(decisions);
        } else if (event.componentId !== "patch") {
          emit("**Decision recorded.** No command was run.");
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
