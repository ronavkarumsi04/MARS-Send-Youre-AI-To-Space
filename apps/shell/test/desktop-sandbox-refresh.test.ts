import { expect, test } from "bun:test";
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
import { createDesktop } from "../src/main/desktop";
import { resolveDockerHost } from "../src/main/docker-host";
import { resolveDockerPath } from "../src/main/docker-path";
import { sandboxStatusBridge } from "../src/main/docker-setup";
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
  VERIFICATION_IMAGES,
} from "../src/main/verification-example";
import { createAssistantPreloadApi } from "../src/preload/assistant";
import { startShell } from "../src/renderer/workbench-test-adapter";
import type { MenuAction } from "../src/shared/menu";
import { MENU_CHANNEL } from "../src/shared/menu";
import { BRIDGE_METHODS, type ShellBridge } from "../src/shared/methods";
import { findAll, MiniDocument } from "./mini-dom";

const originalHost = "unix:///tmp/mars-original.sock";
const newHost = "unix:///tmp/mars-new.sock";

async function withDesktop(
  run: (fixture: Awaited<ReturnType<typeof desktopFixture>>) => Promise<void>,
  wrapTransport?: (transport: RpcTransport) => RpcTransport,
  scenario: "present" | "fallback" | "failed" = "present",
) {
  const directory = await mkdtemp(
    join(await realpath(tmpdir()), "mars-desktop-"),
  );
  try {
    const fixture = await desktopFixture(directory, wrapTransport, scenario);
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
  scenario: "present" | "fallback" | "failed" = "present",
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
  const pullLog = join(directory, "pulls");
  const installedImage = join(directory, "installed-image");
  if (scenario === "present")
    await writeFile(installedImage, VERIFICATION_IMAGE);
  await writeFile(pullLog, "");
  await writeFile(contextFile, originalHost);
  await writeFile(
    join(directory, "docker"),
    `#!/bin/sh
set -eu
if [ "$1" = "--host" ]; then
  shift 2
  [ "$1" = "pull" ]
  printf '%s\\n' "$2" >> "${pullLog}"
  [ "${scenario}" = "fallback" ]
  [ "$2" = "${VERIFICATION_IMAGES[1].reference}" ]
  printf '%s' "${VERIFICATION_IMAGES[1].localReference}" > "${installedImage}"
  exit 0
fi
case "$1" in
  context) cat "${contextFile}";;
  --version|version|ps) exit 0;;
  image)
    case "$DOCKER_HOST" in
      ${originalHost}|${newHost}) ;;
      *) exit 1;;
    esac
    if [ "$3" = "--format" ]; then
      ref="$5"
    else
      ref="$4"
    fi
    image=$(cat "${installedImage}" 2>/dev/null || true)
    if [ "$ref" != "$image" ] &&
      { [ "$ref" != "${VERIFICATION_IMAGES[1].reference}" ] ||
        [ "$image" != "${VERIFICATION_IMAGES[1].localReference}" ]; }; then
      printf 'Error: No such image: %s\\n' "$ref" >&2
      exit 1
    fi
    if [ "$3" = "--format" ]; then
      printf '%s\\n' "$DOCKER_HOST" >> "${probeLog}"
    fi
    printf '["%s"]\\n' "$image";;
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
  const prompts: string[] = [];
  const electron = {
    app: { getPath: () => directory },
    dialog: {
      async showMessageBox(
        _window: unknown,
        box: { detail?: string; type?: string },
      ) {
        if (box.type === "question" && scenario !== "present") {
          prompts.push(box.detail ?? "");
          return { response: 1 };
        }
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
  const startDesktop = () =>
    createDesktop(window, bridge.reconnect, bridge.hasPendingLaunch, {
      electron,
      resources,
      async locateDocker() {
        const path = resolveDockerPath({ path: directory });
        return { path, host: await resolveDockerHost(path, { env: {} }) };
      },
    });
  desktop = await startDesktop();

  const menuAction = (action: MenuAction) => {
    const menuHandler = ipcHandlers.get(MENU_CHANNEL);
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
    get desktop() {
      return desktop;
    },
    async restart() {
      await desktop.close();
      desktop = await startDesktop();
    },
    prompts,
    pulls: async () => (await readFile(pullLog, "utf8")).trim().split("\n"),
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

test.skipIf(process.platform === "win32")(
  "a fallback-only sandbox is ready after setup and desktop restart",
  async () => {
    await withDesktop(
      async (fixture) => {
        const readiness = async () => {
          const connection = await fixture.desktop.resolve();
          if (!connection.ok) throw new Error(connection.reason);
          const description = await sandboxStatusBridge(
            connection.connection,
          ).call("workbench.describe", {});
          expect(description.ok).toBe(true);
          return description.ok ? description.result : undefined;
        };
        expect(await readiness()).toMatchObject({
          verification_readiness: { status: "unavailable" },
        });
        expect(await fixture.checkSandbox()).toContain("Approve Execute");
        expect(fixture.prompts).toHaveLength(1);
        expect(await fixture.pulls()).toEqual(
          VERIFICATION_IMAGES.map(({ reference }) => reference),
        );
        expect(await readiness()).toMatchObject({
          verification_readiness: { status: "ready" },
        });
        await fixture.restart();
        expect(await readiness()).toMatchObject({
          verification_readiness: { status: "ready" },
        });
        expect(await fixture.checkSandbox()).toContain("Approve Execute");
        expect(fixture.prompts).toHaveLength(1);
        expect(await fixture.pulls()).toEqual(
          VERIFICATION_IMAGES.map(({ reference }) => reference),
        );
      },
      undefined,
      "fallback",
    );
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "setup shows one failure listing both pinned refs when neither pull works",
  async () => {
    await withDesktop(
      async (fixture) => {
        const detail = await fixture.checkSandbox();
        expect(detail).toContain("Docker could not pull any");
        expect(fixture.prompts).toHaveLength(1);
        for (const { reference } of VERIFICATION_IMAGES) {
          expect(detail).toContain(reference);
          expect(fixture.prompts[0]).toContain(reference);
        }
        expect(await fixture.pulls()).toEqual(
          VERIFICATION_IMAGES.map(({ reference }) => reference),
        );
      },
      undefined,
      "failed",
    );
  },
  30_000,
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
