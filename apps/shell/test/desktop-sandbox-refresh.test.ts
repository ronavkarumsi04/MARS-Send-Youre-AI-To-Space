import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { createAssistant } from "../src/main/assistant";
import { createDesktop } from "../src/main/desktop";
import { resolveDockerHost } from "../src/main/docker-host";
import { resolveDockerPath } from "../src/main/docker-path";
import {
  createManagedWorkbenchBridge,
  createReconnectingBridge,
} from "../src/main/session";
import {
  createLoopbackTransport,
  type RpcTransport,
} from "../src/main/transport";
import {
  seedVerificationExample,
  VERIFICATION_IMAGE,
} from "../src/main/verification-example";
import { createAssistantPreloadApi } from "../src/preload/assistant";
import { startShell } from "../src/renderer/workbench-test-adapter";
import { CHAT_MODEL_ID } from "../src/shared/chat-model";
import { DESKTOP_MODEL_CHANNEL } from "../src/shared/desktop-model";
import type { MenuAction } from "../src/shared/menu";
import { MENU_CHANNEL } from "../src/shared/menu";
import {
  BRIDGE_METHODS,
  type ResultFor,
  type ShellBridge,
} from "../src/shared/methods";
import { findAll, MiniDocument } from "./mini-dom";

const originalHost = "unix:///tmp/mars-original.sock";
const newHost = "unix:///tmp/mars-new.sock";

async function withDesktop(
  run: (fixture: Awaited<ReturnType<typeof desktopFixture>>) => Promise<void>,
  wrapTransport?: (transport: RpcTransport) => RpcTransport,
) {
  const directory = await mkdtemp(
    join(await realpath(tmpdir()), "mars-desktop-"),
  );
  try {
    const fixture = await desktopFixture(directory, wrapTransport);
    try {
      await run(fixture);
    } finally {
      await fixture.desktop.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function desktopFixture(
  directory: string,
  wrapTransport = (transport: RpcTransport) => transport,
) {
  const root = join(directory, "local-workbench");
  const { source } = await seedVerificationExample(root);
  await writeFile(join(root, "project.txt"), source);

  const resources = join(directory, "resources");
  await mkdir(resources);
  await symlink(process.execPath, join(resources, "bun"));
  await symlink(join(import.meta.dir, "../.."), join(resources, "apps"));

  const contextFile = join(directory, "context");
  const probeLog = join(directory, "verification-probes");
  await writeFile(contextFile, originalHost);
  await writeFile(
    join(directory, "docker"),
    `#!/bin/sh
set -eu
case "$1" in
  context) cat "${contextFile}";;
  --version|version|ps) exit 0;;
  image)
    case "$DOCKER_HOST" in
      ${originalHost}|${newHost}) ;;
      *) exit 1;;
    esac
    if [ "$3" = "--format" ]; then
      printf '%s\\n' "$DOCKER_HOST" >> "${probeLog}"
      printf '["%s"]\\n' "${VERIFICATION_IMAGE}"
    fi;;
  *) exit 1;;
esac
`,
    { mode: 0o700 },
  );

  const contents = {
    mainFrame: { url: "mars-shell://app/index.html" },
    send() {},
  };
  const window = {
    isDestroyed: () => false,
    close() {},
    webContents: contents,
  } as unknown as BrowserWindow;
  const ipcHandlers = new Map<
    string,
    (event: unknown, payload: unknown) => unknown
  >();
  let notice = Promise.withResolvers<string>();
  let settingsSender: { url: string } | undefined;
  const electron = {
    app: { getPath: () => directory, getAppPath: () => directory },
    BrowserWindow: class {
      webContents = {};
      isDestroyed = () => false;
      focus() {}
      async loadURL(url: string) {
        settingsSender = Object.assign(this.webContents, { url });
      }
    },
    dialog: {
      async showMessageBox(_window: unknown, box: { detail?: string }) {
        notice.resolve(box.detail ?? "");
        return { response: 0 };
      },
      showErrorBox(title: string, detail: string) {
        notice.reject(new Error(`${title}: ${detail}`));
      },
    },
    ipcMain: {
      handle(
        channel: string,
        listener: (event: unknown, payload: unknown) => unknown,
      ) {
        ipcHandlers.set(channel, listener);
      },
    },
    Menu: {
      buildFromTemplate: (items: MenuItemConstructorOptions[]) => items,
      setApplicationMenu: (_items: MenuItemConstructorOptions[]) => {},
    },
    safeStorage: { isEncryptionAvailable: () => false },
  } as unknown as Parameters<typeof createDesktop>[3]["electron"];

  let desktop: Awaited<ReturnType<typeof createDesktop>>;
  let windowReloads = 0;
  const ipc = new EventEmitter();
  const bridge = createManagedWorkbenchBridge({
    connect: () =>
      createReconnectingBridge({
        resolve: () => desktop.resolve(),
        makeTransport: (connection) =>
          wrapTransport(createLoopbackTransport(connection)),
      }),
    isChanging: () => desktop.isChanging(),
    webContents: {
      reload() {
        windowReloads++;
      },
      send(channel) {
        ipc.emit(channel);
      },
    },
  });
  desktop = await createDesktop(
    window,
    bridge.reconnect,
    bridge.hasPendingLaunch,
    {
      electron,
      resources,
      async locateDocker() {
        const path = resolveDockerPath({ path: directory });
        return { path, host: await resolveDockerHost(path, { env: {} }) };
      },
    },
  );

  const menuHandler = ipcHandlers.get(MENU_CHANNEL);
  const menuAction = (action: MenuAction) => {
    if (!menuHandler) throw new Error("Menu handler not registered");
    menuHandler({ sender: contents, senderFrame: contents.mainFrame }, action);
  };
  const projectItems: Record<string, MenuAction> = {
    "Open Project Folder…": "open-project",
    "Open Demo Project": "open-demo",
    "Open Verification Example": "open-verification-example",
  };
  return {
    bridge,
    desktop,
    directory,
    async setKey(key: string | null) {
      menuAction("model-settings");
      const handler = ipcHandlers.get(DESKTOP_MODEL_CHANNEL);
      if (!handler || !settingsSender)
        throw new Error("Model settings IPC is unavailable");
      return handler(
        { sender: settingsSender, senderFrame: settingsSender },
        key,
      );
    },
    async openProject(label: string) {
      const action = projectItems[label];
      if (!action) throw new Error(`Project menu item not found: ${label}`);
      menuAction(action);
      while (desktop.isChanging()) await Bun.sleep(1);
    },
    switchContext: () => writeFile(contextFile, newHost),
    verifiedHosts: async () =>
      (await readFile(probeLog, "utf8")).trim().split("\n"),
    async checkSandbox() {
      notice = Promise.withResolvers<string>();
      menuAction("setup-verification");
      return notice.promise;
    },
    assistant: createAssistantPreloadApi({
      on: (channel, listener) => ipc.on(channel, listener),
      removeListener: (channel, listener) => ipc.off(channel, listener),
      invoke: async () => ({
        ok: true,
        workspace: desktop.chatContext().workspace,
        configured: true,
        canConfigure: true,
        sessions: [],
      }),
    }),
    windowReloads: () => windowReloads,
  };
}

const liveKey = process.env.OPENROUTER_API_KEY?.trim();
const liveEnabled = process.env.MARS_LIVE_PAID_CHAT === "1";

test.skipIf(!liveEnabled || process.platform === "win32")(
  "live paid Chat, OpenRouter key reconnect, and paused task resume",
  async () => {
    if (!liveKey) throw new Error("OPENROUTER_API_KEY is required");
    await withDesktop(
      async ({ bridge, desktop, directory, openProject, setKey }) => {
        await openProject("Open Demo Project");
        const source = await realpath(
          join(directory, "local-workbench", "demo-project"),
        );
        const projectId = createHash("sha256")
          .update(source)
          .digest("hex")
          .slice(0, 24);
        const modelsHome = join(
          directory,
          "local-workbench",
          "projects",
          `desktop-${projectId}`,
          "desktop-models",
        );
        await mkdir(modelsHome, { recursive: true, mode: 0o700 });
        await writeFile(
          join(modelsHome, "models.json"),
          JSON.stringify({
            version: 1,
            providers: [],
            models: [
              {
                id: CHAT_MODEL_ID,
                providerId: "openrouter",
                model: CHAT_MODEL_ID,
                capabilities: {
                  tools: false,
                  vision: false,
                  contextWindow: 1_047_576,
                },
                pricing: {
                  free: false,
                  inputPerMTokUsd: 0.4,
                  outputPerMTokUsd: 1.6,
                },
                maxOutputTokens: 256,
              },
            ],
            policy: { allowPaid: true },
          }),
          { mode: 0o600 },
        );

        expect(await setKey(liveKey)).toBe("session");
        const assistant = createAssistant({
          directory: join(directory, "assistant"),
          context: desktop.chatContext,
        });
        const loaded = await assistant.call({ action: "load" });
        if (!loaded.ok || !loaded.configured)
          throw new Error("Chat did not connect");
        const chatId = randomUUID();
        const message = (seenMessages: number) => ({
          action: "send",
          workspace: loaded.workspace,
          id: chatId,
          text: "Reply with the short phrase MARS LIVE OK.",
          consent: true,
          seenMessages,
        });
        const first = await assistant.call(message(0));
        if (!first.ok) throw new Error(first.error);
        expect(first.sessions[0]?.messages[1]?.content.trim()).toBeTruthy();

        const call = async <M extends keyof ShellBridge>(
          method: M,
          params: Parameters<ShellBridge[M]>[0],
        ): Promise<ResultFor<M>> => {
          const result = await bridge.call(method, params);
          if (!result.ok) throw new Error(`${method}: ${result.error.kind}`);
          return result.result as ResultFor<M>;
        };
        const { scope } = await call("workbench.describe", {});
        const taskId = randomUUID();
        const created = await call("tasks.create", {
          task: {
            schema_version: 1,
            task_id: taskId,
            session_id: randomUUID(),
            scope,
            request:
              "Write a 300-line numbered fictional story. Give each line a full sentence and do not summarize.",
            acceptance_criteria: [
              "Write 300 complete lines without using tools.",
            ],
            budget: {
              max_tokens: 32_000,
              max_usd: 0.1,
              max_duration_ms: 180_000,
              max_depth: 0,
              max_concurrency: 1,
            },
            status: "pending",
            revision: 0,
            specialist_revision: null,
            artifacts: [],
          },
        });
        const waitFor = async (status: "paused" | "completed") => {
          const until = Date.now() + 45_000;
          while (Date.now() < until) {
            const task = await call("tasks.inspect", { task_id: taskId });
            if (task.status === status) return task;
            if (task.status !== "running")
              throw new Error(`Expected ${status}; task was ${task.status}`);
            await Bun.sleep(200);
          }
          throw new Error(`Task did not reach ${status}`);
        };
        await call("tasks.start", {
          task_id: taskId,
          expected_revision: created.revision,
          approvals: { read: false, write: false, execute: false },
          model_id: CHAT_MODEL_ID,
          approved_model_pricing: {
            model_id: CHAT_MODEL_ID,
            provider_id: "openrouter",
            input_per_million_usd: 0.4,
            output_per_million_usd: 1.6,
          },
        });
        const paused = await waitFor("paused");

        expect(await setKey(null)).toBe("cleared");
        expect(await assistant.call(message(2))).toMatchObject({
          ok: false,
          error: "Connect your OpenRouter API key to start chatting.",
        });
        expect(
          await bridge.call("tasks.resume", {
            task_id: taskId,
            expected_revision: paused.revision,
          }),
        ).toMatchObject({ ok: false, error: { kind: "model_unavailable" } });
        expect(
          (await call("tasks.inspect", { task_id: taskId })).revision,
        ).toBe(paused.revision);

        expect(await setKey(liveKey)).toBe("session");
        const reconnected = await assistant.call(message(2));
        if (!reconnected.ok) throw new Error(reconnected.error);
        expect(
          reconnected.sessions[0]?.messages[3]?.content.trim(),
        ).toBeTruthy();
        await call("tasks.steer", {
          task_id: taskId,
          instruction:
            "The previous story request is superseded. Reply only with: MARS RESUMED OK.",
        });
        const steered = await call("tasks.inspect", { task_id: taskId });
        await call("tasks.resume", {
          task_id: taskId,
          expected_revision: steered.revision,
        });
        const completed = await waitFor("completed");
        if (!completed.usage_totals || !paused.usage_totals)
          throw new Error("Task usage is unavailable");
        expect(completed.usage_totals.output_tokens).toBeGreaterThan(
          paused.usage_totals.output_tokens,
        );
      },
    );
  },
  180_000,
);

test.skipIf(process.platform === "win32")(
  "reopening the current built-in project keeps the renderer and conversation alive",
  async () => {
    await withDesktop(async (fixture) => {
      const verificationChat = fixture.desktop.chatContext();
      await fixture.openProject("Open Verification Example");
      expect(fixture.windowReloads()).toBe(0);
      expect(fixture.desktop.chatContext().signal).toBe(
        verificationChat.signal,
      );
      expect(verificationChat.signal.aborted).toBe(false);

      await fixture.openProject("Open Demo Project");
      expect(fixture.windowReloads()).toBe(1);
      expect(verificationChat.signal.aborted).toBe(true);
      const demoChat = fixture.desktop.chatContext();
      await fixture.openProject("Open Demo Project");
      expect(fixture.windowReloads()).toBe(1);
      expect(fixture.desktop.chatContext().signal).toBe(demoChat.signal);
      expect(demoChat.signal.aborted).toBe(false);
    });
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "switching Docker contexts replaces a ready desktop workbench and refreshes the composer without discarding drafts",
  async () => {
    await withDesktop(async (fixture) => {
      const doc = new MiniDocument();
      const shell = Object.fromEntries(
        BRIDGE_METHODS.map((method) => [
          method,
          (params: unknown) => fixture.bridge.call(method, params),
        ]),
      ) as ShellBridge;
      const app = startShell({
        document: doc,
        marsWorkbench: shell,
        marsAssistant: fixture.assistant,
        addEventListener() {},
      });
      if (!app) throw new Error("Renderer did not start");
      const node = (attr: string, value: string) => {
        const element = findAll(
          doc.root,
          (el) => el.getAttribute(attr) === value,
        )[0];
        if (!element) throw new Error(`Missing ${attr}=${value}`);
        return element;
      };
      try {
        await app.settled();
        const initial = await fixture.desktop.resolve();
        expect(initial.ok).toBe(true);
        expect(await fixture.verifiedHosts()).toEqual([originalHost]);
        const chat = node("data-focus-key", "assistant-input");
        chat.value = "Unsent chat";
        chat.dispatch("input");
        node("data-page", "tasks").click();
        const task = node("data-control", "composer-request");
        task.value = "Unsent task";
        task.dispatch("input");
        const start = node("data-control", "composer-start-now");
        start.checked = true;
        start.dispatch("change");
        const execute = node("data-control", "composer-execute");
        expect(execute.getAttribute("disabled")).toBeNull();

        await fixture.switchContext();
        expect(await fixture.checkSandbox()).toContain("Approve Execute");
        await app.settled();

        const next = await fixture.desktop.resolve();
        expect(next.ok).toBe(true);
        expect(next).not.toEqual(initial);
        expect(await fixture.verifiedHosts()).toEqual([originalHost, newHost]);
        expect(fixture.windowReloads()).toBe(0);
        const refreshed = node("data-control", "composer-execute");
        expect(refreshed).not.toBe(execute);
        expect(refreshed.getAttribute("disabled")).toBeNull();
        expect(node("data-control", "composer-request").value).toBe(
          "Unsent task",
        );
        node("data-page", "chat").click();
        expect(node("data-focus-key", "assistant-input").value).toBe(
          "Unsent chat",
        );
      } finally {
        app.dispose();
      }
    });
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "sandbox refresh waits for a pending tasks.start RPC even when no task is marked running",
  async () => {
    const requestEntered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await withDesktop(
      async (fixture) => {
        const initial = await fixture.desktop.resolve();
        expect(initial.ok).toBe(true);
        const launch = fixture.bridge.call("tasks.start", {
          task_id: "pending-start",
          expected_revision: 0,
          approvals: { read: true, write: false, execute: false },
        });
        try {
          await Promise.race([
            requestEntered.promise,
            launch.then(() => {
              throw new Error(
                "tasks.start returned without reaching transport",
              );
            }),
          ]);
          expect(await fixture.bridge.call("tasks.list", {})).toEqual({
            ok: true,
            result: [],
          });

          await fixture.switchContext();
          expect(await fixture.checkSandbox()).toContain("A task is running");
          expect(await fixture.desktop.resolve()).toEqual(initial);
          expect(await fixture.verifiedHosts()).toEqual([originalHost]);
        } finally {
          release.resolve();
          await launch;
        }

        expect(await fixture.checkSandbox()).toContain("Approve Execute");
        const next = await fixture.desktop.resolve();
        expect(next.ok).toBe(true);
        expect(next).not.toEqual(initial);
        expect(await fixture.verifiedHosts()).toEqual([originalHost, newHost]);
      },
      (transport) => ({
        async send(request) {
          if (request.method === "tasks.start") {
            requestEntered.resolve();
            await release.promise;
          }
          return transport.send(request);
        },
      }),
    );
  },
  30_000,
);
