import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { ensurePrivateStateDirectory } from "@mars/contracts/private-state";
import type {
  BrowserWindow,
  MenuItemConstructorOptions,
  safeStorage,
} from "electron";
import {
  type CustomProviderMetadata,
  DESKTOP_MODEL_CHANNEL,
  DESKTOP_PROVIDERS,
  findDesktopProvider,
  type ModelSettingsState,
  type ProviderKeySummary,
} from "../shared/desktop-model";
import { IDE_EDIT_CHANNEL } from "../shared/ide";
import { isMenuAction, MENU_CHANNEL, type MenuAction } from "../shared/menu";
import { HELP_REPLAY, HELP_SAMPLE } from "../shared/welcome";
import { resolveDockerHost } from "./docker-host";
import { resolveDockerPath } from "./docker-path";
import {
  type DockerImageCandidate,
  dockerImageInspector,
  dockerPullOptions,
  ensureDockerImage,
  findInstalledDockerImage,
  sandboxRefreshState,
  sandboxStatusBridge,
} from "./docker-setup";
import { desktopExtensionsMenu } from "./extensions";
import { startLocalWorkbench } from "./local-workbench";
import {
  buildProviderEnvVars,
  desktopProviderEndpoint,
  hasRemovableKey,
  loadActiveChatProvider,
  loadCustomProviders,
  loadProviderKeys,
  parseCustomProviderInput,
  resolveActiveChatProvider,
  saveActiveChatProvider,
  saveCustomProviders,
  saveProviderKeys,
  validateProviderKey,
} from "./model-key";
import {
  attachProjectDependencies,
  detectProjectDependencies,
  detectProjectVerification,
  findInstalledDependencies,
  hasInstalledDependencies,
  installProjectDependencies,
  PROJECT_VERIFICATION_IMAGE,
  PROJECT_VERIFICATION_IMAGES,
  type ProjectDependenciesProposal,
  projectChecksFile,
  readProjectChecks,
  removeProjectChecks,
  saveProjectChecks,
} from "./project-verification";
import { SHELL_WEB_PREFERENCES } from "./security";
import type { DesktopChange } from "./session";
import {
  seedVerificationExample,
  VERIFICATION_IMAGES,
} from "./verification-example";
import { verificationStateRoot } from "./verification-state";

const settingsPage = "mars-shell://app/settings.html";

async function locateDocker() {
  const path = resolveDockerPath();
  return { path, host: await resolveDockerHost(path) };
}

async function replacePrivate(path: string, contents: string | Buffer) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export function canStoreKey(storage: typeof safeStorage): boolean {
  return (
    storage.isEncryptionAvailable() &&
    (process.platform !== "linux" ||
      storage.getSelectedStorageBackend() !== "basic_text")
  );
}

export async function createDesktop(
  window: BrowserWindow,
  reload: (change: DesktopChange) => void,
  hasPendingTaskLaunch: () => boolean,
  runtime: {
    electron: Pick<
      typeof import("electron"),
      | "app"
      | "BrowserWindow"
      | "dialog"
      | "ipcMain"
      | "Menu"
      | "safeStorage"
      | "shell"
    >;
    directory?: string;
    resources?: string;
    locateDocker?: typeof locateDocker;
    beginIntro?: () => boolean;
  },
) {
  const { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } =
    runtime.electron;
  const locate = runtime.locateDocker ?? locateDocker;
  const directory = runtime.directory ?? app.getPath("userData");
  const root = join(directory, "local-workbench");
  const demo = join(root, "demo-project");
  const projectFile = join(root, "project.txt");
  const projectVerificationRoot = join(root, "project-verification");
  const keyFile = join(root, "openrouter-key.bin");
  const keysFile = join(root, "provider-keys.bin");
  const customProvidersFile = join(root, "custom-providers.json");
  const preferencesFile = join(root, "model-preferences.json");
  if (process.platform !== "win32") {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
  }
  if (!(await ensurePrivateStateDirectory(root)))
    throw new Error("Local workbench state must be private.");
  await mkdir(demo, { recursive: true, mode: 0o700 });
  const verification = await seedVerificationExample(root);
  const verificationState = await verificationStateRoot(
    join(root, "projects"),
    directory === app.getPath("userData")
      ? app.getPath("home")
      : join(app.getPath("home"), ".mars", "accounts", basename(directory)),
  );
  let docker = await locate();
  await writeFile(
    join(demo, "README.md"),
    "# MARS demo project\n\nThis is a sample project you can give to the MARS agent. Try: summarize the README and suggest a next step.\n",
    { flag: "wx", mode: 0o600 },
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const storedProject = await readFile(projectFile, "utf8").catch(() => "");
  let source = isAbsolute(storedProject) ? storedProject : demo;
  const providerKeys = await loadProviderKeys({
    keysFile,
    legacyOpenRouterKeyFile: keyFile,
    getCipher: () => (canStoreKey(safeStorage) ? safeStorage : undefined),
  });
  let customProviders: CustomProviderMetadata[] =
    await loadCustomProviders(customProvidersFile);
  let activeChatProviderId = await loadActiveChatProvider(preferencesFile);
  let modelWindow: BrowserWindow | undefined;
  let workbench: ReturnType<typeof startLocalWorkbench> | undefined;
  let workbenchDocker: typeof docker | undefined;
  let changing = false;
  let closing = false;
  let chatLifetime = new AbortController();

  const change = async (
    save: () => Promise<void>,
    kind: DesktopChange = "project",
    options: {
      when?: () => Promise<boolean>;
      stopFirst?: boolean;
      stopWorkbench?: boolean;
    } = {},
  ) => {
    const stopWorkbench = options.stopWorkbench ?? true;
    if (changing || closing) return false;
    changing = true;
    try {
      if (options.when && !(await options.when())) return false;
      if (closing) return false;
      if (kind !== "sandbox") chatLifetime.abort();
      if (stopWorkbench && options.stopFirst) await workbench?.stop();
      await save();
      if (stopWorkbench && !options.stopFirst) await workbench?.stop();
    } catch {
      return false;
    } finally {
      if (chatLifetime.signal.aborted && !closing)
        chatLifetime = new AbortController();
      changing = false;
    }
    if (!closing && !window.isDestroyed()) reload(kind);
    return true;
  };

  const downloadSandbox = async (
    project: string,
    images: readonly DockerImageCandidate[],
  ): Promise<boolean> => {
    docker = await locate();
    const { path: executable, host: dockerHost } = docker;
    const probeEnv = {
      PATH: process.env.PATH,
      HOME: "/nonexistent",
      ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}),
    };
    const run = (args: string[]) =>
      new Promise<boolean>((resolve) => {
        if (!executable) return resolve(false);
        const pull = args[0] === "pull";
        const options = pull
          ? dockerPullOptions(executable, dockerHost, app.getPath("home"))
          : { args: [], env: probeEnv };
        execFile(
          executable,
          [...options.args, ...args],
          {
            env: options.env,
            timeout: pull ? 600_000 : 5_000,
          },
          (error) => resolve(!error),
        );
      });
    if (!(await run(["--version"]))) {
      const answer = await dialog.showMessageBox(window, {
        type: "info",
        message: "Install Docker to run verification checks",
        detail:
          "Install and start Docker, then use Set Up Verification Sandbox… again.",
        buttons: ["Cancel", "Open Docker installation guide"],
        cancelId: 0,
      });
      if (answer.response === 1)
        await shell.openExternal("https://docs.docker.com/get-docker/");
      return false;
    }
    if (!(await run(["version", "--format", "{{.Server.Version}}"]))) {
      await dialog.showMessageBox(window, {
        type: "info",
        message: "Start Docker to run verification checks",
        detail:
          "Make sure the local Docker daemon is running and available, then use Set Up Verification Sandbox… again.",
      });
      return false;
    }
    const references = images.map(({ reference }) => reference).join("\n");
    const outcome = await ensureDockerImage(
      images,
      dockerImageInspector(executable, dockerHost),
      (reference) => run(["pull", reference]),
      async () => {
        const answer = await dialog.showMessageBox(window, {
          type: "question",
          message: "Download the verification sandbox?",
          detail: `Docker will try these pinned image references in order until one downloads:\n${references}\nChecks run without network access.`,
          buttons: ["Cancel", "Download"],
          cancelId: 0,
          defaultId: 0,
        });
        return answer.response === 1;
      },
    );
    if (
      outcome === "cancelled" ||
      closing ||
      window.isDestroyed() ||
      source !== project
    )
      return false;
    const ok = outcome !== "failed";
    const readStatus = async (
      running: typeof workbench,
      dockerChanged = false,
    ) => {
      const connection = await running?.connection();
      return connection?.ok
        ? sandboxRefreshState(
            sandboxStatusBridge(connection.connection),
            dockerChanged,
          )
        : "unknown";
    };
    let status: Awaited<ReturnType<typeof readStatus>> = "unknown";
    if (ok) {
      const running = activeWorkbench();
      const dockerChanged =
        workbenchDocker?.path !== docker.path ||
        workbenchDocker?.host !== docker.host;
      const refreshed = await change(async () => {}, "sandbox", {
        when: async () => {
          const launchPending = hasPendingTaskLaunch();
          status = await readStatus(running, dockerChanged);
          if (status === "idle" && launchPending) status = "busy";
          return source === project && status === "idle";
        },
      });
      if (refreshed) status = await readStatus(activeWorkbench());
    }
    if (closing || window.isDestroyed() || source !== project) return false;
    await dialog.showMessageBox(window, {
      type: ok ? "info" : "error",
      message:
        outcome === "present"
          ? "Verification sandbox is already downloaded"
          : outcome === "downloaded"
            ? "Verification sandbox downloaded"
            : "Sandbox download failed",
      detail: !ok
        ? `Docker could not pull any of these pinned image references:\n${references}\nMake sure Docker is running and your connection can reach an image registry, then try again.`
        : status === "ready"
          ? "Approve Execute and select your checks when starting a task."
          : status === "busy"
            ? "A task is running. When it finishes, use Check Sandbox again to enable verification without pausing the task."
            : "The image is installed, but verification is not ready for this project. See the composer for details.",
    });
    return ok;
  };

  const setupProjectDependencies = async (
    project: string,
    depProposal: ProjectDependenciesProposal,
    options: { force?: boolean } = {},
  ) => {
    if (!depProposal.dependencies.declared) return;
    const alreadyInstalled = await hasInstalledDependencies(
      projectVerificationRoot,
      project,
      depProposal.dependencies.digest,
    );
    if (alreadyInstalled && !options.force) return;
    if (source !== project || closing || window.isDestroyed()) return;
    const { count, lockfile } = depProposal.dependencies;
    const lockNote = lockfile
      ? `using ${lockfile.name}${lockfile.frozenLockfile ? " (--frozen-lockfile)" : ""}`
      : "without a lockfile";
    const answer = await dialog.showMessageBox(window, {
      type: "question",
      message: alreadyInstalled
        ? "Reinstall project dependencies for verification?"
        : "Install project dependencies for verification?",
      detail: `${project}\n\n${count} declared package${count === 1 ? "" : "s"} (${lockNote}).\n\nMARS will run bun install --ignore-scripts inside the pinned Docker sandbox using only package.json${lockfile ? ` and ${lockfile.name}` : ""}. Network access is used only during this install step; verification checks still run offline with dependencies mounted read-only.`,
      buttons: [
        "Skip",
        alreadyInstalled ? "Reinstall Dependencies" : "Install Dependencies",
      ],
      cancelId: 0,
      defaultId: 0,
    });
    if (
      answer.response !== 1 ||
      source !== project ||
      closing ||
      window.isDestroyed()
    )
      return;
    docker = await locate();
    const { path: executable, host: dockerHost } = docker;
    if (!executable) {
      await dialog.showMessageBox(window, {
        type: "error",
        message: "Dependency installation failed",
        detail: "Docker CLI is not installed or executable.",
      });
      return;
    }
    const installEnv = {
      PATH: process.env.PATH,
      HOME: "/nonexistent",
      ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}),
    };
    const hostArgs = dockerHost ? ["--host", dockerHost] : [];
    const runInstall = (args: string[]) =>
      new Promise<{ ok: boolean; output: string }>((resolve) => {
        execFile(
          executable,
          [...hostArgs, ...args],
          {
            env: installEnv,
            timeout: 300_000,
            maxBuffer: 4 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            const output = [stdout, stderr].filter(Boolean).join("\n");
            resolve({ ok: !error, output });
          },
        );
      });
    const installImage =
      (await findInstalledDockerImage(
        PROJECT_VERIFICATION_IMAGES,
        dockerImageInspector(executable, dockerHost),
      )) ?? PROJECT_VERIFICATION_IMAGE;
    const installed = await installProjectDependencies(
      projectVerificationRoot,
      project,
      depProposal,
      runInstall,
      { image: installImage },
    );
    if (source !== project || closing || window.isDestroyed()) return;
    if (!installed.ok) {
      await dialog.showMessageBox(window, {
        type: "error",
        message: "Dependency installation failed",
        detail: installed.reason,
      });
      return;
    }
    if (
      !(await change(
        () =>
          attachProjectDependencies(projectVerificationRoot, project, {
            digest: installed.digest,
            mountDir: installed.mountDir,
          }),
        "project",
        { stopFirst: true },
      ))
    )
      throw new Error("Could not attach installed dependencies to checks");
    if (source !== project || closing || window.isDestroyed()) return;
    await dialog.showMessageBox(window, {
      type: "info",
      message: "Project dependencies installed",
      detail:
        "Dependencies are mounted read-only during offline verification checks. Approve Execute and select your checks when starting a task.",
    });
  };

  let settingUpVerification = false;
  const setupVerification = async (project: string) => {
    if (settingUpVerification || closing) return;
    settingUpVerification = true;
    try {
      if (project === verification.source || project === demo) {
        await downloadSandbox(project, VERIFICATION_IMAGES);
        return;
      }
      const [current, depProposal, detected] = await Promise.all([
        projectChecksFile(projectVerificationRoot, project),
        detectProjectDependencies(project),
        detectProjectVerification(project),
      ]);
      if (source !== project || closing || window.isDestroyed()) return;
      let offerDetection = !current;
      if (current) {
        const hasDeps =
          depProposal?.dependencies.declared === true &&
          (await hasInstalledDependencies(
            projectVerificationRoot,
            project,
            depProposal.dependencies.digest,
          ));
        const buttons = [
          "Cancel",
          "Check Sandbox",
          "Remove Checks",
          "Import New Host Checks…",
        ];
        const depsIndex = depProposal?.dependencies.declared
          ? buttons.push(
              hasDeps ? "Reinstall Dependencies" : "Install Dependencies",
            ) - 1
          : -1;
        const detectIndex = detected?.checks.length
          ? buttons.push("Detect Project Checks…") - 1
          : -1;
        const answer = await dialog.showMessageBox(window, {
          type: "question",
          message: "Manage project verification",
          detail: project,
          buttons,
          defaultId: 0,
          cancelId: 0,
        });
        if (source !== project || answer.response === 0) return;
        if (answer.response === 1) {
          await downloadSandbox(project, PROJECT_VERIFICATION_IMAGES);
          return;
        }
        if (answer.response === 2) {
          if (
            !(await change(
              () => removeProjectChecks(projectVerificationRoot, project),
              "project",
              { stopFirst: true },
            ))
          )
            throw new Error("Could not remove checks");
          return;
        }
        if (answer.response === depsIndex && depProposal) {
          const sandboxOk = await downloadSandbox(
            project,
            PROJECT_VERIFICATION_IMAGES,
          );
          if (!sandboxOk) return;
          await setupProjectDependencies(project, depProposal, { force: true });
          return;
        }
        offerDetection = answer.response === detectIndex;
        if (!offerDetection && answer.response !== 3) return;
      }
      let proposal: Awaited<ReturnType<typeof readProjectChecks>> | undefined;
      if (offerDetection && detected?.checks.length) {
        const { label, sandboxSupported } = detected.environment;
        const answer = await dialog.showMessageBox(window, {
          type: "question",
          message: "How would you like to set up host checks?",
          detail: sandboxSupported
            ? project
            : `${project}\n\nThe bundled Bun sandbox does not support ${label}. Detected checks require a compatible toolchain in the sandbox.`,
          buttons: [
            "Cancel",
            `Use Detected Checks (${label})`,
            "Import Host Checks JSON…",
          ],
          defaultId: 0,
          cancelId: 0,
        });
        if (source !== project || closing || window.isDestroyed()) return;
        if (answer.response === 1) proposal = detected;
        else if (answer.response !== 2) return;
      }
      if (!proposal) {
        const file = await dialog.showOpenDialog(window, {
          title: "Import host checks from outside the project",
          filters: [{ name: "Host checks", extensions: ["json"] }],
          properties: ["openFile"],
        });
        if (
          source !== project ||
          closing ||
          window.isDestroyed() ||
          file.canceled ||
          !file.filePaths[0]
        )
          return;
        proposal = await readProjectChecks(project, file.filePaths[0]);
      }
      if (source !== project || closing || window.isDestroyed()) return;
      const approvedProposal = proposal;
      const selected = new Set<string>();
      const dependencyNote = depProposal?.dependencies.declared
        ? `Checks run in Docker, offline. MARS can install ${depProposal.dependencies.count} declared package${depProposal.dependencies.count === 1 ? "" : "s"} into an isolated read-only mount after sandbox setup.`
        : "Checks run in Docker, offline, without dependencies installed by MARS.";
      for (const { definition } of proposal.checks) {
        const answer = await dialog.showMessageBox(window, {
          type: "question",
          message: `Use “${definition.label}” as a host check?`,
          detail: `${project}\n\nCommand: ${JSON.stringify(definition.argv)}\n\nApprove only if you trust this check and its protected files. Make sure the command doesn’t rely on candidate-controlled tests or configuration. ${dependencyNote}`,
          buttons: ["Cancel Setup", "Skip", "Use Check"],
          defaultId: 0,
          cancelId: 0,
        });
        if (
          source !== project ||
          closing ||
          window.isDestroyed() ||
          answer.response === 0
        )
          return;
        if (answer.response === 2) selected.add(definition.id);
      }
      if (!selected.size) return;
      const existingDeps = depProposal?.dependencies.declared
        ? await findInstalledDependencies(
            projectVerificationRoot,
            project,
            depProposal.dependencies.digest,
          )
        : undefined;
      if (
        !(await change(
          () =>
            saveProjectChecks(
              projectVerificationRoot,
              project,
              approvedProposal,
              selected,
              existingDeps ? { dependencies: existingDeps } : {},
            ),
          "project",
          { stopFirst: true },
        ))
      )
        throw new Error("Could not save checks");
      const sandboxOk = await downloadSandbox(
        project,
        PROJECT_VERIFICATION_IMAGES,
      );
      if (sandboxOk && depProposal?.dependencies.declared && !existingDeps) {
        await setupProjectDependencies(project, depProposal);
      }
    } catch {
      dialog.showErrorBox(
        "Verification setup failed",
        "Could not set up host checks. Choose a valid checks JSON file with all protected source files outside the project.",
      );
    } finally {
      settingUpVerification = false;
    }
  };

  const chooseProject = async () => {
    const result = await dialog.showOpenDialog(window, {
      title: "Open a MARS project folder",
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return;
    const selected = await realpath(result.filePaths[0]);
    if (
      selected !== source &&
      !(await change(async () => {
        await replacePrivate(projectFile, selected);
        source = selected;
      }))
    ) {
      dialog.showErrorBox("Project unchanged", "Could not switch projects.");
      return;
    }
  };

  const showModelSettings = () => {
    if (modelWindow && !modelWindow.isDestroyed()) {
      modelWindow.focus();
      return;
    }
    modelWindow = new BrowserWindow({
      parent: window,
      modal: true,
      width: 680,
      height: 680,
      minWidth: 560,
      minHeight: 540,
      resizable: true,
      title: "MARS Model Settings",
      backgroundColor: "#101216",
      webPreferences: {
        ...SHELL_WEB_PREFERENCES,
        session: window.webContents.session,
        preload: join(app.getAppPath(), "settings.cjs"),
      },
    });
    void modelWindow.loadURL(settingsPage);
  };

  const isSettingsSender = (event: {
    sender: unknown;
    senderFrame?: { url?: string } | null;
  }) =>
    !!modelWindow &&
    !modelWindow.isDestroyed() &&
    event.sender === modelWindow.webContents &&
    event.senderFrame?.url === settingsPage;

  const resolveProviderId = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return "openrouter";
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (
      findDesktopProvider(trimmed) ||
      customProviders.some((item) => item.id === trimmed)
    )
      return trimmed;
    return undefined;
  };

  const buildSettingsState = async (): Promise<ModelSettingsState> => {
    const hasLegacyOpenRouter = await hasRemovableKey(
      keyFile,
      providerKeys.openrouter,
    );
    const hasKeysStore = await hasRemovableKey(keysFile);
    const active = resolveActiveChatProvider(
      providerKeys,
      customProviders,
      activeChatProviderId,
    );
    const builtinSummaries: ProviderKeySummary[] = DESKTOP_PROVIDERS.map(
      (provider) => ({
        id: provider.id,
        label: provider.label,
        kind: provider.kind,
        envVar: provider.envVar,
        baseUrl: desktopProviderEndpoint(provider.id)?.baseUrl ?? "",
        keyPageHost: provider.keyPageHost,
        placeholder: provider.placeholder,
        keyHint: provider.keyHint,
        defaultModel: provider.defaultModel,
        freeRoute: provider.freeRoute,
        custom: false,
        configured: Boolean(providerKeys[provider.id]),
        removable:
          Boolean(providerKeys[provider.id]) ||
          (provider.id === "openrouter" && hasLegacyOpenRouter) ||
          (hasKeysStore && !canStoreKey(safeStorage)),
      }),
    );
    const customSummaries: ProviderKeySummary[] = customProviders.map(
      (provider) => ({
        id: provider.id,
        label: provider.label,
        kind: provider.kind,
        envVar: provider.apiKeyEnv,
        baseUrl: provider.baseUrl,
        placeholder: "Paste API key…",
        keyHint: "Paste a valid API key with no spaces.",
        defaultModel: provider.defaultModel,
        freeRoute: provider.freeAgentContextWindow !== undefined,
        custom: true,
        configured: Boolean(providerKeys[provider.id]),
        removable: Boolean(providerKeys[provider.id]),
      }),
    );
    return {
      providers: [...builtinSummaries, ...customSummaries],
      activeChatProvider: active?.id ?? activeChatProviderId ?? "openrouter",
      secureStorageAvailable: canStoreKey(safeStorage),
    };
  };

  ipcMain.handle(
    `${DESKTOP_MODEL_CHANNEL}:key-page`,
    async (event, rawProviderId?: unknown) => {
      if (!isSettingsSender(event)) return false;
      const providerId =
        rawProviderId === undefined || rawProviderId === null
          ? "openrouter"
          : typeof rawProviderId === "string"
            ? rawProviderId
            : "";
      const endpoint = desktopProviderEndpoint(providerId);
      if (!endpoint) return false;
      await shell.openExternal(endpoint.keyPageUrl);
      return true;
    },
  );

  ipcMain.handle(
    `${DESKTOP_MODEL_CHANNEL}:has-key`,
    async (event, rawProviderId?: unknown) => {
      if (!isSettingsSender(event)) return false;
      const providerId = resolveProviderId(rawProviderId);
      if (!providerId) return false;
      if (providerKeys[providerId]) return true;
      if (providerId === "openrouter")
        return hasRemovableKey(keyFile, providerKeys.openrouter);
      return false;
    },
  );

  ipcMain.handle(`${DESKTOP_MODEL_CHANNEL}:list`, async (event) => {
    if (!isSettingsSender(event))
      return {
        providers: [],
        activeChatProvider: "openrouter",
        secureStorageAvailable: false,
      } satisfies ModelSettingsState;
    return buildSettingsState();
  });

  ipcMain.handle(
    `${DESKTOP_MODEL_CHANNEL}:set-active`,
    async (event, rawProviderId: unknown) => {
      if (!isSettingsSender(event)) return false;
      const providerId = resolveProviderId(rawProviderId);
      if (!providerId || !providerKeys[providerId]) return false;
      return change(
        async () => {
          activeChatProviderId = providerId;
          await saveActiveChatProvider(preferencesFile, providerId);
        },
        "model",
        { stopWorkbench: false },
      );
    },
  );

  ipcMain.handle(
    `${DESKTOP_MODEL_CHANNEL}:add-custom`,
    async (event, rawInput: unknown) => {
      if (!isSettingsSender(event)) return "refused";
      const existingIds = new Set(customProviders.map((item) => item.id));
      const parsed = parseCustomProviderInput(rawInput, existingIds);
      if (!parsed.ok) return "invalid";
      const persist = canStoreKey(safeStorage);
      const saved = await change(async () => {
        const nextCustom = [...customProviders, parsed.metadata];
        await saveCustomProviders(customProvidersFile, nextCustom);
        customProviders = nextCustom;
        providerKeys[parsed.metadata.id] = parsed.apiKey;
        if (persist) {
          await saveProviderKeys({
            keysFile,
            legacyOpenRouterKeyFile: keyFile,
            keys: providerKeys,
            cipher: safeStorage,
          });
        }
        if (Object.keys(providerKeys).length === 1) {
          activeChatProviderId = parsed.metadata.id;
          await saveActiveChatProvider(preferencesFile, activeChatProviderId);
        }
      }, "model");
      return !saved ? "unavailable" : persist ? "saved" : "session";
    },
  );

  ipcMain.handle(
    `${DESKTOP_MODEL_CHANNEL}:remove-custom`,
    async (event, rawProviderId: unknown) => {
      if (!isSettingsSender(event)) return "refused";
      if (
        typeof rawProviderId !== "string" ||
        !customProviders.some((item) => item.id === rawProviderId)
      )
        return "invalid";
      const persist = canStoreKey(safeStorage);
      const saved = await change(async () => {
        const nextCustom = customProviders.filter(
          (item) => item.id !== rawProviderId,
        );
        await saveCustomProviders(customProvidersFile, nextCustom);
        customProviders = nextCustom;
        delete providerKeys[rawProviderId];
        if (persist) {
          await saveProviderKeys({
            keysFile,
            legacyOpenRouterKeyFile: keyFile,
            keys: providerKeys,
            cipher: safeStorage,
          });
        }
        if (activeChatProviderId === rawProviderId) {
          const fallback = resolveActiveChatProvider(
            providerKeys,
            customProviders,
          );
          activeChatProviderId = fallback?.id;
          await saveActiveChatProvider(preferencesFile, activeChatProviderId);
        }
      }, "model");
      return saved ? "cleared" : "unavailable";
    },
  );

  ipcMain.handle(
    DESKTOP_MODEL_CHANNEL,
    async (event, key: unknown, rawProviderId?: unknown) => {
      if (!isSettingsSender(event)) return "refused";
      const providerId = resolveProviderId(rawProviderId);
      if (!providerId) return "invalid";
      if (key !== null && !validateProviderKey(providerId, key))
        return "invalid";
      const persist = key !== null && canStoreKey(safeStorage);
      const lockedEncryptedStore =
        key === null &&
        !canStoreKey(safeStorage) &&
        (await hasRemovableKey(keysFile));
      if (key === null && !providerKeys[providerId]) {
        // An unreadable legacy OpenRouter credential from an earlier login may still exist.
        // Never delete the multi-provider keysFile when secure storage is unavailable, as it
        // may hold encrypted keys for other providers; report unavailable if it exists on disk.
        try {
          if (providerId === "openrouter") await rm(keyFile, { force: true });
          return lockedEncryptedStore ? "unavailable" : "cleared";
        } catch {
          return "unavailable";
        }
      }
      const saved = await change(async () => {
        if (key === null) {
          delete providerKeys[providerId];
          if (canStoreKey(safeStorage)) {
            await saveProviderKeys({
              keysFile,
              legacyOpenRouterKeyFile: keyFile,
              keys: providerKeys,
              cipher: safeStorage,
            });
          } else if (providerId === "openrouter") {
            await rm(keyFile, { force: true });
          }
          if (activeChatProviderId === providerId) {
            const fallback = resolveActiveChatProvider(
              providerKeys,
              customProviders,
            );
            activeChatProviderId = fallback?.id;
            await saveActiveChatProvider(preferencesFile, activeChatProviderId);
          }
        } else {
          providerKeys[providerId] = key as string;
          if (persist) {
            await saveProviderKeys({
              keysFile,
              legacyOpenRouterKeyFile: keyFile,
              keys: providerKeys,
              cipher: safeStorage,
            });
          } else if (providerId === "openrouter") {
            await rm(keyFile, { force: true });
          }
          if (Object.keys(providerKeys).length === 1) {
            activeChatProviderId = providerId;
            await saveActiveChatProvider(preferencesFile, activeChatProviderId);
          }
        }
      }, "model");
      return !saved
        ? "unavailable"
        : key === null
          ? lockedEncryptedStore
            ? "unavailable"
            : "cleared"
          : persist
            ? "saved"
            : "session";
    },
  );

  const activeWorkbench = () => {
    if (changing || closing) return undefined;
    if (!workbench) {
      const running = startLocalWorkbench({
        resources:
          runtime.resources ?? join(process.resourcesPath, "workbench"),
        onExpired(name) {
          if (
            workbench !== running ||
            changing ||
            closing ||
            window.isDestroyed()
          )
            return;
          void dialog.showMessageBox(window, {
            type: "info",
            message: `${name} needs renewed approval`,
            detail: `This tool is unavailable to tasks in ${source}. Use Project → Add Verified Extension to approve it again.`,
          });
        },
        source,
        state:
          source === verification.source
            ? verificationState.state
            : join(root, "projects"),
        ...(docker.path ? { dockerPath: docker.path } : {}),
        ...(docker.host ? { dockerHost: docker.host } : {}),
        ...(source === verification.source
          ? {
              ...(verificationState.reason
                ? { verificationUnavailableReason: verificationState.reason }
                : { images: VERIFICATION_IMAGES }),
              checksFile: verification.checksFile,
              verifiedExportsOnly: true,
            }
          : { projectVerificationRoot }),
        ...(providerKeys.openrouter
          ? { openRouterKey: providerKeys.openrouter }
          : {}),
        providerKeys: buildProviderEnvVars(providerKeys, customProviders),
        ...(customProviders.length > 0
          ? {
              customProviders: customProviders.map((provider) => ({
                id: provider.id,
                kind: provider.kind,
                baseUrl: provider.baseUrl,
                apiKeyEnv: provider.apiKeyEnv,
                defaultModel: provider.defaultModel,
                freeAgentContextWindow: provider.freeAgentContextWindow,
              })),
            }
          : {}),
      });
      workbench = running;
      workbenchDocker = docker;
      void running.exited.then(() => {
        if (workbench === running) {
          workbench = undefined;
          workbenchDocker = undefined;
        }
      });
    }
    return workbench;
  };
  const menuActions: Record<MenuAction, () => void> = {
    "open-project": () =>
      void chooseProject().catch(() =>
        dialog.showErrorBox(
          "Project unchanged",
          "Could not open the folder picker.",
        ),
      ),
    "open-demo": () => {
      if (source === demo) return;
      void change(async () => {
        await rm(projectFile, { force: true });
        source = demo;
      });
    },
    "open-verification-example": () => {
      if (source === verification.source) return;
      void change(async () => {
        await replacePrivate(projectFile, verification.source);
        source = verification.source;
      });
    },
    "setup-verification": () => void setupVerification(source),
    "model-settings": showModelSettings,
    "close-window": () => window.close(),
    undo: () => window.webContents.send(IDE_EDIT_CHANNEL, "undo"),
    redo: () => window.webContents.send(IDE_EDIT_CHANNEL, "redo"),
    cut: () => window.webContents.cut(),
    copy: () => window.webContents.copy(),
    paste: () => window.webContents.paste(),
    "select-all": () => window.webContents.selectAll(),
    "replay-intro": () => {
      if (runtime.beginIntro?.() !== false)
        window.webContents.send(HELP_REPLAY);
    },
  };
  ipcMain.handle(MENU_CHANNEL, (event, payload: unknown) => {
    if (
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame?.url !== "mars-shell://app/index.html"
    )
      throw new Error("Menu actions are unavailable.");
    if (!isMenuAction(payload)) throw new Error("Unknown menu action.");
    menuActions[payload]();
  });
  const projectMenu: MenuItemConstructorOptions = {
    label: "Project",
    submenu: [
      {
        label: "Open Project Folder…",
        accelerator: "CmdOrCtrl+O",
        click: menuActions["open-project"],
      },
      { label: "Open Demo Project", click: menuActions["open-demo"] },
      {
        label: "Open Verification Example",
        click: menuActions["open-verification-example"],
      },
      {
        label: "Set Up Verification Sandbox…",
        click: menuActions["setup-verification"],
      },
      { type: "separator" },
      { label: "Model Settings…", click: showModelSettings },
      ...desktopExtensionsMenu(
        { dialog, ipcMain },
        window,
        activeWorkbench,
        () =>
          source === demo
            ? "demo-project"
            : `${basename(source) || source}\nFolder: ${source}`,
        (items) => Menu.buildFromTemplate(items).popup({ window }),
      ),
      { type: "separator" },
      { role: "close" },
    ],
  };
  // Linux and Windows draw the menu inside the window, where the native
  // styling clashes with the app; those platforms use the in-app menu bar
  // instead. macOS keeps the system menu bar, which every app shares.
  if (process.platform === "darwin")
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: "appMenu" },
        projectMenu,
        {
          label: "Edit",
          submenu: [
            {
              label: "Undo",
              accelerator: "CmdOrCtrl+Z",
              click: (_item, focused) => {
                if (focused === window)
                  window.webContents.send(IDE_EDIT_CHANNEL, "undo");
                else if (focused)
                  BrowserWindow.fromId(focused.id)?.webContents.undo();
              },
            },
            {
              label: "Redo",
              accelerator: "Shift+Cmd+Z",
              click: (_item, focused) => {
                if (focused === window)
                  window.webContents.send(IDE_EDIT_CHANNEL, "redo");
                else if (focused)
                  BrowserWindow.fromId(focused.id)?.webContents.redo();
              },
            },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ],
        },
        {
          role: "help",
          submenu: [
            {
              label: "Replay intro",
              click: menuActions["replay-intro"],
            },
            {
              label: "Explore sample run",
              click: () => window.webContents.send(HELP_SAMPLE),
            },
          ],
        },
      ]),
    );

  return {
    isChanging: () => changing || closing,
    ideContext() {
      if (changing || closing || source === demo) return undefined;
      return { root: source, signal: chatLifetime.signal };
    },
    chatContext() {
      if (changing || closing) throw new Error("Workspace changing");
      const activeProvider = resolveActiveChatProvider(
        providerKeys,
        customProviders,
        activeChatProviderId,
      );
      const configuredProviders: Array<{ id: string; label: string }> = [
        ...DESKTOP_PROVIDERS.filter((item) =>
          Boolean(providerKeys[item.id]),
        ).map((item) => ({ id: item.id, label: item.label })),
        ...customProviders
          .filter((item) => Boolean(providerKeys[item.id]))
          .map((item) => ({ id: item.id, label: item.label })),
      ];
      return {
        workspace: source,
        key: activeProvider?.key,
        privateValues: Object.values(providerKeys).filter(
          (key): key is string => !!key,
        ),
        provider: activeProvider,
        configuredProviders,
        signal: chatLifetime.signal,
        settings: showModelSettings,
      };
    },
    resolve() {
      return (
        activeWorkbench()?.connection() ??
        Promise.resolve({
          ok: false as const,
          reason: "The local workbench is switching projects. Try again.",
        })
      );
    },
    async close() {
      closing = true;
      chatLifetime.abort();
      await workbench?.stop();
    },
  };
}
