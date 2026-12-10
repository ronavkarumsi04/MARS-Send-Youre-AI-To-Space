// Renderer-only test doubles. This file is never an application build entry point.

import rawFixture from "../../fixtures/workbench.json";
import { fixtureBots, seedBotFixture } from "../../scripts/bot-fixture";
import type { FixtureData } from "../../scripts/fixture-workbench";
import { defaultDesktopData } from "../../src/renderer/desktop-store";
import { createDesktopUI } from "../../src/renderer/desktop-ui";
import type {
  AssistantApi,
  AssistantDelta,
  AssistantRequest,
  AssistantSession,
} from "../../src/shared/assistant";
import type { ParamsFor, ShellBridge } from "../../src/shared/methods";
import { bridgeFailure } from "../../src/shared/methods";

const fixture = structuredClone(rawFixture) as unknown as FixtureData;
const demo = seedBotFixture(fixture);
const pending = fixture.tasks.find(
  (task) => task.task_id === "fixture-pending",
);
if (pending) pending.budget.max_usd = 5;
const completed = fixture.details["fixture-completed-verified"];
const eventTemplate = completed?.events[0];
if (!completed || !eventTemplate) throw new Error("Missing completed fixture");
completed.events = [];
for (let i = 0; i < 3; i++) {
  const text = JSON.stringify({ instruction: `Paged activity ${i}` });
  const bytes = new TextEncoder().encode(text);
  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const artifact_id = `paged-payload-${i}`;
  completed.events.push({
    ...eventTemplate,
    event_id: `paged-event-${i}`,
    payload: {
      artifact_id,
      sha256,
      byte_length: bytes.length,
      media_type: "application/json",
    },
  });
  fixture.artifact_data[artifact_id] = {
    media_type: "application/json",
    data_base64: btoa(text),
  };
}
const artifactCalls: Record<string, number> = {};
const eventCursors: (string | undefined)[] = [];
const starts: ParamsFor<"tasks.start">[] = [];
const handoffs: ParamsFor<"tasks.gitHandoff">[] = [];

const sent: AssistantRequest[] = [];
let delta: ((value: AssistantDelta) => void) | undefined;
let finishTurn: (() => void) | undefined;
const streamedCard =
  '<gen-ui name="DiffViewer" id="diff">\n{"file":"preview.ts","diff":"-before\\n+after"}\n</gen-ui>';
let project = "first-project";
let changed: (() => void) | undefined;
let paidOutputRate = 15;
let legacyPricing = false;
let legacyFallbacks = 0;
let legacyListFallbacks = 0;
const chats: AssistantSession[] = [
  {
    id: "01234567-89ab-4cde-8fab-0123456789ab",
    title: "Existing chat",
    messages: [
      { role: "user", content: "Previous user request" },
      { role: "assistant", content: "Previous assistant reply" },
    ],
  },
];
const result = () => ({
  ok: true as const,
  workspace: "a".repeat(64),
  sessions: chats,
  configured: true,
  canConfigure: true,
});
const assistant: AssistantApi = {
  onDelta(listener) {
    delta = listener;
    return () => {
      delta = undefined;
    };
  },
  onWorkbenchChanged(callback) {
    changed = callback;
  },
  async request(request) {
    if (request.action === "send") {
      sent.push(structuredClone(request));
      const chat = chats.find((c) => c.id === request.id);
      if (!chat) return { ok: false, error: "Conversation identity was lost" };
      if (request.turnId) {
        const turnId = request.turnId;
        delta?.({ turnId: crypto.randomUUID(), text: "Wrong turn" });
        delta?.({
          turnId,
          text: `Continued the existing conversation\n\n${streamedCard.split("\n")[0]}\n`,
        });
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
        });
      }
      chat.messages.push(
        { role: "user", content: request.text },
        {
          role: "assistant",
          content: `Continued the existing conversation\n\n${streamedCard}`,
        },
      );
    } else if (request.action === "interact") {
      sent.push(structuredClone(request));
      const chat = chats.find((c) => c.id === request.id);
      if (!chat) return { ok: false, error: "Conversation identity was lost" };
      chat.messages.push(
        {
          role: "user",
          content: "Accepted the preview",
          interaction: request.interaction,
        },
        { role: "assistant", content: "Preview approval received" },
      );
    }
    return result();
  },
};
const bridge = {
  "models.list": async () => ({ ok: true, result: demo.models }),
  "skills.list": async () => ({ ok: true, result: demo.skills }),
  "folders.list": async ({ bot_id }: ParamsFor<"folders.list">) => ({
    ok: true,
    result: demo.list(bot_id),
  }),
  "folders.create": async (input: ParamsFor<"folders.create">) => ({
    ok: true,
    result: demo.create(input),
  }),
  "folders.update": async ({
    folder_id,
    ...patch
  }: ParamsFor<"folders.update">) => ({
    ok: true,
    result: demo.update(folder_id, patch),
  }),
  "folders.reorder": async ({
    bot_id,
    folder_ids,
  }: ParamsFor<"folders.reorder">) => ({
    ok: true,
    result: demo.reorder(bot_id, folder_ids),
  }),
  "folders.delete": async ({ folder_id }: ParamsFor<"folders.delete">) => {
    demo.remove(folder_id);
    return { ok: true, result: { deleted: true } };
  },
  "folders.assign_session": async ({
    task_id,
    folder_id,
  }: ParamsFor<"folders.assign_session">) => ({
    ok: true,
    result: demo.assign(task_id, folder_id),
  }),
  "workbench.describe": async (params: ParamsFor<"workbench.describe">) => {
    if (legacyPricing && params.include_paid_models)
      return bridgeFailure("protocol");
    if (legacyPricing) legacyFallbacks++;
    return {
      ok: true,
      result: {
        scope: { owner_id: "test", project_id: project },
        workspaceLabel: project,
        capabilities: { execute: false, checkpoint: false, git_handoff: true },
        policy: { allow_paid: true, allow_screen_capture: false },
        ...(!legacyPricing
          ? {
              paid_models: [
                {
                  model_id: "host-paid-model",
                  provider_id: "fixture",
                  input_per_million_usd: 3,
                  output_per_million_usd: paidOutputRate,
                },
              ],
            }
          : {}),
        providers: [],
      },
    };
  },
  "tasks.list": async (params: ParamsFor<"tasks.list">) => {
    if (legacyPricing && params.include_session_metadata)
      return bridgeFailure("unavailable");
    if (legacyPricing) legacyListFallbacks++;
    return { ok: true, result: structuredClone(fixture.tasks) };
  },
  "tasks.verification": async ({
    task_id,
  }: ParamsFor<"tasks.verification">) => ({
    ok: true,
    result: fixture.details[task_id]?.verification,
  }),
  "tasks.diff": async ({ task_id }: ParamsFor<"tasks.diff">) => ({
    ok: true,
    result: fixture.details[task_id]?.diff,
  }),
  "tasks.events": async ({
    task_id,
    after_event_id,
  }: ParamsFor<"tasks.events">) => {
    eventCursors.push(after_event_id);
    const events = fixture.details[task_id]?.events ?? [];
    const index = after_event_id
      ? events.findIndex((e) => e.event_id === after_event_id) + 1
      : 0;
    // A byte-limited host may return fewer than 100 rows without reaching the end.
    return { ok: true, result: events.slice(index, index + 1) };
  },
  "tasks.artifact": async ({ artifact }: ParamsFor<"tasks.artifact">) => {
    artifactCalls[artifact.artifact_id] =
      (artifactCalls[artifact.artifact_id] ?? 0) + 1;
    return { ok: true, result: fixture.artifact_data[artifact.artifact_id] };
  },
  "tasks.create": async ({
    task,
    created_by_kind,
    created_by_bot_id,
    folder_id,
    model_id,
    skill_ids,
  }: ParamsFor<"tasks.create">) => {
    const created =
      created_by_kind === "bot"
        ? {
            ...task,
            created_by_kind,
            created_by_bot_id,
            folder_id,
            requested_model_id: model_id,
            requested_skill_ids: skill_ids,
            updated_at: new Date().toISOString(),
          }
        : task;
    fixture.tasks.push(structuredClone(created));
    return { ok: true, result: created };
  },
  "tasks.start": async (params: ParamsFor<"tasks.start">) => {
    starts.push(structuredClone(params));
    const task = fixture.tasks.find((t) => t.task_id === params.task_id);
    if (!task) throw new Error("Missing start task");
    task.status = "running";
    return { ok: true, result: structuredClone(task) };
  },
  "tasks.gitHandoff": async (params: ParamsFor<"tasks.gitHandoff">) => {
    handoffs.push(structuredClone(params));
    return {
      ok: true,
      result: {
        status: "committed",
        branch: "mars/verified-1",
        commit: "a".repeat(40),
        publication:
          params.action === "branch"
            ? { status: "local" }
            : {
                status: "manual",
                instructions:
                  "Branch pushed. Open a pull request at https://github.com/fixture/repo/compare/main...mars%2Fverified-1?expand=1",
              },
      },
    };
  },
} as unknown as ShellBridge;
if (!localStorage.getItem("mars.desktop.v1")) {
  localStorage.setItem(
    "mars.desktop.v1",
    JSON.stringify({ ...defaultDesktopData(), bots: fixtureBots }),
  );
}
const ui = createDesktopUI({
  document,
  localStorage,
  marsWorkbench: bridge,
  marsAssistant: assistant,
  addEventListener: (name, callback, options) =>
    window.addEventListener(name, callback, options),
});
declare global {
  interface Window {
    marsUITest: {
      ready: Promise<void> | undefined;
      sent: AssistantRequest[];
      finishTurn(): void;
      artifactCalls: typeof artifactCalls;
      eventCursors: typeof eventCursors;
      starts: typeof starts;
      handoffs: typeof handoffs;
      setPaidOutputRate(value: number): void;
      useLegacyHost(): void;
      legacyFallbacks: number;
      legacyListFallbacks: number;
      changeProject(name: string): void;
    };
  }
}
window.marsUITest = {
  ready: ui?.ready,
  sent,
  finishTurn() {
    finishTurn?.();
    finishTurn = undefined;
  },
  artifactCalls,
  eventCursors,
  starts,
  handoffs,
  get legacyFallbacks() {
    return legacyFallbacks;
  },
  get legacyListFallbacks() {
    return legacyListFallbacks;
  },
  useLegacyHost() {
    legacyPricing = true;
    changed?.();
  },
  setPaidOutputRate(value: number) {
    paidOutputRate = value;
  },
  changeProject(name) {
    project = name;
    changed?.();
  },
};
