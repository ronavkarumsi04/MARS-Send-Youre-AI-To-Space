import { chatParser } from "../../src/gen-ui/parser";
import { validateComponent } from "../../src/gen-ui/registry";
import { StreamRenderer } from "../../src/gen-ui/StreamRenderer";
import { createDesktopUI } from "../../src/renderer/desktop-ui";
import type { ShellDocument } from "../../src/renderer/dom";
import type {
  AssistantApi,
  AssistantSession,
} from "../../src/shared/assistant";
import type { ShellBridge } from "../../src/shared/methods";

const props = {
  columns: ["Name", "Count"],
  rows: Array.from({ length: 30 }, (_, i) => [`Entry ${i}`, i]),
};
const card = (id: string) =>
  `<gen-ui name="InteractiveTable" id="${id}">\n${JSON.stringify(props)}\n</gen-ui>`;
const reply = [
  ...Array.from(
    { length: 12 },
    (_, i) =>
      `### Section ${i}\n\n${card(`table-${i}`)}\n\n${"Streaming sample text with words ".repeat(44)}.\n\n`,
  ),
  "End of reply.",
].join("");
const chunks = reply.match(/[\s\S]{1,8}/g) ?? [];
const doc = document as unknown as ShellDocument;

function median(name: string, run: () => void, repetitions: number) {
  run();
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now();
    for (let i = 0; i < repetitions; i++) run();
    return (performance.now() - start) / repetitions;
  }).sort((a, b) => a - b);
  return `${name}: ${samples[2]?.toFixed(2)} ms`;
}

async function measureDesktop() {
  const session: AssistantSession = {
    id: "01234567-89ab-4cde-8fab-0123456789ab",
    title: "Long conversation",
    messages: Array.from({ length: 96 }, (_, i) =>
      i % 2 === 0
        ? { role: "user" as const, content: `Review ${i}` }
        : {
            role: "assistant" as const,
            content: `### Review ${i}\n\n${card("table")}`,
          },
    ),
  };
  let emit: ((text: string) => void) | undefined;
  let finish: (() => void) | undefined;
  let listener: Parameters<NonNullable<AssistantApi["onDelta"]>>[0] | undefined;
  const api: AssistantApi = {
    onDelta(callback) {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    async request(request) {
      if (request.action === "send") {
        const turnId = request.turnId;
        if (!turnId) throw Error("Missing turn ID");
        emit = (text) => listener?.({ turnId, text });
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        session.messages = [
          ...session.messages,
          { role: "user", content: request.text },
          { role: "assistant", content: reply },
        ];
      }
      return {
        ok: true,
        workspace: "a".repeat(64),
        sessions: [session],
        configured: true,
        canConfigure: false,
      };
    },
  };
  const bridge = {
    "workbench.describe": async () => ({
      ok: true,
      result: {
        scope: { owner_id: "bench", project_id: "bench" },
        capabilities: {},
        policy: {},
        providers: [],
      },
    }),
    "tasks.list": async () => ({ ok: true, result: [] }),
  } as unknown as ShellBridge;
  const ui = createDesktopUI({
    document,
    marsAssistant: api,
    marsWorkbench: bridge,
    addEventListener: () => {},
  });
  await ui?.ready;
  find("[data-session-id]").click();
  const consent = find<HTMLInputElement>(".composer-wrap .check-label input");
  consent.checked = true;
  consent.dispatchEvent(new Event("change"));
  const input = find<HTMLTextAreaElement>(".composer-input");
  input.value = "Continue the conversation";
  input.dispatchEvent(new Event("input"));
  const send = find("[data-send]");

  const requestFrame = window.requestAnimationFrame;
  const cancelFrame = window.cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  window.requestAnimationFrame = (fn) => {
    frames.set(++frameId, fn);
    return frameId;
  };
  window.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  try {
    const start = performance.now();
    send.click();
    const sendMs = performance.now() - start;
    if (!emit || !finish) throw Error("Chat did not start");
    const history = find(".messages > article");
    const streamingStart = performance.now();
    for (let i = 0; i < chunks.length; i += 24) {
      for (const chunk of chunks.slice(i, i + 24)) emit(chunk);
      const ready = [...frames.values()];
      frames.clear();
      for (const frame of ready) frame(performance.now());
    }
    const streamingMs = performance.now() - streamingStart;
    if (!find(".messages").textContent?.endsWith("End of reply."))
      throw Error("Dropped streamed text");
    if (history !== find(".messages > article"))
      throw Error("Streaming rebuilt the existing transcript");
    const liveRow = find(".messages > article:last-child");
    finish();
    const finishStart = performance.now();
    for (let i = 0; i < 10 && liveRow.isConnected; i++) await Promise.resolve();
    const finishMs = performance.now() - finishStart;
    if (liveRow.isConnected || find(".messages").children.length !== 98)
      throw Error("Turn did not commit");
    return { sendMs, streamingMs, finishMs };
  } finally {
    window.requestAnimationFrame = requestFrame;
    window.cancelAnimationFrame = cancelFrame;
    ui?.dispose();
  }
}

function find<T extends HTMLElement = HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector);
  if (!element) throw Error(`Missing ${selector}`);
  return element;
}

Object.assign(window, {
  chatBenchmark: (async () => {
    const output = [
      `Chromium synthetic fixture: ${reply.length} chars, ${chunks.length} chunks, 12 cards`,
      median(
        "Parser (whole reply)",
        () => {
          chatParser.parse(reply);
        },
        75,
      ),
      median(
        "Registry (validate 12 tables)",
        () => {
          for (let i = 0; i < 12; i++) {
            if (!validateComponent("InteractiveTable", props))
              throw Error("Invalid fixture");
          }
        },
        100,
      ),
      median(
        "StreamRenderer (every chunk)",
        () => {
          const renderer = new StreamRenderer(doc);
          for (const chunk of chunks) renderer.append(chunk);
          renderer.append("", true);
        },
        1,
      ),
    ];
    await measureDesktop();
    const samples: Awaited<ReturnType<typeof measureDesktop>>[] = [];
    for (let i = 0; i < 5; i++) samples.push(await measureDesktop());
    const report = (key: "sendMs" | "streamingMs" | "finishMs") =>
      samples
        .map((sample) => sample[key])
        .sort((a, b) => a - b)[2]
        ?.toFixed(2);
    output.push(
      `Desktop (96 saved messages; 24 chunks/frame) send: ${report("sendMs")} ms`,
      `Desktop stream: ${report("streamingMs")} ms`,
      `Desktop finish: ${report("finishMs")} ms`,
    );
    return output.join("\n");
  })(),
});
