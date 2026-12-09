import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  protocol,
  safeStorage,
  session,
  shell,
} from "electron";
import shellManifest from "../../package.json" with { type: "json" };
import { createAssistant } from "./assistant";
import { explicitConnection, resolveConnection } from "./connection";
import { createDesktop } from "./desktop";
import { createIde } from "./ide";
import { prepareIntroProfile } from "./intro-profile";
import {
  registerAssistantBridge,
  registerBridge,
  registerIdeBridge,
  registerPatchHandoff,
  registerPilotDiagnosticsBridge,
  registerTeamChatBridge,
  registerWelcomeBridge,
} from "./ipc";
import { detectEnvProviderKeys, resolveActiveChatProvider } from "./model-key";
import { createPatchHandoff } from "./patch-handoff";
import { createQuitGuard } from "./quit-guard";
import {
  appResponseHeaders,
  resolveAppAsset,
  SHELL_WEB_PREFERENCES,
} from "./security";
import {
  createManagedWorkbenchBridge,
  createReconnectingBridge,
} from "./session";
import { layoutPath, loadWindowLayout, saveWindowLayout } from "./settings";
import { createSetupJournal, observeBridge } from "./setup-journal";
import { createDesktopTeamChat } from "./team-chat-connection";
import { createLoopbackTransport } from "./transport";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "mars-shell",
    privileges: { standard: true, secure: true },
  },
]);
app.enableSandbox();

const trustedOrigin = "mars-shell://app";
const indexPage = `${trustedOrigin}/index.html`;
const recoveryPage = `${trustedOrigin}/recovery.html`;
const INTRO_STARTUP_TIMEOUT_MS = 10_000;
const INTRO_PLAYBACK_TIMEOUT_MS = 10_000;
let desktop: Awaited<ReturnType<typeof createDesktop>> | undefined;
const teamChat = createDesktopTeamChat(process.env, () => {
  const root = desktop?.ideContext()?.root;
  return root ? [root] : [];
});
delete process.env.MARS_DESKTOP_TEAM_TOKEN;
const managed = app.isPackaged && !explicitConnection();
const primary = !managed || app.requestSingleInstanceLock();
if (!primary) app.quit();
let mainWindow: BrowserWindow | undefined;
let shuttingDown = false;

app.on("second-instance", () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.focus();
});

app.on("web-contents-created", (_event, contents) => {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
});

app.on("ready", async () => {
  if (!primary) return;
  const profile = managed
    ? await prepareIntroProfile(app.getPath("userData"))
    : undefined;
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false),
  );
  defaultSession.setPermissionCheckHandler(() => false);
  defaultSession.webRequest.onBeforeRequest(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      callback({ cancel: !details.url.startsWith(`${trustedOrigin}/`) });
    },
  );
  Menu.setApplicationMenu(null);
  protocol.handle("mars-shell", async (request) => {
    if (request.url === recoveryPage) {
      return new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><title>MARS recovery</title>
        <link rel="stylesheet" href="./shell.css"><main><h1>MARS could not restore this window</h1>
        <p>Quit and reopen MARS to try again.</p></main></html>`,
        {
          headers: {
            ...appResponseHeaders(),
            "Content-Type": "text/html; charset=utf-8",
          },
        },
      );
    }
    const rendererDir = join(app.getAppPath(), "renderer");
    const asset = resolveAppAsset(request.url, rendererDir);
    if (!asset)
      return new Response("Not found", {
        status: 404,
        headers: appResponseHeaders(),
      });
    try {
      return new Response(await readFile(asset.file), {
        status: 200,
        headers: {
          ...appResponseHeaders(),
          "Content-Type": asset.mediaType,
        },
      });
    } catch {
      return new Response("Not found", {
        status: 404,
        headers: appResponseHeaders(),
      });
    }
  });

  const filePath = layoutPath(app.getPath("home"));
  const journal = createSetupJournal(
    join(app.getPath("userData"), "setup-journal.json"),
    undefined,
    {
      endpoint: process.env.MARS_PILOT_DIAGNOSTICS_URL,
      appVersion: shellManifest.version,
      platform: process.platform,
    },
  );
  void journal.mark("opened");
  const saved = await loadWindowLayout(filePath);
  const window = new BrowserWindow({
    title: managed ? "MARS" : "MARS Shell",
    width: saved.width,
    height: saved.height,
    show: !profile?.pending,
    backgroundColor: profile?.pending ? "#09080d" : "#101216",
    webPreferences: {
      ...SHELL_WEB_PREFERENCES,
      preload: join(app.getAppPath(), managed ? "managed.cjs" : "preload.cjs"),
    },
  });
  mainWindow = window;
  const showWindow = () => {
    if (!window.isDestroyed() && !window.isVisible()) window.show();
  };
  const readyToPaint = profile?.pending
    ? new Promise<void>((resolve) => window.once("ready-to-show", resolve))
    : Promise.resolve();
  let openingIntro = false;
  let introActive = false;
  let introTimeout: ReturnType<typeof setTimeout> | undefined;
  let restoreMenu = () => {};
  const endIntro = () => {
    if (!introActive) return;
    introActive = false;
    openingIntro = false;
    clearTimeout(introTimeout);
    introTimeout = undefined;
    if (!window.isDestroyed()) restoreMenu();
  };
  const beginIntro = () => {
    if (introActive) return false;
    introActive = true;
    const menu = Menu.getApplicationMenu();
    if (process.platform === "darwin") {
      const items = menu?.items.map((item) => ({
        item,
        enabled: item.enabled,
      }));
      for (const { item } of items ?? []) item.enabled = false;
      restoreMenu = () => {
        for (const { item, enabled } of items ?? []) item.enabled = enabled;
      };
    } else {
      const wasVisible = window.isMenuBarVisible();
      window.setMenuBarVisibility(false);
      restoreMenu = () => window.setMenuBarVisibility(wasVisible);
    }
    introTimeout = setTimeout(() => {
      endIntro();
      showWindow();
    }, INTRO_STARTUP_TIMEOUT_MS);
    return true;
  };
  window.webContents.on("before-input-event", (event) => {
    if (introActive) event.preventDefault();
  });
  const showRecovery = () => {
    endIntro();
    if (profile?.pending) showWindow();
  };
  window.webContents.on("render-process-gone", showRecovery);
  window.webContents.on("did-fail-load", (_event, _code, _msg, _url, main) => {
    if (main) showRecovery();
  });
  window.on("closed", endIntro);
  const openRenderer = installRendererRecovery(window);
  const senderPolicy = { trustedOrigin, trustedContents: window.webContents };
  registerPilotDiagnosticsBridge(ipcMain, journal.pilot, senderPolicy);
  if (profile)
    registerWelcomeBridge(
      ipcMain,
      {
        claim() {
          if (!profile.claim()) return false;
          openingIntro = true;
          return true;
        },
        async present() {
          const watchdog = introTimeout;
          if (!introActive || !watchdog) return;
          if (openingIntro) {
            await readyToPaint;
            if (introTimeout !== watchdog || window.isDestroyed()) return;
            await window.webContents.capturePage().catch(() => {});
            if (introTimeout !== watchdog) return;
            openingIntro = false;
            showWindow();
          }
          clearTimeout(watchdog);
          introTimeout = setTimeout(endIntro, INTRO_PLAYBACK_TIMEOUT_MS);
        },
        async finish() {
          endIntro();
          await profile.finish();
        },
      },
      senderPolicy,
    );
  const ide = createIde({
    context: () => desktop?.ideContext(),
    copy: (text) => clipboard.writeText(text),
    confirmCommand: async (command, label) => {
      const result = await dialog.showMessageBox(window, {
        type: "question",
        message: `Run this command in ${label}?`,
        detail: `${command}\n\nThis runs on your computer in the source project, outside the agent sandbox. Interactive commands are not supported. Commands stop after 30 seconds or 128 KB of output.`,
        buttons: ["Cancel", "Run command"],
        defaultId: 0,
        cancelId: 0,
      });
      return result.response === 1;
    },
  });
  registerIdeBridge(ipcMain, ide, senderPolicy);
  window.on("closed", ide.dispose);
  const newBridge = () =>
    createReconnectingBridge({
      resolve: () => (desktop ? desktop.resolve() : resolveConnection()),
      makeTransport: (connection) => createLoopbackTransport(connection),
    });
  const bridge = createManagedWorkbenchBridge({
    connect: newBridge,
    isChanging: () => desktop?.isChanging() ?? false,
    webContents: window.webContents,
  });
  registerBridge(
    ipcMain,
    {
      call: async (method, params) => {
        const result = await bridge.call(method, params);
        observeBridge(journal, method, result);
        return result;
      },
    },
    senderPolicy,
  );
  registerPatchHandoff(
    ipcMain,
    createPatchHandoff(
      bridge.currentBridge,
      async () => {
        const result = await dialog.showOpenDialog(window, {
          title: "Save verified patch and check receipt",
          buttonLabel: "Save handoff here",
          properties: ["openDirectory"],
        });
        return result.canceled ? undefined : result.filePaths[0];
      },
      journal,
    ),
    senderPolicy,
  );
  registerTeamChatBridge(ipcMain, teamChat, senderPolicy);
  registerAssistantBridge(
    ipcMain,
    createAssistant({
      directory: join(app.getPath("userData"), "assistant-history"),
      journal,
      context: async () => {
        if (desktop) return desktop.chatContext();
        const connection = await resolveConnection();
        if (!connection.ok) throw new Error("Workbench unavailable");
        const envKeys = detectEnvProviderKeys(process.env);
        const activeProvider = resolveActiveChatProvider(envKeys, []);
        return {
          workspace: JSON.stringify(connection.connection.scope),
          key: activeProvider?.key,
          provider: activeProvider,
        };
      },
    }),
    senderPolicy,
  );
  if (managed) {
    try {
      desktop = await createDesktop(
        window,
        bridge.reconnect,
        bridge.hasPendingLaunch,
        {
          beginIntro,
          electron: {
            app,
            BrowserWindow,
            dialog,
            ipcMain,
            Menu,
            safeStorage,
            shell,
          },
        },
      );
    } catch {
      showDesktopStartupError();
      return;
    }
  }
  window.on("close", () => {
    const { width, height } = window.getBounds();
    void saveWindowLayout(filePath, { width, height }).catch(() => {});
  });
  if (profile?.pending) beginIntro();
  openRenderer();
});

function installRendererRecovery(window: BrowserWindow) {
  const contents = window.webContents;
  let closing = false;
  let stopped = false;
  let reloads: number[] = [];
  let hangPrompt: AbortController | undefined;
  const isClosing = () => closing || shuttingDown || window.isDestroyed();
  const dismissPrompt = () => {
    hangPrompt?.abort();
    hangPrompt = undefined;
  };
  window.on("close", () => {
    closing = true;
    dismissPrompt();
  });
  contents.on("will-prevent-unload", () => {
    closing = false;
  });
  window.on("responsive", dismissPrompt);
  window.on("unresponsive", async () => {
    if (isClosing() || stopped || hangPrompt) return;
    const prompt = new AbortController();
    hangPrompt = prompt;
    try {
      const { response } = await dialog.showMessageBox(window, {
        message: "The MARS window is not responding.",
        detail: "Reloading may discard unsent text.",
        buttons: ["Keep waiting", "Reload window"],
        defaultId: 0,
        cancelId: 0,
        signal: prompt.signal,
      });
      if (response === 1 && !prompt.signal.aborted && !isClosing())
        contents.forcefullyCrashRenderer();
    } catch {
      // If the native prompt is unavailable, leave the renderer alone.
    } finally {
      if (hangPrompt === prompt) hangPrompt = undefined;
    }
  });

  const load = (url: string) => {
    if (isClosing()) return;
    void window.loadURL(url).catch((error: NodeJS.ErrnoException) => {
      if (!isClosing() && error.code !== "ERR_ABORTED" && !contents.isCrashed())
        dialog.showErrorBox(
          "MARS could not load its window",
          "Quit and reopen MARS to try again.",
        );
    });
  };
  contents.on("render-process-gone", (_event, { reason }) => {
    dismissPrompt();
    if (isClosing() || reason === "clean-exit" || stopped) return;
    const now = performance.now();
    reloads = reloads.filter((time) => now - time < 60_000);
    if (reloads.length >= 2) {
      stopped = true;
      load(recoveryPage);
    } else {
      reloads.push(now);
      load(indexPage);
    }
  });
  return () => load(indexPage);
}

function showDesktopStartupError() {
  dialog.showErrorBox(
    "MARS could not open",
    "The app could not prepare its local data folder. Check its permissions and reopen MARS.",
  );
  app.quit();
}

const quitDesktop = createQuitGuard({
  window: () => mainWindow,
  onShutdown: () => {
    shuttingDown = true;
  },
  shutdown: async () => {
    try {
      await desktop?.close();
    } finally {
      desktop = undefined;
    }
  },
  quit: () => app.quit(),
});
app.on("before-quit", (event) => {
  if (desktop) quitDesktop(event);
});

app.on("window-all-closed", () => app.quit());
