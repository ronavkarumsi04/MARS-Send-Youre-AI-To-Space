import { expect, test } from "bun:test";
import {
  applyChatUiMoldPatch,
  type ChatUiMoldRecord,
  DEFAULT_CHAT_UI_MOLD,
  resetChatUiMold,
  undoChatUiMold,
} from "@mars/contracts";
import { findAll, MiniElement } from "../../test/mini-dom";
import { bridgeFailure, type ShellBridge } from "../shared/methods";
import { createChatUiMoldController } from "./chat-ui-mold";

const now = new Date(0).toISOString();
const session = { scope_kind: "session", scope_id: "same-id" } as const;
const bot = { scope_kind: "bot_chat", scope_id: "same-id" } as const;
const storageKey = "mars.chat-ui-mold.v1";
const seed = (
  address: Pick<ChatUiMoldRecord, "scope_kind" | "scope_id">,
): ChatUiMoldRecord => ({
  ...address,
  current: DEFAULT_CHAT_UI_MOLD,
  history: [],
  revision: 0,
  updated_at: now,
});
const success = (result: ChatUiMoldRecord) => ({ ok: true as const, result });

class Element extends MiniElement {
  parent?: Element;
  properties = new Map<string, string>();
  style = {
    setProperty: (name: string, value: string) =>
      this.properties.set(name, value),
    removeProperty: (name: string) => this.properties.delete(name),
  };

  override append(...nodes: Parameters<MiniElement["append"]>) {
    super.append(...nodes);
    for (const node of nodes) if (node instanceof Element) node.parent = this;
  }

  remove() {
    if (this.parent)
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
    delete this.parent;
  }
}

function harness(
  bridge: Partial<ShellBridge> = {},
  storage = new Map<string, string>(),
) {
  const toolbar = new Element("header");
  const container = new Element("main");
  const prompts: string[] = [];
  const controller = createChatUiMoldController({
    doc: {
      createElement: (tag: string) => new Element(tag),
    } as unknown as Document,
    host: {
      localStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
      },
    },
    bridge: () => bridge as ShellBridge,
    onPrompt: (text) => {
      prompts.push(text);
      return true;
    },
  });
  return {
    toolbar,
    container,
    prompts,
    controller,
    sync: (id?: string, workspace?: string) =>
      controller.sync(
        container as unknown as HTMLElement,
        toolbar as unknown as HTMLElement,
        {
          ...(id ? { session: id } : {}),
          bot: bot.scope_id,
          ...(workspace ? { workspace } : {}),
        },
      ),
    click: (text: string) => {
      const button = findAll(
        toolbar,
        (el) => el.tagName === "BUTTON" && el.textContent === text,
      )[0];
      expect(button).toBeDefined();
      button?.click();
    },
  };
}

test("a default or empty record leaves the original DOM alone", async () => {
  const { container, toolbar, sync } = harness({
    "chatUiMold.get": async (address) => success(seed(address)),
  });
  const existing = new Element("span");
  toolbar.append(existing);
  await sync(session.scope_id);
  expect(container.attributes.size).toBe(0);
  expect(container.properties.size).toBe(0);
  expect(toolbar.children).toEqual([existing]);
});

test("validated mold shows plain-text quick actions and reapplies bridge Undo and Reset", async () => {
  let record = applyChatUiMoldPatch(
    seed(session),
    { preset: "compact" },
    "agent",
    now,
  );
  record = applyChatUiMoldPatch(
    record,
    {
      preset: "research",
      layout: { sidebar: "collapsed" },
      panels: [
        { id: "preview", position: "right", width_px: 360, visible: true },
      ],
      theme: { surface: "mars", accent: "orange", code_font_size: 16 },
      controls: [
        {
          id: "questions",
          label: "Review & ask",
          action: "prompt",
          target: "What are the risks?",
        },
      ],
      reason: "<img src=x onerror=alert(1)>",
    },
    "agent",
    now,
  );
  const calls: string[] = [];
  const { toolbar, container, sync, click, prompts, controller } = harness({
    "chatUiMold.get": async () => success(record),
    "chatUiMold.undo": async (address) => {
      expect(address).toEqual(session);
      calls.push("undo");
      record = undoChatUiMold(record, now);
      return success(record);
    },
    "chatUiMold.reset": async (address) => {
      expect(address).toEqual({ ...session, actor: "user" });
      calls.push("reset");
      record = resetChatUiMold(record, "user", now);
      return success(record);
    },
  });
  await sync(session.scope_id);
  expect(Object.fromEntries(container.attributes)).toMatchObject({
    "data-chat-mold-preset": "research",
    "data-chat-mold-sidebar": "collapsed",
    "data-chat-mold-split-view": "artifacts",
    "data-chat-mold-panel-preview": "right",
    "data-chat-mold-surface": "mars",
    "data-chat-mold-accent": "orange",
  });
  expect(container.properties.get("--chat-mold-code-size")).toBe("16px");
  expect(container.properties.get("--chat-mold-artifact-width")).toBe("360px");
  expect(findAll(toolbar, (el) => el.tagName === "IMG")).toEqual([]);
  expect(toolbar.textContent).toContain("<img src=x onerror=alert(1)>");
  click("Review & ask");
  expect(prompts).toEqual(["What are the risks?"]);
  click("Undo");
  await Promise.resolve();
  expect(calls).toEqual(["undo"]);
  expect(container.getAttribute("data-chat-mold-preset")).toBe("compact");
  click("Reset to Default");
  await Promise.resolve();
  expect(calls).toEqual(["undo", "reset"]);
  expect(container.attributes.size).toBe(0);
  expect(container.properties.size).toBe(0);
  expect(toolbar.children).toEqual([]);
  controller.dispose();
});

test("local fallback isolates session, bot chat, and workspace and persists mutations", async () => {
  const saved = JSON.stringify({
    '[null,"session","same-id"]': applyChatUiMoldPatch(
      seed(session),
      { preset: "focus" },
      "agent",
      now,
    ),
    '[null,"bot_chat","same-id"]': applyChatUiMoldPatch(
      seed(bot),
      { preset: "compact" },
      "agent",
      now,
    ),
    '["other","bot_chat","same-id"]': { ...seed(bot), extra: true },
  });
  const storage = new Map([[storageKey, saved]]);
  const { sync, container, click } = harness(
    { "chatUiMold.get": async () => bridgeFailure("unavailable") },
    storage,
  );
  await sync(session.scope_id);
  expect(container.getAttribute("data-chat-mold-preset")).toBe("focus");
  click("Reset to Default");
  expect(container.attributes.size).toBe(0);
  const reopened = harness({}, storage);
  await reopened.sync(session.scope_id);
  expect(reopened.container.attributes.size).toBe(0);
  await reopened.sync("new-session");
  expect(reopened.container.getAttribute("data-chat-mold-preset")).toBe(
    "compact",
  );
  await reopened.sync();
  expect(reopened.container.getAttribute("data-chat-mold-preset")).toBe(
    "compact",
  );
  await reopened.sync(undefined, "other");
  expect(reopened.container.attributes.size).toBe(0);
});

test("failed mutation leaves the active record and reports an error", async () => {
  const record = applyChatUiMoldPatch(
    seed(bot),
    { preset: "focus" },
    "agent",
    now,
  );
  const { sync, toolbar, container, click } = harness({
    "chatUiMold.get": async () => success(record),
    "chatUiMold.reset": async () => bridgeFailure("unavailable"),
  });
  await sync();
  click("Reset to Default");
  await Promise.resolve();
  expect(toolbar.textContent).toContain("Couldn’t change this layout.");
  expect(container.getAttribute("data-chat-mold-preset")).toBe("focus");
});

test("protected surfaces and wrappers are left in place and not mutated", async () => {
  const record = applyChatUiMoldPatch(
    seed(bot),
    {
      preset: "wide_canvas",
      layout: { density: "compact" },
      theme: { surface: "dark", bubble_style: "minimal" },
    },
    "agent",
    now,
  );
  const { sync, container, controller } = harness({
    "chatUiMold.get": async () => success(record),
  });
  const message = new Element("article");
  const approval = new Element("section");
  approval.setAttribute("data-protected-surface", "approvals");
  const permissions = new Element("fieldset");
  permissions.setAttribute("class", "permissions");
  const checks = new Element("div");
  checks.setAttribute("class", "verification-state");
  message.append(approval, permissions, checks);
  container.append(message);
  const before = [message, approval, permissions, checks].map((node) => [
    ...node.attributes,
  ]);
  await sync();
  expect(container.getAttribute("data-chat-mold-density")).toBe("compact");
  expect(container.children).toEqual([message]);
  expect(message.children).toEqual([approval, permissions, checks]);
  for (const [index, node] of [
    message,
    approval,
    permissions,
    checks,
  ].entries()) {
    expect([...node.attributes]).toEqual(before[index] ?? []);
    expect(node.properties.size).toBe(0);
  }
  controller.dispose();
  expect(container.attributes.size).toBe(0);
  const css = await Bun.file(
    new URL("./chat-ui-mold.css", import.meta.url),
  ).text();
  expect(css).toContain(":not(");
  for (const selector of [
    "[data-protected-surface]",
    ".permissions",
    ".verification-state",
    '[data-card="approval-card"]',
  ])
    expect(css).toContain(selector);
});
