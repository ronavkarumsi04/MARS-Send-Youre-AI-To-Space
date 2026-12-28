import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CHAT_UI_MOLD,
  PROTECTED_CHAT_UI_SURFACES,
  type Scope,
  type Task,
} from "@mars/contracts";
import { loadModelRegistry } from "@mars/providers";
import { createTaskStore } from "@mars/tasks";
import { chatUiMoldTools } from "./chat-ui-mold";
import { internalContext } from "./host-shared";
import { createWorkbenchService } from "./service";

const scope: Scope = { owner_id: "owner", project_id: "project" };

test("workbench RPC gets, updates, resets, and undoes only within the authenticated scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-chat-ui-rpc-"));
  let close: (() => Promise<void>) | undefined;
  try {
    const sourceRoot = join(root, "source");
    const home = join(root, "home");
    await Promise.all([mkdir(sourceRoot), mkdir(home)]);
    const service = await createWorkbenchService({
      sourceRoot,
      stateRoot: join(root, "state"),
      scope,
      port: 0,
      registry: await loadModelRegistry({ cwd: sourceRoot, home, env: {} }),
    });
    close = () => service.close();
    const { token } = JSON.parse(
      await readFile(service.connectionFile, "utf8"),
    ) as { token: string };
    const rpc = async (
      method: string,
      params: unknown,
      requestScope = scope,
    ) => {
      const response = await fetch(`${service.url}/v1/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          method,
          params,
          context: internalContext(requestScope),
        }),
      });
      return { status: response.status, body: await response.json() };
    };
    const session = { scope_kind: "session", scope_id: "same-id" };
    const botChat = { ...session, scope_kind: "bot_chat" };
    const defaults = {
      current: DEFAULT_CHAT_UI_MOLD,
      history: [],
      revision: 0,
    };
    expect(await rpc("chatUiMold.get", session)).toMatchObject({
      status: 200,
      body: { result: { ...session, ...defaults } },
    });
    expect(
      await rpc("chatUiMold.update", {
        ...session,
        patch: { preset: "compact" },
      }),
    ).toMatchObject({
      status: 200,
      body: {
        result: {
          ...session,
          revision: 1,
          current: { preset: "compact" },
          history: [{ actor: "user" }],
        },
      },
    });
    expect(await rpc("chatUiMold.get", botChat)).toMatchObject({
      status: 200,
      body: { result: { ...botChat, ...defaults } },
    });
    expect(
      await rpc("chatUiMold.update", {
        ...botChat,
        patch: { theme: { surface: "mars" } },
        actor: "agent",
      }),
    ).toMatchObject({
      status: 200,
      body: {
        result: {
          ...botChat,
          current: { theme: { surface: "mars" } },
          history: [{ actor: "agent" }],
          revision: 1,
        },
      },
    });
    for (const patch of [
      { panels: [{ id: "approvals", visible: false, position: "right" }] },
      { layout: { css: "display: none" } },
    ]) {
      expect(
        await rpc("chatUiMold.update", { ...session, patch }),
      ).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request" } },
      });
    }
    expect(
      await rpc("chatUiMold.reset", session, { ...scope, owner_id: "other" }),
    ).toMatchObject({
      status: 403,
      body: { error: { code: "forbidden" } },
    });
    expect(await rpc("chatUiMold.get", session)).toMatchObject({
      status: 200,
      body: { result: { current: { preset: "compact" }, revision: 1 } },
    });
    expect(
      await rpc("chatUiMold.reset", { ...session, actor: "agent" }),
    ).toMatchObject({
      status: 200,
      body: {
        result: {
          current: DEFAULT_CHAT_UI_MOLD,
          revision: 2,
          history: [{ actor: "user" }, { actor: "agent" }],
        },
      },
    });
    expect(await rpc("chatUiMold.undo", session)).toMatchObject({
      status: 200,
      body: { result: { current: { preset: "compact" }, revision: 3 } },
    });
    expect(await rpc("chatUiMold.get", botChat)).toMatchObject({
      status: 200,
      body: {
        result: { current: { theme: { surface: "mars" } }, revision: 1 },
      },
    });
  } finally {
    await close?.();
    await rm(root, { recursive: true, force: true });
  }
});

function parent(overrides: Partial<Task> = {}): Task {
  return {
    schema_version: 1,
    task_id: "task-1",
    session_id: "session-1",
    scope,
    request: "Adapt the chat.",
    acceptance_criteria: ["Chat adapted"],
    revision: 1,
    status: "running",
    budget: {
      max_tokens: 24000,
      max_usd: 0,
      max_duration_ms: 60000,
      max_depth: 0,
      max_concurrency: 1,
    },
    specialist_revision: null,
    artifacts: [],
    ...overrides,
  };
}

test("agent tools default to their session and can only address their own bot chat", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "mars-chat-ui-binding-"));
  const store = await createTaskStore({ rootDir });
  try {
    const personal = chatUiMoldTools({ parent: parent(), store });
    expect(await personal.get()).toEqual({
      scope_kind: "session",
      scope_id: "session-1",
      state: DEFAULT_CHAT_UI_MOLD,
      preset: "default",
      revision: 0,
      is_default: true,
      can_undo: false,
      protected_surfaces: PROTECTED_CHAT_UI_SURFACES,
    });
    for (const task of [
      parent(),
      parent({ created_by_kind: "user", created_by_bot_id: "bot" }),
      parent({ created_by_kind: "bot" }),
    ]) {
      const tools = chatUiMoldTools({ parent: task, store });
      for (const action of [
        tools.get("bot_chat"),
        tools.apply({ scope: "bot_chat", preset: "wide_canvas" }),
        tools.reset("bot_chat"),
        tools.undo("bot_chat"),
      ]) {
        await expect(action).rejects.toMatchObject({ code: "forbidden" });
      }
    }
    expect(await personal.apply({ preset: "focus" })).toMatchObject({
      scope_id: "session-1",
      preset: "focus",
      can_undo: true,
      is_default: false,
    });
    await expect(
      personal.apply({
        controls: [
          {
            id: "hide",
            label: "Hide",
            action: "toggle_panel",
            target: "check_results",
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(await personal.reset()).toMatchObject({
      is_default: true,
      can_undo: true,
      revision: 2,
    });
    expect(await personal.undo()).toMatchObject({
      preset: "focus",
      revision: 3,
    });
    const bot = chatUiMoldTools({
      parent: parent({ created_by_kind: "bot", created_by_bot_id: "bot" }),
      store,
    });
    const other = chatUiMoldTools({
      parent: parent({ created_by_kind: "bot", created_by_bot_id: "other" }),
      store,
    });
    expect(
      await bot.apply({ scope: "bot_chat", preset: "research" }),
    ).toMatchObject({
      scope_kind: "bot_chat",
      scope_id: "bot",
      preset: "research",
      revision: 1,
    });
    expect(await bot.get()).toMatchObject({
      preset: "focus",
      scope_id: "session-1",
    });
    expect(await other.get("bot_chat")).toMatchObject({
      is_default: true,
      scope_id: "other",
    });
    expect(await bot.reset("bot_chat")).toMatchObject({
      is_default: true,
      can_undo: true,
      revision: 2,
    });
    const { history } = await store.getChatUiMold(
      internalContext(scope),
      "bot_chat",
      "bot",
    );
    expect(history.map(({ actor }) => actor)).toEqual(["agent", "agent"]);
    expect(await bot.undo("bot_chat")).toMatchObject({
      preset: "research",
      revision: 3,
    });
  } finally {
    await store.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});
