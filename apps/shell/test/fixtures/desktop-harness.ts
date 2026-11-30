// Renderer-only test doubles. This file is never an application build entry point.
import { createDesktopUI } from "../../src/renderer/desktop-ui";
import type {
  AssistantApi,
  AssistantRequest,
  AssistantSession,
} from "../../src/shared/assistant";
import type { ShellBridge } from "../../src/shared/methods";

const sent: AssistantRequest[] = [];
let project = "first-project";
let changed: (() => void) | undefined;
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
  onWorkbenchChanged(callback) {
    changed = callback;
  },
  async request(request) {
    if (request.action === "send") {
      sent.push(structuredClone(request));
      const chat = chats.find((c) => c.id === request.id);
      if (!chat) return { ok: false, error: "Conversation identity was lost" };
      chat.messages.push(
        { role: "user", content: request.text },
        { role: "assistant", content: "Continued the existing conversation" },
      );
    }
    return result();
  },
};
const bridge = {
  "workbench.describe": async () => ({
    ok: true,
    result: {
      scope: { owner_id: "test", project_id: project },
      workspaceLabel: project,
      capabilities: { execute: false, checkpoint: false },
      policy: { allow_paid: false, allow_screen_capture: false },
      providers: [],
    },
  }),
  "tasks.list": async () => ({ ok: true, result: [] }),
} as unknown as ShellBridge;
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
      changeProject(name: string): void;
    };
  }
}
window.marsUITest = {
  ready: ui?.ready,
  sent,
  changeProject(name) {
    project = name;
    changed?.();
  },
};
