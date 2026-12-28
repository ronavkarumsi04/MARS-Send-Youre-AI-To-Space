import {
  CURATED_FOLDER_ICONS,
  type SessionFolder,
  SessionFolderIconSchema,
  SessionSkillIdsSchema,
  type Task,
} from "@mars/contracts";
import { LIMITS, type ProjectionEvent, projectTranscript } from "@mars/ui-core";
import type { CardDraft } from "../gen-ui/components";
import { StreamRenderer } from "../gen-ui/StreamRenderer";
import {
  describeAction,
  type Interaction,
  useGenUIActions,
} from "../gen-ui/useGenUIActions";
import { CATALOG } from "../runtime/extension-catalog";
import type { AccountApi } from "../shared/accounts";
import type {
  AssistantApi,
  AssistantProviderInfo,
  AssistantResult,
  AssistantSession,
} from "../shared/assistant";
import { desktopBuild, desktopVersion } from "../shared/build-info";
import { CHAT_CONSENT_LABEL, CHAT_MODEL_ID } from "../shared/chat-model";
import type { ClipboardApi } from "../shared/clipboard";
import {
  type CloudApi,
  type CloudRequest,
  type CloudState,
  providerLabels,
} from "../shared/cloud";
import type { IdeApi } from "../shared/ide";
import type { MenuAction, MenuApi } from "../shared/menu";
import type {
  DescribeResult,
  InspectResult,
  ParamsFor,
  ResultFor,
  ShellBridge,
} from "../shared/methods";
import type { PatchHandoffApi } from "../shared/patch-handoff";
import type { PilotDiagnosticsApi } from "../shared/pilot-diagnostics";
import type { TeamChatBridgeApi } from "../shared/team-chat";
import type { WelcomeApi } from "../shared/welcome";
import { type ArtifactView, loadTaskArtifact } from "./artifact-data";
import {
  type ArtifactMode,
  type ChatArtifact,
  chatArtifact,
  renderArtifactCard,
  renderArtifactWorkspace,
  renderTaskArtifact,
} from "./artifact-view";
import { showChangePicker } from "./change-picker";
import { showChatComparison } from "./chat-comparison";
import { desktopPolling, POLL_MS, sameData } from "./desktop-refresh";
import {
  type Bot,
  botDashboard,
  botOwner,
  containsModelKey,
  DARK_SCHEME,
  DESKTOP_STORAGE,
  type DesktopData,
  defaultDesktopData,
  desktopTheme,
  type LocalSession,
  parseDesktopData,
  scopedTasks,
  serializeDesktopData,
  taskPrompt,
} from "./desktop-store";
import type { ShellDocument, ShellElement } from "./dom";
import type { ExtensionItem, ExtensionsApi } from "./extensions-view";
import { folderIcon } from "./folder-icons";
import { createIdeController } from "./ide-controller";
import { type KnowledgeViewState, renderKnowledge } from "./knowledge-view";
import {
  completionSummary,
  type PatchReview,
  reviewPatch,
} from "./patch-review";
import { renderPatchReview } from "./patch-review-view";
import { renderPilotDiagnostics } from "./pilot-diagnostics-view";
import { renderProjectProgress } from "./project-progress-view";
import { teamAgentsFromContext } from "./reference-composer";
import { renderSample } from "./sample-view";
import { createTeamChatController } from "./team-chat-controller";
import { renderTeamChatPane } from "./team-chat-view";
import { renderTranscript } from "./transcript";
import { verifyArtifact } from "./verify";
import { mountWelcomeIntro } from "./welcome-intro";

type Page =
  | "home"
  | "bots"
  | "dashboard"
  | "sessions"
  | "editor"
  | "knowledge"
  | "team"
  | "sample"
  | "needs"
  | "mods"
  | "settings"
  | "customize"
  | "profile"
  | "help";
export type DesktopHost = {
  document: Document;
  marsWorkbench?: ShellBridge;
  marsAssistant?: AssistantApi;
  marsClipboard?: ClipboardApi;
  marsExtensions?: ExtensionsApi;
  marsIde?: IdeApi;
  marsMenu?: MenuApi;
  marsAccount?: AccountApi;
  marsCloud?: CloudApi;
  marsWelcome?: WelcomeApi;
  marsTeamChat?: TeamChatBridgeApi;
  marsPatchHandoff?: PatchHandoffApi;
  marsPilotDiagnostics?: PilotDiagnosticsApi;
  localStorage?: Pick<Storage, "getItem" | "setItem">;
  matchMedia?: (query: string) => MediaQueryList;
  addEventListener(
    type: string,
    callback: () => void,
    options?: { once: boolean },
  ): void;
};
type Child = Node | string | null | undefined | false;
const MAX_EVENT_PAGES = 100;
const MAX_EVENT_PAYLOADS = 300;
const MAX_ACTIVITY_BYTES = 512 * 1024;
// Base64 expansion plus padding for independently encoded payloads.
const MAX_INLINE_CHARS =
  Math.ceil(MAX_ACTIVITY_BYTES / 3) * 4 + 4 * MAX_EVENT_PAYLOADS;
const paths: Record<string, string> = {
  home: "⌂",
  bots: "▦",
  dashboard: "◈",
  sessions: "☷",
  editor: "‹›",
  knowledge: "◎",
  team: "☏",
  sample: "▤",
  needs: "✓",
  mods: "◇",
  settings: "⚙",
  customize: "☷",
  help: "?",
  plus: "+",
  search: "⌕",
  send: "↑",
  chevron: "⌄",
  close: "×",
  split: "◫",
  back: "‹",
};

export function createDesktopUI(host: DesktopHost) {
  const doc = host.document;
  const root = doc.getElementById("app");
  if (!root) return;
  let data: DesktopData;
  let storageAvailable = true;
  try {
    data = parseDesktopData(
      host.localStorage?.getItem(DESKTOP_STORAGE) ?? null,
    );
  } catch {
    data = defaultDesktopData();
    storageAvailable = false;
  }
  const scheme = host.matchMedia?.(DARK_SCHEME);
  const applyTheme = () =>
    doc.documentElement.setAttribute(
      "data-theme",
      desktopTheme(data, scheme?.matches),
    );
  scheme?.addEventListener("change", applyTheme);
  let page: Page = "home";
  let pilotDiagnostics: ShellElement | undefined;
  let botId = "mars";
  let selectedBotId: string | undefined;
  let folders: SessionFolder[] = [];
  let foldersReady = false;
  let dashboardBot = "";
  let dashboardStatus = "";
  let dashboardSearch = "";
  let draggedFolder: string | undefined;
  let sessionId: string | undefined;
  let draft = "";
  const composerDrafts = new Map<string, string>();
  let search = "";
  let mode: "task" | "chat" = "task";
  let configured = false;
  let configuredProviders: Array<{ id: string; label: string }> = [];
  let activeProvider: AssistantProviderInfo | undefined;
  let description: DescribeResult | undefined;
  let tasks: Task[] = [];
  let chats: AssistantSession[] = [];
  let chatWorkspace: string | undefined;
  let extensions: ExtensionItem[] = [];
  let busy = false;
  let notice = "";
  let sidebarOpen = true;
  let profileOpen = false;
  let accountName: string | null | undefined;
  const accounts = host.marsAccount;
  let cloud: CloudState | undefined;
  let browserSignIn = false;
  let syncing = false;
  let lastSync = 0;
  async function cloudAction(request: CloudRequest, background = false) {
    if (!host.marsCloud || !accountName || syncing) return;
    syncing = true;
    if (request.action === "oauth") browserSignIn = true;
    if (
      browserSignIn ||
      request.action === "deleteHistory" ||
      request.action === "resume"
    )
      render();
    const previous = cloud;
    try {
      cloud = await host.marsCloud.request(request);
      if (request.action === "status" && cloud?.phase === "connected") {
        cloud = await host.marsCloud.request({ action: "sync" });
      }
      if (cloud?.phase === "connected") lastSync = Date.now();
      if (cloud?.forks?.length) {
        closeComparison();
        chatRevision++;
        for (const { from, to } of cloud.forks) {
          const local = data.sessions.find((s) => s.id === from);
          if (local) {
            local.id = to;
            local.title = ("Offline copy · " + local.title).slice(0, 100);
          }
          if (sessionId === from) {
            sessionId = to;
            chatConsent = false;
            chatCards.clear();
          }
        }
        save();
      }
    } catch {
      cloud = { phase: "unavailable", message: "Could not reach cloud sync." };
    } finally {
      browserSignIn = false;
      syncing = false;
    }
    if (disposed) return;
    if (
      !background ||
      page === "profile" ||
      (page === "sessions" &&
        JSON.stringify(previous?.tasks) !== JSON.stringify(cloud?.tasks))
    )
      render();
    if (cloud?.phase === "connected") void refresh();
  }

  async function accountAction(action: keyof AccountApi) {
    if (!accounts) return;
    try {
      if (action === "signOut") {
        await accounts.signOut();
        return;
      }
      accountName = await accounts[action]();
      if (accountName) void cloudAction({ action: "status" });
      if (action === "enroll" && accountName)
        notice = "Account created. Use your password next time you open MARS.";
    } catch {
      notice = "Could not open local account settings.";
    }
    render();
  }
  function accountButton(style: string) {
    if (!accounts || accountName === undefined) return null;
    return button(
      accountName ? "Sign out" : "Create account",
      () => void accountAction(accountName ? "signOut" : "enroll"),
      style,
    );
  }
  let menuOpen = "";
  let extensionMenuOpen = false;
  let inspectorOpen = false;
  let selectedCheckIds: string[] = [];
  let detailTab: "overview" | "changes" | "checks" = "overview";
  let review: (PatchReview & { answer: string | null }) | null | undefined;
  let detailError = "";
  let taskArtifacts: ArtifactView[] = [];
  let workbenchAvailable = false;
  let events: ProjectionEvent[] = [];
  let eventCount = 0;
  let moreEvents = false;
  const payloadCache = new Map<string, unknown>();
  let steerDraft = "";
  let detailGeneration = 0;
  let disposed = false;
  let refreshing = false;
  let initialLoad = true;
  let workspaceGeneration = 0;
  let connectedScope: string | undefined;
  let detailsNeedRefresh = false;
  let modelChoice: "default" | "paid" | "saved" = "default";
  let paidModelId = "";
  let paidModelConsent = false;
  let paidConsentTerms: string | undefined;
  const approvals = { read: true, write: false, execute: false };
  const native = Boolean(host.marsWorkbench);
  let chatConsent = false;
  let chatRevision = 0;
  const chatCards = new Map<string, CardDraft>();
  let artifactPane:
    | { id: string; opener: string; mode: ArtifactMode }
    | undefined;
  let pendingChat:
    | {
        id: string;
        turnId: string;
        prompt: string;
        view: StreamRenderer;
        buffered: string;
      }
    | undefined;
  let chatFrame: number | undefined;
  const shellDoc = doc as unknown as ShellDocument;
  const workbenchNavigation = {
    findTask: (id: string) => tasks.find((task) => task.task_id === id),
    openTask: (id: string) => {
      if (busy || !workbenchNavigation.findTask(id)) return;
      inspectorOpen = true;
      openSession(
        data.sessions.find(
          (s) => s.taskId === id && s.workspace === workspaceKey(),
        )?.id ?? id,
      );
    },
  };
  const team = createTeamChatController(
    host.marsTeamChat,
    root as unknown as ShellElement,
    render,
    () => navigate("home"),
    { deliveryPollIntervalMs: 2_000 },
  );
  const ide = host.marsIde && createIdeController(shellDoc, host.marsIde);
  const knowledge: KnowledgeViewState = { query: "", kind: "all" };
  let contextTask: InspectResult | undefined;
  let contextError = "";
  let contextGeneration = 0;
  const intro =
    host.marsWelcome &&
    mountWelcomeIntro(host.marsWelcome, doc, () => navigate("sample"));

  function clearContext() {
    contextGeneration++;
    contextTask = undefined;
    contextError = "";
    delete knowledge.pendingTaskId;
    delete knowledge.selectedId;
  }
  async function inspectContext(id: string) {
    const bridge = host.marsWorkbench;
    clearContext();
    if (!bridge || !tasks.some((t) => t.task_id === id)) {
      render();
      return;
    }
    const generation = contextGeneration;
    knowledge.pendingTaskId = id;
    render();
    try {
      const params = { task_id: id };
      const projected = await bridge["tasks.inspect"]({
        ...params,
        include_context_map: true,
      });
      const result =
        !projected.ok && projected.error.kind === "protocol"
          ? await bridge["tasks.inspect"](params)
          : projected;
      if (generation === contextGeneration) {
        if (result.ok) contextTask = result.result;
        else
          contextError =
            "Could not load this session’s knowledge. Try refreshing.";
      }
    } catch {
      if (generation === contextGeneration)
        contextError =
          "Could not load this session’s knowledge. Try refreshing.";
    } finally {
      if (!disposed && generation === contextGeneration) {
        delete knowledge.pendingTaskId;
        if (page === "knowledge" || page === "team") render();
      }
    }
  }

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Record<string, string> = {},
    ...children: Child[]
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs))
      node.setAttribute(key, value);
    for (const child of children)
      if (child !== null && child !== undefined && child !== false)
        node.append(child);
    return node;
  }
  function icon(name: string) {
    const textIcon = name === "dashboard" || name === "↑" || name === "↓";
    return el(
      "span",
      {
        class: textIcon ? "text-icon" : `icon icon-${name}`,
        "aria-hidden": "true",
      },
      paths[name] ?? name,
    );
  }
  function button(
    label: string,
    action: () => void,
    className = "button",
    glyph?: string,
    disabled = false,
  ) {
    const b = el(
      "button",
      { type: "button", class: className },
      glyph ? icon(glyph) : null,
      label,
    );
    b.disabled = disabled;
    b.addEventListener("click", action);
    return b;
  }
  function iconButton(
    label: string,
    glyph: string,
    action: () => void,
    extra = "",
  ) {
    const b = button("", action, `icon-button ${extra}`, glyph);
    b.setAttribute("aria-label", label);
    b.title = label;
    return b;
  }
  function badge(b: Bot, large = false) {
    return el(
      "span",
      {
        class: `bot-avatar ${b.color}${large ? " large" : ""}`,
        "aria-hidden": "true",
      },
      el("span", { class: "bot-eyes" }),
    );
  }
  function save() {
    try {
      host.localStorage?.setItem(DESKTOP_STORAGE, serializeDesktopData(data));
    } catch {
      storageAvailable = false;
    }
  }
  function activeBot() {
    return (
      data.bots.find((b) => b.id === botId) ??
      data.bots[0] ?? {
        id: "mars",
        name: "MARS",
        description: "",
        instructions: "",
        color: "blue" as const,
      }
    );
  }
  function localSession() {
    return data.sessions.find((s) => s.id === sessionId);
  }
  function workspaceKey() {
    return description ? JSON.stringify(description.scope) : undefined;
  }
  function task() {
    const id = localSession()?.taskId ?? sessionId;
    return tasks.find((t) => t.task_id === id);
  }
  function contextTarget() {
    return task() ?? (page === "team" && sessionId ? undefined : tasks[0]);
  }
  function teamPane() {
    const id = contextTarget()?.task_id;
    const agents = teamAgentsFromContext(
      id && contextTask?.task_id === id ? contextTask : undefined,
    );
    return renderTeamChatPane(shellDoc, {
      ...team.view(agents),
      ...(id && !knowledge.pendingTaskId
        ? { onRefreshAgents: () => void inspectContext(id) }
        : {}),
    }) as unknown as HTMLElement;
  }
  function chat() {
    return chats.find((c) => c.id === sessionId);
  }
  function stash() {
    const s = localSession();
    if (s) {
      s.draft = draft;
      save();
    } else if (sessionId === undefined && page === "home" && draft) {
      // The live new-session composer has no local session yet; keep its draft
      // per bot. Entries are consumed when restored, so they never go stale.
      composerDrafts.set(botId, draft);
    }
  }
  function navigate(next: Page) {
    if (busy) return;
    if (page === "team" && next !== "team") team.close();
    stash();
    if (next !== page) artifactPane = undefined;
    page = next;
    // Team follows the current session, not a previous Knowledge selection.
    if (next === "team") clearContext();
    profileOpen = false;
    search = "";
    render();
    if (next === "editor") void ide?.load();
    if (next === "team") void team.open();
    if ((next === "knowledge" || next === "team") && !contextTask) {
      const selected = contextTarget();
      if (selected) void inspectContext(selected.task_id);
    }
  }
  function resetActivity() {
    detailGeneration++;
    review = undefined;
    detailError = "";
    taskArtifacts = [];
    artifactPane = undefined;
    events = [];
    eventCount = 0;
    moreEvents = false;
    payloadCache.clear();
  }
  function newSession(id = "mars") {
    if (busy) return;
    if (page === "team") team.close();
    stash();
    botId = id;
    selectedBotId = undefined;
    sessionId = undefined;
    const stashed = composerDrafts.get(id);
    composerDrafts.delete(id);
    draft = stashed ?? "";
    resetActivity();
    modelChoice = "default";
    paidModelConsent = false;
    steerDraft = "";
    page = "home";
    notice = "";
    selectedCheckIds = [];
    approvals.write = false;
    approvals.execute = false;
    chatConsent = false;
    chatCards.clear();
    render();
  }
  function openSession(id: string, tab: typeof detailTab = "overview") {
    if (busy) return;
    if (page === "team") team.close();
    stash();
    const changed = sessionId !== id;
    sessionId = id;
    const s = localSession();
    const owned = task();
    const previousScope = selectedBotId;
    selectedBotId = owned ? botOwner(owned) : undefined;
    botId = selectedBotId ?? s?.botId ?? "mars";
    mode = chat() ? "chat" : (s?.mode ?? "task");
    draft = s?.draft ?? "";
    page = "home";
    notice = "";
    detailTab = tab;
    resetActivity();
    const requestedPaid =
      owned?.status === "pending" &&
      description?.paid_models?.find(
        (model) => model.model_id === owned.requested_model_id,
      );
    modelChoice = requestedPaid
      ? "paid"
      : owned?.status === "pending" && owned.requested_model_id
        ? "saved"
        : "default";
    if (requestedPaid) paidModelId = requestedPaid.model_id;
    paidModelConsent = false;
    steerDraft = "";
    approvals.write = false;
    approvals.execute = false;
    chatConsent = false;
    if (changed) chatCards.clear();
    render();
    if (previousScope !== selectedBotId) void refresh();
    void loadDetails();
  }
  function selectBot(id: string) {
    if (busy) return;
    stash();
    selectedBotId = id;
    sessionId = undefined;
    draft = "";
    search = "";
    notice = "";
    page = "sessions";
    render();
    void refresh();
  }
  function personalSessions() {
    if (busy) return;
    selectedBotId = undefined;
    navigate("sessions");
  }
  function sessionTitle(t: Task) {
    return t.title ?? t.request.slice(0, 80);
  }
  function currentSessions() {
    if (selectedBotId !== undefined)
      return scopedTasks(tasks, selectedBotId)
        .map((t) => ({
          id: t.task_id,
          title: sessionTitle(t),
          status: t.status,
          bot: selectedBotId,
          time: Date.parse(t.updated_at ?? "") || 0,
        }))
        .sort((a, b) => b.time - a.time)
        .filter((s) => s.title.toLowerCase().includes(search.toLowerCase()));
    const map = new Map<
      string,
      { id: string; title: string; status: string; bot: string; time: number }
    >();
    for (const s of data.sessions) {
      if (
        s.taskId &&
        tasks.some((t) => t.task_id === s.taskId && t.created_by_kind === "bot")
      )
        continue;
      if (native && s.workspace && s.workspace !== workspaceKey()) continue;
      if (native && s.taskId && !tasks.some((t) => t.task_id === s.taskId))
        continue;
      map.set(s.id, {
        id: s.id,
        title: s.title,
        status: s.taskId
          ? (tasks.find((t) => t.task_id === s.taskId)?.status ?? "saved")
          : "draft",
        bot: s.botId,
        time: s.updatedAt,
      });
    }
    for (const t of scopedTasks(tasks))
      if (!data.sessions.some((s) => s.taskId === t.task_id))
        map.set(t.task_id, {
          id: t.task_id,
          title: sessionTitle(t),
          status: t.status,
          bot: "mars",
          time: 0,
        });
    for (const c of chats)
      map.set(c.id, {
        id: c.id,
        title: data.sessions.find((s) => s.id === c.id)?.title ?? c.title,
        status: "chat",
        bot: data.sessions.find((s) => s.id === c.id)?.botId ?? "mars",
        time: data.sessions.find((s) => s.id === c.id)?.updatedAt ?? 0,
      });
    return [...map.values()]
      .sort((a, b) => b.time - a.time)
      .filter((s) => s.title.toLowerCase().includes(search.toLowerCase()));
  }
  function applyChatHistory(r: Extract<AssistantResult, { ok: true }>) {
    configured = r.configured;
    configuredProviders = r.configuredProviders ?? [];
    if (activeProvider?.id !== r.activeProvider?.id) chatConsent = false;
    activeProvider = r.activeProvider;
    if (
      doc.querySelector("dialog.chat-comparison[open]") &&
      (chatWorkspace !== r.workspace || !sameData(chats, r.sessions))
    ) {
      closeComparison();
      chatConsent = false;
      chatCards.clear();
      notice =
        "Chat history changed. Compare the updated chats before opening.";
    }
    chats = r.sessions;
    chatWorkspace = r.workspace;
  }
  async function openComparedChat(id: string, dialog: HTMLDialogElement) {
    // An ID can survive a history replacement between polling ticks.
    const revision = ++chatRevision;
    const result = await host.marsAssistant
      ?.request({ action: "load" })
      .catch(() => undefined);
    if (!dialog.open || disposed || revision !== chatRevision) return;
    if (!result?.ok) {
      dialog.close();
      notice = "Could not verify chat history. Try comparing again.";
      render();
      return;
    }
    applyChatHistory(result);
    if (!dialog.open) {
      render();
      return;
    }
    dialog.close();
    openSession(id);
  }
  function refreshState() {
    return [
      description,
      tasks,
      folders,
      foldersReady,
      notice,
      configured,
      configuredProviders,
      activeProvider,
      chatWorkspace,
      chats,
    ];
  }
  async function refresh() {
    if (refreshing || disposed) return;
    refreshing = true;
    const generation = workspaceGeneration;
    const wasAvailable = workbenchAvailable;
    const hadTasks = tasks.length > 0;
    const before = refreshState();
    let failed = false;
    try {
      const bridge = host.marsWorkbench;
      if (bridge) {
        const [d, t, f] = await Promise.all([
          bridge["workbench.describe"]({
            include_paid_models: true,
            include_git_handoff: true,
            include_combine: true,
          }).then(async (result) => {
            if (result.ok) return result;
            const handoff = await bridge["workbench.describe"]({
              include_paid_models: true,
              include_git_handoff: true,
            });
            if (handoff.ok) return handoff;
            const pricing = await bridge["workbench.describe"]({
              include_paid_models: true,
            });
            return pricing.ok ? pricing : bridge["workbench.describe"]({});
          }),
          bridge["tasks.list"]({ include_session_metadata: true }).then(
            (result) =>
              !result.ok &&
              (result.error.kind === "protocol" ||
                result.error.kind === "unavailable")
                ? bridge["tasks.list"]({})
                : result,
          ),
          bridge["folders.list"]?.({}).catch(() => undefined),
        ]);
        if (disposed || generation !== workspaceGeneration) return;
        workbenchAvailable = d.ok && t.ok;
        if (d.ok) {
          const scope = JSON.stringify(d.result.scope);
          // Key/model updates reconnect the same project: keep its in-progress prompt.
          // Only an actual scope change may clear a selected session or unsaved draft.
          if (connectedScope && connectedScope !== scope) {
            closeComparison();
            chats = [];
            chatWorkspace = undefined;
            sessionId = undefined;
            draft = "";
            mode = "task";
            selectedCheckIds = [];
            modelChoice = "default";
            paidModelConsent = false;
            resetActivity();
            clearContext();
            folders = [];
            tasks = [];
          }
          connectedScope = scope;
          description = d.result;
        }
        if (t.ok) {
          const previous = task();
          tasks = t.result;
          const current = task();
          // A short run can start and finish between polls or while hidden.
          if (
            current &&
            (current.status === "running" ||
              previous?.status !== current.status ||
              previous.revision !== current.revision)
          )
            detailsNeedRefresh = true;
        }
        foldersReady = f?.ok === true;
        if (f?.ok) folders = f.result;
        if (!d.ok) notice = d.error.message;
        else if (!t.ok) notice = t.error.message;
      }
      if (host.marsAssistant && !busy) {
        const revision = chatRevision;
        const r = await host.marsAssistant.request({ action: "load" });
        if (
          disposed ||
          generation !== workspaceGeneration ||
          revision !== chatRevision
        )
          return;
        if (r.ok) applyChatHistory(r);
        else {
          failed = true;
          if (initialLoad) notice = r.error;
        }
      }
    } catch {
      failed = true;
      if (generation === workspaceGeneration) workbenchAvailable = false;
      if (initialLoad)
        notice =
          "The local workbench is not ready. You can still save drafts and set up your bots.";
    } finally {
      refreshing = false;
      if (generation !== workspaceGeneration) {
        if (!disposed) void refresh();
      } else {
        const needsContext = page === "knowledge" || page === "team";
        const contextId = knowledge.pendingTaskId ?? contextTask?.task_id;
        if (
          !workbenchAvailable ||
          (contextId && !tasks.some((t) => t.task_id === contextId))
        ) {
          if (contextId) clearContext();
        }
        if (
          needsContext &&
          workbenchAvailable &&
          !knowledge.pendingTaskId &&
          !contextTask &&
          !contextError
        ) {
          const selected = contextTarget();
          if (selected && (!wasAvailable || !hadTasks || contextId))
            void inspectContext(selected.task_id);
        }
        const changed =
          wasAvailable !== workbenchAvailable ||
          !sameData(before, refreshState());
        polling.finished(
          initialLoad ||
            changed ||
            failed ||
            !workbenchAvailable ||
            tasks.some((t) => t.status === "running"),
        );
        const wasInitial = initialLoad;
        initialLoad = false;
        if (
          !disposed &&
          (wasInitial || changed) &&
          !["profile", "customize", "mods", "bots", "help", "editor"].includes(
            page,
          )
        )
          render();
        if (!disposed && detailsNeedRefresh && (!sessionId || task())) {
          detailsNeedRefresh = false;
          void loadDetails();
        }
      }
    }
  }
  async function finalAnswer(t: Task, bridge: ShellBridge) {
    if (t.status !== "completed") return null;
    const artifact = t.artifacts.findLast(
      (ref) => ref.media_type === "text/plain",
    );
    if (!artifact || artifact.byte_length > 512 * 1024) return null;
    const data = await bridge["tasks.artifact"]({
      task_id: t.task_id,
      artifact,
    });
    if (
      !data.ok ||
      !(await verifyArtifact(artifact, data.result, globalThis.crypto.subtle))
    )
      return null;
    const bytes = Uint8Array.from(atob(data.result.data_base64), (c) =>
      c.charCodeAt(0),
    );
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.trim() ? text : null;
  }
  async function loadDetails() {
    const t = task();
    const generation = ++detailGeneration;
    if (!t || !host.marsWorkbench) return;
    const id = t.task_id;
    review = null;
    detailError = "";
    if (inspectorOpen && detailTab !== "overview") render();
    try {
      const bridge = host.marsWorkbench;
      if (inspectorOpen && detailTab === "overview")
        void loadVisibleTaskArtifacts();
      const [answer, v, d] = await Promise.all([
        finalAnswer(t, bridge).catch(() => null),
        bridge["tasks.verification"]({ task_id: id, include_check_logs: true }),
        bridge["tasks.diff"]({ task_id: id }),
      ]);
      if (disposed || generation !== detailGeneration || task()?.task_id !== id)
        return;
      const next = await reviewPatch(
        t,
        d.ok ? d.result : undefined,
        v.ok ? v.result : undefined,
      );
      if (disposed || generation !== detailGeneration || task()?.task_id !== id)
        return;
      review = { ...next, answer };
      detailError = !v.ok ? v.error.message : !d.ok ? d.error.message : "";
      if (inspectorOpen && detailTab !== "overview") render();
      const rows = events.map((row) => row.event);
      const inline = new Map<string, string>();
      let inlineBytes = 0;
      let includePayloads = true;
      const seen = new Set(rows.map((event) => event.event_id));
      let count = eventCount;
      let after = rows.at(-1)?.event_id;
      let incomplete = true;
      // Advance the host cursor rather than repeatedly requesting its first page.
      // Bound each refresh; long histories continue from the last cursor next time.
      for (let page = 0; page < MAX_EVENT_PAGES; page++) {
        const params = {
          task_id: id,
          ...(after ? { after_event_id: after } : {}),
        };
        let result = await bridge["tasks.events"]({
          ...params,
          ...(includePayloads ? { include_payloads: true } : {}),
        });
        if (
          !result.ok &&
          !disposed &&
          generation === detailGeneration &&
          task()?.task_id === id &&
          includePayloads &&
          (result.error.kind === "protocol" ||
            result.error.kind === "unavailable")
        ) {
          includePayloads = false;
          result = await bridge["tasks.events"](params);
        }
        if (
          disposed ||
          generation !== detailGeneration ||
          task()?.task_id !== id
        )
          return;
        if (!result.ok) {
          detailError = result.error.message;
          break;
        }
        const next = result.result.at(-1)?.event_id;
        if (!next) {
          incomplete = false;
          break;
        }
        if (seen.has(next)) break;
        for (const { inline_payload, ...event } of result.result) {
          if (seen.has(event.event_id)) continue;
          seen.add(event.event_id);
          if (inline_payload) {
            inline.set(event.event_id, inline_payload.data_base64);
            inlineBytes += inline_payload.data_base64.length;
            while (
              inlineBytes > MAX_INLINE_CHARS ||
              inline.size > MAX_EVENT_PAYLOADS
            ) {
              const oldest = inline.keys().next().value;
              if (oldest === undefined) break;
              inlineBytes -= inline.get(oldest)?.length ?? 0;
              inline.delete(oldest);
            }
          }
          rows.push(event);
          count++;
        }
        if (rows.length > LIMITS.payloadTail)
          rows.splice(0, rows.length - LIMITS.payloadTail);
        after = next;
      }
      {
        let totalBytes = 0;
        const hydrated: ProjectionEvent[] = [];
        const activePayloads = new Set<string>();
        // Reserve the bounded payload budget for the newest activity first.
        for (const event of rows.reverse()) {
          if (
            hydrated.length >= MAX_EVENT_PAYLOADS ||
            event.payload.byte_length > 128 * 1024 ||
            totalBytes + event.payload.byte_length > MAX_ACTIVITY_BYTES
          ) {
            hydrated.push({ event });
            continue;
          }
          totalBytes += event.payload.byte_length;
          const ref = event.payload;
          const key = JSON.stringify([
            id,
            ref.artifact_id,
            ref.sha256,
            ref.byte_length,
            ref.media_type,
          ]);
          activePayloads.add(key);
          if (payloadCache.has(key)) {
            hydrated.push({ event, payload: payloadCache.get(key) });
            continue;
          }
          try {
            if (
              disposed ||
              generation !== detailGeneration ||
              task()?.task_id !== id
            )
              return;
            const encoded = inline.get(event.event_id);
            const payload =
              encoded !== undefined
                ? {
                    ok: true as const,
                    result: {
                      data_base64: encoded,
                      media_type: ref.media_type,
                    },
                  }
                : await bridge["tasks.artifact"]({
                    task_id: id,
                    artifact: event.payload,
                  });
            if (
              payload.ok &&
              (await verifyArtifact(
                event.payload,
                payload.result,
                globalThis.crypto.subtle,
              ))
            ) {
              const bytes = Uint8Array.from(
                atob(payload.result.data_base64),
                (c) => c.charCodeAt(0),
              );
              if (
                disposed ||
                generation !== detailGeneration ||
                task()?.task_id !== id
              )
                return;
              const parsed: unknown = JSON.parse(
                new TextDecoder().decode(bytes),
              );
              payloadCache.set(key, parsed);
              hydrated.push({ event, payload: parsed });
            } else hydrated.push({ event });
          } catch {
            hydrated.push({ event });
          }
        }
        if (generation !== detailGeneration || task()?.task_id !== id) return;
        for (const key of payloadCache.keys())
          if (!activePayloads.has(key)) payloadCache.delete(key);
        events = hydrated.reverse();
        eventCount = count;
        moreEvents = incomplete;
      }
    } catch {
      if (disposed || generation !== detailGeneration || task()?.task_id !== id)
        return;
      review = undefined;
      detailError = "Could not load session details. Try refreshing.";
    }
    if (!disposed) render(true);
  }
  async function loadVisibleTaskArtifacts() {
    const bridge = host.marsWorkbench;
    const id = task()?.task_id;
    if (!bridge || !id) return;
    const generation = detailGeneration;
    const isCurrent = () =>
      !disposed && generation === detailGeneration && task()?.task_id === id;
    try {
      const result = await bridge["tasks.inspect"]({ task_id: id });
      if (!result.ok || !isCurrent()) return;
      const artifacts: ArtifactView[] = [];
      for (const ref of result.result.artifacts) {
        if (!isCurrent()) return;
        artifacts.push(
          await loadTaskArtifact(bridge["tasks.artifact"], id, ref),
        );
      }
      if (!isCurrent()) return;
      taskArtifacts = artifacts;
      if (inspectorOpen && detailTab === "overview") render();
    } catch {
      // Optional artifact previews do not affect the verification or activity panels.
    }
  }
  function makeLocal(): LocalSession {
    const existing = localSession();
    if (existing) return existing;
    if (data.sessions.length >= 200)
      throw new Error(
        "Your local session library is full. Remove a local copy from Sessions to make room.",
      );
    const s: LocalSession = {
      id: chat()?.id ?? globalThis.crypto.randomUUID(),
      botId,
      title: draft.trim().slice(0, 80) || "Untitled session",
      draft,
      updatedAt: Date.now(),
      mode,
    };
    const workspace = workspaceKey();
    if (workspace) s.workspace = workspace;
    data.sessions.unshift(s);
    sessionId = s.id;
    save();
    return s;
  }
  function saveDraft() {
    try {
      const s = makeLocal();
      s.draft = draft;
      s.title = draft.trim().slice(0, 80) || s.title;
      s.updatedAt = Date.now();
      save();
      notice = "Draft saved on this device.";
      render();
    } catch (error) {
      notice = error instanceof Error ? error.message : "Could not save draft.";
      render();
    }
  }
  async function configure() {
    if (!host.marsAssistant) {
      notice =
        "Model connections are available in the installed MARS desktop app. This browser preview keeps your bots, drafts, profile, and appearance on this device.";
      render();
      return;
    }
    try {
      const r = await host.marsAssistant.request({ action: "settings" });
      if (!r.ok) {
        notice = r.error;
        render();
      }
    } catch {
      notice = "Could not open model settings.";
      render();
    }
  }
  function clearPendingChat() {
    pendingChat = undefined;
    if (chatFrame !== undefined)
      doc.defaultView?.cancelAnimationFrame(chatFrame);
    chatFrame = undefined;
  }
  function beginPendingChat(id: string, prompt: string) {
    const turnId = globalThis.crypto.randomUUID();
    chatRevision++;
    pendingChat = {
      id,
      turnId,
      prompt,
      view: new StreamRenderer(shellDoc),
      buffered: "",
    };
    render();
    const pane = doc.querySelector(".conversation");
    if (pane) pane.scrollTop = pane.scrollHeight;
    return turnId;
  }
  const stopChatDeltas = host.marsAssistant?.onDelta?.(({ turnId, text }) => {
    const pending = pendingChat;
    if (!pending || pending.turnId !== turnId || disposed) return;
    pending.buffered += text;
    const flush = () => {
      chatFrame = undefined;
      if (pendingChat !== pending || !pending.buffered) return;
      const pane = doc.querySelector(".conversation");
      const follow =
        pane && pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
      pending.view.append(pending.buffered);
      pending.buffered = "";
      if (follow) pane.scrollTop = pane.scrollHeight;
    };
    const win = doc.defaultView;
    if (!win) flush();
    else if (chatFrame === undefined)
      chatFrame = win.requestAnimationFrame(flush);
  });
  async function interact(interaction: Interaction) {
    const assistant = host.marsAssistant;
    const session = chat();
    if (
      busy ||
      !configured ||
      !chatConsent ||
      !assistant ||
      !session ||
      !chatWorkspace
    )
      return;
    const generation = workspaceGeneration;
    busy = true;
    notice = "";
    const turnId = beginPendingChat(session.id, describeAction(interaction));
    try {
      const result = await assistant.request({
        action: "interact",
        workspace: chatWorkspace,
        id: session.id,
        seenMessages: session.messages.length,
        interaction,
        turnId,
        ...(activeProvider ? { providerId: activeProvider.id } : {}),
        consent: true,
      });
      if (disposed || generation !== workspaceGeneration) return;
      if (!result.ok) throw new Error(result.error);
      chats = result.sessions;
      configured = result.configured;
      configuredProviders = result.configuredProviders ?? configuredProviders;
      activeProvider = result.activeProvider ?? activeProvider;
      chatWorkspace = result.workspace;
      chatConsent = false;
    } catch (error) {
      if (disposed || generation !== workspaceGeneration) return;
      notice =
        error instanceof Error
          ? error.message
          : "Could not send the card response.";
    } finally {
      clearPendingChat();
      busy = false;
      if (!disposed) {
        render();
        void refresh();
      }
    }
  }
  async function send() {
    if (busy || !draft.trim()) return;
    const text = draft.trim();
    if (containsModelKey(taskPrompt(activeBot(), text))) {
      notice =
        "Remove the API key from your message or bot instructions. Use Settings → Model connection instead. Nothing was sent.";
      render();
      return;
    }
    if (!native) {
      saveDraft();
      notice =
        "Draft saved. Run this session in the installed desktop app to use the local workbench and your model.";
      render();
      return;
    }
    if (mode === "chat" && (!configured || !chatWorkspace)) {
      navigate("settings");
      return;
    }
    if (mode === "chat" && !chatConsent) {
      notice =
        "Approve sharing this conversation and paid Chat usage before sending.";
      render();
      return;
    }
    const generation = workspaceGeneration;
    busy = true;
    notice = "";
    render();
    try {
      if (mode === "task") validateModel();
      const s = makeLocal();
      if (mode === "chat" && host.marsAssistant && chatWorkspace) {
        const prompt = taskPrompt(activeBot(), text);
        if (prompt.length > 8000)
          throw new Error(
            "Your message and bot instructions together must be under 8,000 characters.",
          );
        const turnId = beginPendingChat(s.id, text);
        const r = await host.marsAssistant.request({
          action: "send",
          workspace: chatWorkspace,
          id: s.id,
          text: prompt,
          seenMessages: chat()?.messages.length ?? 0,
          turnId,
          ...(activeProvider ? { providerId: activeProvider.id } : {}),
          consent: true,
        });
        if (disposed || generation !== workspaceGeneration) return;
        if (!r.ok) throw new Error(r.error);
        chats = r.sessions;
        configured = r.configured;
        configuredProviders = r.configuredProviders ?? configuredProviders;
        activeProvider = r.activeProvider ?? activeProvider;
        chatWorkspace = r.workspace;
        draft = "";
        s.draft = "";
        chatConsent = false;
      } else if (host.marsWorkbench && description) {
        if (!s.taskId) {
          const id = `desktop-${s.id}`;
          const t: Task = {
            schema_version: 1,
            task_id: id,
            session_id: s.id,
            scope: description.scope,
            request: taskPrompt(activeBot(), text),
            acceptance_criteria: [text],
            budget: {
              max_tokens: 120000,
              max_usd: 5,
              max_duration_ms: 600000,
              max_depth: 3,
              max_concurrency: 2,
            },
            status: "pending",
            revision: 0,
            specialist_revision: null,
            artifacts: [],
          };
          const r = await host.marsWorkbench["tasks.create"]({
            task: t,
            launch_key: id,
          });
          if (disposed || generation !== workspaceGeneration) return;
          if (!r.ok) throw new Error(r.error.message);
          resetActivity();
          s.taskId = r.result.task_id;
          tasks = [r.result, ...tasks];
          s.draft = "";
          draft = "";
          save();
        }
        await startTask();
      } else
        throw new Error(
          "The workbench is still connecting. Your draft is saved; try again shortly.",
        );
      s.updatedAt = Date.now();
      save();
    } catch (error) {
      if (disposed || generation !== workspaceGeneration) return;
      notice =
        error instanceof Error
          ? error.message
          : "The session could not start. Your draft is saved.";
    } finally {
      clearPendingChat();
      busy = false;
      if (!disposed) {
        render();
        await refresh();
        void loadDetails();
      }
    }
  }
  function requiredHostChecks(execute: boolean, ids: string[]) {
    if (!execute) return [];
    if (ids.length > 32) throw new Error("Choose at most 32 host checks.");
    return ids.map((check_id) => ({ kind: "host_test" as const, check_id }));
  }
  async function startTask() {
    const t = task();
    if (!t || !host.marsWorkbench)
      throw new Error(
        "This session is not in the current project. Open its project or start a new session.",
      );
    validateModel();
    const pricing = paidPricing();
    const r = await host.marsWorkbench["tasks.start"]({
      task_id: t.task_id,
      expected_revision: t.revision,
      approvals: { ...approvals },
      ...(modelChoice === "paid" && pricing
        ? { model_id: paidModelId.trim(), approved_model_pricing: pricing }
        : modelChoice === "default" && t.requested_model_id
          ? { model_id: null }
          : {}),
      required_checks: requiredHostChecks(approvals.execute, selectedCheckIds),
    });
    if (!r.ok) throw new Error(r.error.message);
    tasks = tasks.map((old) => (old.task_id === t.task_id ? r.result : old));
    notice = "Session started in your local workbench.";
  }
  async function taskAction(
    action: "start" | "cancel" | "resume",
    reviewed?: Task,
  ) {
    if (busy || !host.marsWorkbench || !task()) return;
    if (
      reviewed &&
      (reviewed.task_id !== task()?.task_id ||
        reviewed.revision !== task()?.revision ||
        JSON.stringify(reviewed.scope) !== workspaceKey())
    )
      return;
    busy = true;
    notice = "";
    render();
    try {
      if (action === "start") await startTask();
      else {
        const t = task();
        if (!t) return;
        const r =
          action === "resume"
            ? await host.marsWorkbench["tasks.resume"]({
                task_id: t.task_id,
                expected_revision: t.revision,
                ...(reviewed ? { reviewed_interruption: true } : {}),
              })
            : await host.marsWorkbench["tasks.cancel"]({ task_id: t.task_id });
        if (!r.ok) throw new Error(r.error.message);
        notice =
          action === "resume" ? "Session resumed." : "Session cancelled.";
      }
    } catch (error) {
      notice =
        error instanceof Error ? error.message : "Session action failed.";
    } finally {
      busy = false;
      await refresh();
      void loadDetails();
    }
  }
  function field(label: string, value: string, max: number, multiline = false) {
    const input = multiline
      ? el("textarea", { rows: "5", maxlength: String(max) })
      : el("input", { type: "text", maxlength: String(max) });
    input.value = value;
    return {
      input,
      node: el("label", { class: "field" }, el("span", {}, label), input),
    };
  }
  function formSubmit(
    form: HTMLFormElement,
    label: string,
    action: () => void,
  ) {
    const b = el("button", { type: "submit", class: "button primary" }, label);
    form.append(b);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      action();
    });
  }
  function modal(
    title: string,
    body: HTMLElement,
    action: HTMLButtonElement,
    cancelLabel = "Keep local copy",
    onclose?: () => void,
  ) {
    const previousFocus = doc.activeElement;
    const overlay = el("div", { class: "modal-overlay" });
    const panel = el("section", {
      class: "modal",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": title,
    });
    const close = () => {
      onclose?.();
      overlay.remove();
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
    const cancel = button(cancelLabel, close, "button");
    panel.append(
      el(
        "header",
        { class: "modal-header" },
        el("h2", {}, title),
        iconButton("Close", "close", close),
      ),
      body,
      el("div", { class: "session-actions" }, cancel, action),
    );
    overlay.append(panel);
    doc.body.append(overlay);
    cancel.focus();
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
      if (e.key === "Tab") {
        const buttons = Array.from(
          panel.querySelectorAll<HTMLElement>(
            "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary",
          ),
        ).filter((node) => node.getClientRects().length > 0);
        const first = buttons[0],
          last = buttons.at(-1);
        if (e.shiftKey && doc.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && doc.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    });
    return close;
  }
  function botEditor(edit?: Bot) {
    if (busy) return;
    const previousFocus = doc.activeElement;
    const overlay = el("div", { class: "modal-overlay" });
    const panel = el("section", {
      class: "modal bot-editor",
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": "bot-dialog-title",
    });
    const close = () => {
      overlay.remove();
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
    panel.append(
      el(
        "header",
        { class: "modal-header" },
        el(
          "h2",
          { id: "bot-dialog-title" },
          edit ? "Edit bot" : "Create a bot",
        ),
        iconButton("Close", "close", close),
      ),
      el(
        "p",
        { class: "muted" },
        "Give your bot a role and instructions. Choose it when you start a session.",
      ),
    );
    const name = field("Name", edit?.name ?? "", 60);
    name.input.required = true;
    name.input.placeholder = "e.g. Code reviewer";
    const desc = field("Description", edit?.description ?? "", 200);
    desc.input.placeholder = "What does this bot help with?";
    const instructions = field(
      "Instructions",
      edit?.instructions ?? "",
      4000,
      true,
    );
    instructions.input.placeholder = "Tell your bot how to approach its work…";
    const color = el(
      "select",
      { "aria-label": "Bot color" },
      ...(["blue", "green", "orange", "purple"] as const).map((c) =>
        el("option", { value: c }, c[0]?.toUpperCase() + c.slice(1)),
      ),
    );
    color.value = edit?.color ?? "blue";
    if (edit?.id === "mars") {
      name.node.hidden = desc.node.hidden = instructions.node.hidden = true;
    }
    const skillStatus = el(
      "p",
      { class: "muted", role: "status" },
      "Loading skills…",
    );
    const skillFields = el("div", {}, skillStatus);
    let skillSelection: (() => string[]) | undefined;
    const generation = workspaceGeneration;
    void rpcValue(host.marsWorkbench?.["skills.list"]?.({}))
      .then((skills) => {
        if (!overlay.isConnected || generation !== workspaceGeneration) return;
        const configured = new Set(edit?.skillIds ?? []);
        const ids = availableSkillIds(skills);
        const picker = skillPicker(ids, configured);
        for (const id of configured)
          if (!picker.inputs.has(id)) picker.add(id, `${id} (unavailable)`);
        if (!picker.inputs.size)
          skillStatus.textContent = "No available skills.";
        else skillFields.replaceChildren(picker.node, skillStatus);
        if (picker.inputs.size) skillStatus.textContent = "";
        skillSelection = picker.selected;
      })
      .catch(() => {
        skillStatus.textContent =
          "The skills catalog is unavailable. Saved skills are unchanged.";
      });
    const form = el(
      "form",
      { class: "stack" },
      ...(edit?.id === "mars"
        ? []
        : [
            name.node,
            desc.node,
            instructions.node,
            el("label", { class: "field" }, el("span", {}, "Color"), color),
          ]),
      skillFields,
    );
    formSubmit(form, edit ? "Save changes" : "Create bot", () => {
      if (!name.input.value.trim()) return;
      const ids = skillSelection?.();
      const checked =
        ids === undefined ? undefined : SessionSkillIdsSchema.safeParse(ids);
      if (checked && !checked.success) {
        skillStatus.textContent = "Choose at most 32 skills.";
        return;
      }
      if (!edit && data.bots.length >= 100) {
        notice = "Your bot library is full.";
        close();
        render();
        return;
      }
      const b: Bot = {
        id: edit?.id ?? globalThis.crypto.randomUUID(),
        name: name.input.value.trim(),
        description: desc.input.value.trim(),
        instructions: instructions.input.value.trim(),
        color: color.value as Bot["color"],
        ...(checked?.success
          ? { skillIds: checked.data }
          : edit?.skillIds
            ? { skillIds: edit.skillIds }
            : {}),
      };
      data.bots = edit
        ? data.bots.map((v) => (v.id === edit.id ? b : v))
        : [...data.bots, b];
      save();
      close();
      botId = b.id;
      page = "bots";
      render();
    });
    panel.append(form);
    overlay.append(panel);
    doc.body.append(overlay);
    if (edit?.id === "mars") panel.querySelector("button")?.focus();
    else name.input.focus();
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      if (event.key === "Tab") {
        const nodes = Array.from(
          panel.querySelectorAll<HTMLElement>("button,input,textarea,select"),
        ).filter((node) => node.getClientRects().length > 0);
        const first = nodes[0],
          last = nodes.at(-1);
        if (event.shiftKey && doc.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && doc.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    });
  }
  function rail() {
    const profile = button(
      data.profile.name.slice(0, 1).toUpperCase(),
      () => {
        profileOpen = !profileOpen;
        render();
      },
      "profile-avatar",
    );
    profile.setAttribute("aria-label", "Profile menu");
    profile.setAttribute("aria-expanded", String(profileOpen));
    const nav = (id: Page, label: string, glyph: string) => {
      const b = iconButton(label, glyph, () =>
        id === "home" ? newSession() : navigate(id),
      );
      if (page === id) b.setAttribute("aria-current", "page");
      return b;
    };
    return el(
      "nav",
      { class: "rail", "aria-label": "Main navigation" },
      el(
        "div",
        { class: "desktop-brand" },
        button("M", () => newSession(), "brand-mark"),
      ),
      el(
        "div",
        { class: "rail-main" },
        nav("home", "New session", "home"),
        nav("bots", "Bots", "bots"),
        nav("dashboard", "Dashboard", "dashboard"),
        nav("needs", "Needs you", "needs"),
        nav("sessions", "Sessions", "sessions"),
        nav("mods", "Mods", "mods"),
        ide ? nav("editor", "Editor", "editor") : null,
        nav("knowledge", "Knowledge", "knowledge"),
        host.marsTeamChat ? nav("team", "Team Chat", "team") : null,
      ),
      el(
        "div",
        { class: "rail-bottom" },
        nav("customize", "Customizations", "customize"),
        nav("settings", "Settings", "settings"),
        nav("help", "Help", "help"),
        profile,
      ),
    );
  }
  function sidebar() {
    const scoped = scopedTasks(tasks, selectedBotId);
    const showSetup = !configured && selectedBotId === undefined;
    const needs =
      scoped.filter((t) => t.status === "paused" || t.status === "failed")
        .length + Number(showSetup);
    const list = currentSessions();
    const input = el("input", {
      class: "search-input",
      type: "search",
      placeholder: "Search sessions…",
      "aria-label": "Search sessions",
      "data-focus": "sidebar-search",
    });
    input.value = search;
    input.addEventListener("input", () => {
      search = input.value;
      render();
    });
    return el(
      "aside",
      {
        class: `sidebar${sidebarOpen ? "" : " collapsed"}`,
        "aria-label": "Workspace sidebar",
      },
      el(
        "header",
        { class: "sidebar-header" },
        button(
          "Personal workspace",
          () => navigate("profile"),
          "workspace-switch",
          "chevron",
        ),
        iconButton("Toggle sidebar", "split", () => {
          sidebarOpen = !sidebarOpen;
          render();
        }),
      ),
      el(
        "div",
        { class: "sidebar-scroll" },
        el(
          "div",
          { class: "section-label" },
          "Bots",
          iconButton("Create bot", "plus", () => botEditor()),
        ),
        el(
          "div",
          { class: "bot-list" },
          button(
            "My Sessions",
            personalSessions,
            `bot-row ${selectedBotId === undefined ? "active" : ""}`,
            "sessions",
          ),
          ...data.bots.map((b) => {
            const row = button(
              "",
              () => selectBot(b.id),
              `bot-row ${selectedBotId === b.id ? "active" : ""}`,
            );
            row.append(
              badge(b),
              el(
                "span",
                { class: "bot-row-copy" },
                el("strong", {}, b.name),
                el("small", {}, b.description || "Custom bot"),
              ),
            );
            return row;
          }),
        ),
        button("All bots", () => navigate("bots"), "sidebar-link"),
        el(
          "div",
          { class: "section-label spaced" },
          "Needs you",
          el("span", { class: "count" }, String(needs)),
        ),
        showSetup
          ? button(
              "Connect your model",
              () => navigate("settings"),
              "attention-row",
              "plus",
            )
          : null,
        ...scoped
          .filter((t) => t.status === "paused" || t.status === "failed")
          .slice(0, 3)
          .map((t) =>
            button(
              sessionTitle(t).slice(0, 50),
              () =>
                openSession(
                  (selectedBotId === undefined
                    ? data.sessions.find((s) => s.taskId === t.task_id)?.id
                    : undefined) ?? t.task_id,
                ),
              "sidebar-task",
              "needs",
            ),
          ),
        needs === 0
          ? el("p", { class: "sidebar-empty" }, "You’re all caught up")
          : null,
        el(
          "div",
          { class: "section-label spaced" },
          "Sessions",
          iconButton(
            selectedBotId ? "New bot session" : "New session",
            "plus",
            () => newScopedSession(),
          ),
        ),
        input,
        selectedBotId
          ? folderTree(selectedBotId, true)
          : list.length
            ? el(
                "div",
                { class: "session-list" },
                ...list.slice(0, 30).map((s) => {
                  const b = button(
                    "",
                    () => openSession(s.id),
                    `session-row ${sessionId === s.id ? "active" : ""}`,
                  );
                  b.setAttribute("data-session-id", s.id);
                  b.append(
                    el("span", { class: `status-dot ${s.status}` }),
                    el("span", {}, s.title || "Untitled session"),
                  );
                  return b;
                }),
              )
            : el(
                "div",
                { class: "sidebar-empty" },
                "Your sessions will appear here.",
              ),
      ),
      el(
        "footer",
        { class: "sidebar-footer" },
        el("span", {
          class: `status-dot ${description ? "running" : "draft"}`,
        }),
        native
          ? (description?.workspaceLabel ?? "Connecting to workbench…")
          : "Local preview",
        el("span", { class: "shortcut" }, "⌘ K"),
      ),
    );
  }
  function pageHeader(title: string, subtitle?: string, action?: HTMLElement) {
    return el(
      "header",
      { class: "page-heading" },
      el(
        "div",
        {},
        el("h1", {}, title),
        subtitle ? el("p", { class: "muted" }, subtitle) : null,
      ),
      action,
    );
  }
  function toolbar() {
    const titles: Record<Page, string> = {
      home: activeBot().name,
      bots: "Bots",
      dashboard: "Dashboard",
      sessions: "Sessions",
      editor: "Editor",
      knowledge: "Knowledge",
      team: "Team Chat",
      sample: "Recorded sample",
      needs: "Needs you",
      mods: "Mods",
      settings: "Settings",
      customize: "Customizations",
      profile: "Profile",
      help: "Help",
    };
    return el(
      "header",
      { class: "topbar" },
      el(
        "div",
        { class: "breadcrumb" },
        !sidebarOpen
          ? iconButton("Show sidebar", "split", () => {
              sidebarOpen = true;
              render();
            })
          : null,
        page === "home"
          ? badge(activeBot())
          : icon(page === "needs" ? "needs" : page),
        el("span", {}, titles[page]),
        el("span", { class: "crumb-divider" }, "/"),
        el(
          "span",
          { class: "muted crumb-title" },
          page === "home"
            ? (localSession()?.title ??
                chat()?.title ??
                (task() ? sessionTitle(task() as Task) : undefined) ??
                "New session")
            : "Personal workspace",
        ),
      ),
      el(
        "div",
        { class: "topbar-actions" },
        !native
          ? el("span", { class: "preview-label" }, "Desktop preview")
          : el("span", { class: "local-label" }, "Local workspace"),
        iconButton(
          selectedBotId ? "New bot session" : "New session",
          "plus",
          () => newScopedSession(),
        ),
        page === "home"
          ? iconButton("Toggle session details", "split", () => {
              inspectorOpen = !inspectorOpen;
              render();
              if (inspectorOpen && detailTab === "overview")
                void loadVisibleTaskArtifacts();
            })
          : null,
      ),
    );
  }
  async function installCatalogEntry(id: string, name: string) {
    if (!host.marsExtensions) return;
    try {
      const result = await host.marsExtensions.install(id);
      notice =
        result === "installed"
          ? `${name} installed.`
          : result === "cancelled"
            ? "No changes made."
            : "This add-on is not available.";
      extensions = await host.marsExtensions.list();
    } catch {
      notice = "The add-on could not be changed. Try again.";
    }
    render();
  }
  function menuBar() {
    if (!host.marsMenu) return null;
    const menu = host.marsMenu;
    const platform =
      doc.defaultView?.navigator?.platform ??
      doc.defaultView?.navigator?.userAgent ??
      "";
    const mac = /mac/i.test(platform);
    const mod = mac ? "⌘" : "Ctrl+";
    const act = (action: MenuAction) => {
      menuOpen = "";
      extensionMenuOpen = false;
      refreshMenuBar();
      void menu.act(action);
    };
    const run = (fn: () => void) => {
      menuOpen = "";
      extensionMenuOpen = false;
      refreshMenuBar();
      fn();
    };
    const option = (label: string, onPick: () => void, shortcut?: string) => {
      const b = el(
        "button",
        { type: "button", class: "menu-option", role: "menuitem" },
        el("span", {}, label),
        shortcut ? el("span", { class: "menu-shortcut" }, shortcut) : null,
      );
      // Keep keyboard focus in the edited field so Cut/Copy/Paste land there.
      b.addEventListener("mousedown", (event) => event.preventDefault());
      b.addEventListener("click", onPick);
      return b;
    };
    const separator = el("div", { class: "menu-separator", role: "separator" });
    const extensionFlyout = () => {
      const trigger = el(
        "button",
        {
          type: "button",
          class: `menu-option submenu-trigger${extensionMenuOpen ? " open" : ""}`,
          role: "menuitem",
          "aria-haspopup": "menu",
          "aria-expanded": String(extensionMenuOpen),
        },
        el("span", {}, "Add Verified Extension"),
        el("span", { class: "menu-shortcut" }, "›"),
      );
      trigger.addEventListener("mousedown", (event) => event.preventDefault());
      const placeFlyout = () => {
        const panel = doc.querySelector<HTMLElement>(".submenu-dropdown");
        const row = doc.querySelector<HTMLElement>(".submenu-trigger");
        const menu = row?.closest(".menu-dropdown")?.getBoundingClientRect();
        if (!panel || !row || !menu) return;
        const viewHeight = doc.defaultView?.innerHeight ?? 720;
        panel.style.position = "fixed";
        panel.style.left = `${menu.right - 2}px`;
        panel.style.top = `${Math.max(
          40,
          Math.min(
            row.getBoundingClientRect().top - 5,
            viewHeight - panel.offsetHeight - 8,
          ),
        )}px`;
      };
      trigger.addEventListener("click", () => {
        extensionMenuOpen = !extensionMenuOpen;
        refreshMenuBar();
        placeFlyout();
      });
      trigger.addEventListener("mouseenter", () => {
        if (!extensionMenuOpen) {
          extensionMenuOpen = true;
          refreshMenuBar();
          placeFlyout();
        }
      });
      return el(
        "div",
        { class: "menu-anchor submenu-anchor" },
        trigger,
        extensionMenuOpen
          ? el(
              "div",
              { class: "menu-dropdown submenu-dropdown", role: "menu" },
              ...CATALOG.map((entry) =>
                option(entry.name, () =>
                  run(() => void installCatalogEntry(entry.id, entry.name)),
                ),
              ),
            )
          : null,
      );
    };
    const menus: [string, string, HTMLElement[]][] = [
      [
        "project",
        "Project",
        [
          option("Open Project Folder…", () => act("open-project"), `${mod}O`),
          option("Open Demo Project", () => act("open-demo")),
          option("Open Verification Example", () =>
            act("open-verification-example"),
          ),
          option("Set Up Verification Sandbox…", () =>
            act("setup-verification"),
          ),
          separator,
          extensionFlyout(),
          option("Remove Project Extension…", () =>
            run(() => navigate("mods")),
          ),
          separator.cloneNode() as HTMLElement,
          option("Model Settings…", () => act("model-settings")),
          option("Close", () => act("close-window"), mac ? "⌘W" : ""),
        ],
      ],
      [
        "edit",
        "Edit",
        [
          option("Undo", () => act("undo"), `${mod}Z`),
          option("Redo", () => act("redo"), mac ? "⇧⌘Z" : `${mod}Y`),
          separator.cloneNode() as HTMLElement,
          option("Cut", () => act("cut"), `${mod}X`),
          option("Copy", () => act("copy"), `${mod}C`),
          option("Paste", () => act("paste"), `${mod}V`),
          option("Select All", () => act("select-all"), `${mod}A`),
        ],
      ],
      [
        "help",
        "Help",
        [
          option("Replay Intro", () => act("replay-intro")),
          option("Explore Sample Run", () => run(() => navigate("sample"))),
        ],
      ],
    ];
    return el(
      "div",
      { class: "menubar", role: "menubar" },
      ...menus.map(([id, label, entries]) => {
        const open = menuOpen === id;
        const trigger = el(
          "button",
          {
            type: "button",
            class: `menu-trigger${open ? " open" : ""}`,
            "aria-haspopup": "menu",
            "aria-expanded": String(open),
          },
          label,
        );
        trigger.addEventListener("click", () => {
          menuOpen = open ? "" : id;
          extensionMenuOpen = false;
          refreshMenuBar();
        });
        trigger.addEventListener("mouseenter", () => {
          if (menuOpen && !open) {
            menuOpen = id;
            extensionMenuOpen = false;
            refreshMenuBar();
          }
        });
        return el(
          "div",
          { class: "menu-anchor" },
          trigger,
          open
            ? el("div", { class: "menu-dropdown", role: "menu" }, ...entries)
            : null,
        );
      }),
    );
  }
  // Menu open/close rebuilds only the menubar, leaving workspace controls
  // (composer history, selection, unsaved edits) untouched.
  const refreshMenuBar = () => {
    const current = root?.querySelector(".menubar");
    const fresh = menuBar();
    if (current && fresh) current.replaceWith(fresh);
  };
  function checkbox(
    label: string,
    checked: boolean,
    onChange: (value: boolean) => void,
    disabled = false,
    focusKey?: string,
  ) {
    const input = el("input", { type: "checkbox" });
    if (focusKey) input.setAttribute("data-focus", focusKey);
    input.checked = checked;
    input.disabled = disabled;
    input.addEventListener("change", () => onChange(input.checked));
    return el("label", { class: "check-label" }, input, label);
  }
  function permissions() {
    const checks = description?.checks ?? [];
    return el(
      "div",
      { class: "permissions" },
      el("span", { class: "muted" }, "Allow for this session"),
      checkbox("Read files", approvals.read, (v) => {
        approvals.read = v;
      }),
      checkbox("Edit files", approvals.write, (v) => {
        approvals.write = v;
      }),
      checkbox(
        "Run commands",
        approvals.execute,
        (v) => {
          approvals.execute = v;
          render();
        },
        !description?.capabilities.execute,
      ),
      approvals.execute && checks.length
        ? el(
            "div",
            { class: "host-checks" },
            el("p", { class: "muted" }, "Host checks"),
            ...checks.map((c) =>
              checkbox(c.label, selectedCheckIds.includes(c.id), (v) => {
                selectedCheckIds = v
                  ? [...selectedCheckIds, c.id]
                  : selectedCheckIds.filter((id) => id !== c.id);
              }),
            ),
          )
        : null,
    );
  }
  function paidLaunchBlocked() {
    return (
      modelChoice === "paid" &&
      (!description?.policy?.allow_paid ||
        !paidModelId.trim() ||
        !paidTerms() ||
        !paidModelConsent ||
        paidConsentTerms !== paidTerms())
    );
  }
  function validateModel() {
    if (modelChoice !== "paid") return;
    if (!description?.policy?.allow_paid)
      throw new Error("Paid models are not enabled by this workbench.");
    if (!paidModelId.trim())
      throw new Error("Enter a host-configured paid model ID.");
    if (!paidTerms())
      throw new Error(
        "Input and output rates must be configured by the host before paid approval.",
      );
    if (!paidModelConsent || paidConsentTerms !== paidTerms())
      throw new Error("Approve paid model usage before starting this session.");
  }
  function paidModel() {
    return description?.paid_models?.find(
      (model) => model.model_id === paidModelId.trim(),
    );
  }
  function paidPricing() {
    const model = paidModel();
    if (
      !model ||
      model.input_per_million_usd === null ||
      model.output_per_million_usd === null
    )
      return;
    return {
      model_id: model.model_id,
      provider_id: model.provider_id,
      input_per_million_usd: model.input_per_million_usd,
      output_per_million_usd: model.output_per_million_usd,
    };
  }
  function paidTerms() {
    const pricing = paidPricing();
    if (!pricing) return;
    return JSON.stringify([
      workspaceKey(),
      pricing,
      task()?.budget.max_usd ?? 5,
    ]);
  }
  function modelControls() {
    const select = el(
      "select",
      {
        class: "mode-select",
        "aria-label": "Task model",
        "data-model-choice": "",
      },
      el("option", { value: "default" }, "Host default model"),
      task()?.requested_model_id
        ? el(
            "option",
            { value: "saved" },
            `Saved model (${task()?.requested_model_id})`,
          )
        : null,
      el(
        "option",
        {
          value: "paid",
          ...(!description?.policy?.allow_paid ? { disabled: "" } : {}),
        },
        "Host-configured paid model",
      ),
    );
    select.value = modelChoice;
    select.disabled = busy;
    select.addEventListener("change", () => {
      modelChoice =
        select.value === "paid" || select.value === "saved"
          ? select.value
          : "default";
      paidModelConsent = false;
      render();
    });
    const controls = el("div", { class: "model-launch" }, select);
    if (modelChoice === "paid") {
      const model = paidModel();
      const terms = paidTerms();
      const input = el("input", {
        type: "text",
        maxlength: "256",
        placeholder: "Host-configured paid model ID",
        "aria-label": "Paid model ID",
        "data-focus": "paid-model-id",
      });
      input.value = paidModelId;
      input.disabled = busy;
      input.addEventListener("input", () => {
        paidModelId = input.value;
        paidModelConsent = false;
        render();
      });
      controls.append(
        el("label", { class: "field" }, "Paid model ID", input),
        el(
          "p",
          { class: "muted", "data-paid-rates": "" },
          terms && model
            ? `${model.model_id} via ${model.provider_id}: input $${model.input_per_million_usd} / 1M tokens · output $${model.output_per_million_usd} / 1M tokens.`
            : "Input and output rates unavailable. Configure both rates for this model on the host before approving paid usage.",
        ),
        el(
          "p",
          { class: "muted" },
          `Approval applies only to this session, within its $${task()?.budget.max_usd ?? 5} budget.`,
        ),
        checkbox(
          "I approve paid model usage for this session",
          paidModelConsent && paidConsentTerms === terms,
          (value) => {
            paidModelConsent = value;
            paidConsentTerms = value ? terms : undefined;
            render();
          },
          busy || !terms,
        ),
      );
    }
    return controls;
  }
  function composer() {
    const input = el("textarea", {
      class: "composer-input",
      rows: "3",
      maxlength: "8000",
      placeholder: `Ask ${activeBot().name} to build, fix, or explore something…`,
      "aria-label": "Session request",
      "data-focus": "composer",
    });
    input.value = draft;
    input.disabled = busy;
    input.addEventListener("input", () => {
      draft = input.value;
      const s = localSession();
      if (s) {
        s.draft = draft;
        save();
      }
      const submit = doc.querySelector<HTMLButtonElement>("[data-send]");
      if (submit)
        submit.disabled =
          busy || !draft.trim() || (mode === "task" && paidLaunchBlocked());
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void send();
      }
    });
    const select = el(
      "select",
      { "aria-label": "Session mode", class: "mode-select" },
      el("option", { value: "task" }, "Agent session"),
      el("option", { value: "chat" }, "Chat"),
    );
    select.value = mode;
    select.disabled = busy || Boolean(chat() || localSession()?.taskId);
    select.addEventListener("change", () => {
      mode = select.value as typeof mode;
      const s = localSession();
      if (s) {
        s.mode = mode;
        save();
      }
      render();
    });
    const submit = iconButton(
      native ? "Send request" : "Save session draft",
      "send",
      () => void send(),
      "send-button",
    );
    submit.setAttribute("data-send", "true");
    submit.disabled =
      busy || !draft.trim() || (mode === "task" && paidLaunchBlocked());
    return el(
      "div",
      { class: "composer-wrap" },
      el(
        "div",
        { class: "composer" },
        input,
        el(
          "div",
          { class: "composer-bottom" },
          el(
            "div",
            { class: "composer-options" },
            select,
            button(
              configured ? "Model connected" : "Connect model",
              () => void configure(),
              "model-chip",
              configured ? "needs" : "plus",
            ),
          ),
          el(
            "div",
            { class: "composer-submit" },
            button("Save draft", saveDraft, "text-button"),
            submit,
          ),
        ),
      ),
      mode === "task"
        ? el("div", {}, permissions(), modelControls())
        : checkbox(
            !activeProvider || activeProvider.id === "openrouter"
              ? CHAT_CONSENT_LABEL
              : `Send this conversation to ${activeProvider.label} and approve paid Chat usage`,
            chatConsent,
            (v) => {
              chatConsent = v;
              render();
            },
            busy,
            "chat-consent",
          ),
      el(
        "p",
        { class: "composer-hint" },
        mode === "task"
          ? "Runs locally with your permissions · $5 budget · 10 minute limit"
          : `Chat uses ${activeProvider?.model ?? CHAT_MODEL_ID}. ${activeProvider?.label ?? "OpenRouter"} bills your key separately from task budgets. No file or tool access.`,
        el("span", {}, "Ctrl / ⌘ + Enter"),
      ),
    );
  }
  function chatMessage(role: "user" | "assistant", content: Child) {
    return el(
      "article",
      { class: `message ${role}` },
      el(
        "div",
        { class: "message-avatar" },
        role === "user" ? data.profile.name.slice(0, 1) : badge(activeBot()),
      ),
      el(
        "div",
        { class: "message-copy" },
        el(
          "strong",
          {},
          role === "user" ? data.profile.name : activeBot().name,
        ),
        el("div", { class: "message-text" }, content),
      ),
    );
  }
  function focusArtifact(key: string) {
    Array.from(root?.querySelectorAll<HTMLElement>("[data-focus-key]") ?? [])
      .find((element) => element.getAttribute("data-focus-key") === key)
      ?.focus({ preventScroll: true });
  }
  function openArtifact(id: string) {
    artifactPane = { id, opener: id, mode: "preview" };
    render();
    focusArtifact("artifact-heading");
  }
  function closeArtifact() {
    const opener = artifactPane?.opener;
    artifactPane = undefined;
    render();
    if (opener) focusArtifact(`artifact-card:${opener}`);
  }
  function sessionView() {
    const t = task();
    const c = chat();
    const pending = pendingChat?.id === sessionId ? pendingChat : undefined;
    if (t) return taskView(t);
    const artifacts: ChatArtifact[] = [];
    const conversation = el("div", {
      class: `conversation ${c || pending ? "has-messages" : ""}`,
    });
    if (c || pending) {
      conversation.append(
        el(
          "div",
          { class: "messages" },
          ...(c?.messages ?? []).map((m, index, messages) => {
            const reply =
              m.role === "assistant"
                ? new StreamRenderer(
                    shellDoc,
                    useGenUIActions(
                      messages,
                      index,
                      busy
                        ? "Wait for the current reply."
                        : !configured
                          ? "Connect a model to send a response."
                          : !chatConsent
                            ? "Approve sharing this conversation and paid Chat usage to respond."
                            : undefined,
                      chatCards,
                      (action) => void interact(action),
                      workbenchNavigation,
                    ),
                    (fence) => {
                      const artifact = chatArtifact(index, fence);
                      artifacts.push(artifact);
                      return renderArtifactCard(
                        shellDoc,
                        artifact,
                        openArtifact,
                      );
                    },
                  )
                : undefined;
            reply?.append(m.content, true);
            return chatMessage(
              m.role,
              reply
                ? (reply.element as unknown as HTMLElement)
                : m.interaction
                  ? describeAction(m.interaction)
                  : m.content,
            );
          }),
          pending ? chatMessage("user", pending.prompt) : null,
          pending
            ? chatMessage(
                "assistant",
                pending.view.element as unknown as HTMLElement,
              )
            : null,
        ),
      );
    } else {
      const suggestions = [
        [
          "Build something",
          "Turn an idea into working software.",
          "Help me build ",
        ],
        [
          "Fix a bug",
          "Get to the root of an issue.",
          "Help me investigate and fix ",
        ],
        [
          "Explore a codebase",
          "Understand how things fit together.",
          "Explore this codebase and explain ",
        ],
      ];
      conversation.append(
        el(
          "section",
          { class: "welcome" },
          activeBot().id === "mars" && intro
            ? el(
                "div",
                {
                  class: "intro-slot",
                  "aria-hidden": "true",
                },
                el("div", { class: "orbit-mark" }),
              )
            : badge(activeBot(), true),
          el(
            "h1",
            { id: "welcome-heading", tabindex: "-1" },
            activeBot().id === "mars"
              ? "What would you like to work on?"
              : `What’s next for ${activeBot().name}?`,
          ),
          el(
            "p",
            {},
            activeBot().id === "mars"
              ? "An idea, a tricky bug, or the next thing on your list."
              : activeBot().description,
          ),
          el(
            "div",
            { class: "suggestions" },
            ...suggestions.map(([title, sub, prompt]) =>
              buttonCard(title ?? "", sub ?? "", () => {
                draft = prompt ?? "";
                render();
                doc
                  .querySelector<HTMLTextAreaElement>(".composer-input")
                  ?.focus();
              }),
            ),
          ),
          el(
            "div",
            { class: "welcome-actions" },
            !configured
              ? button(
                  "Connect a model to start working",
                  () => navigate("settings"),
                  "welcome-setup",
                  "plus",
                )
              : null,
            button(
              "Explore a recorded sample",
              () => navigate("sample"),
              "sample-link",
            ),
          ),
        ),
      );
    }
    conversation.append(composer());
    const selection = artifactPane;
    const active = artifacts.find((artifact) => artifact.id === selection?.id);
    return el(
      "div",
      { class: "session-workspace" },
      conversation,
      active && selection
        ? (renderArtifactWorkspace(shellDoc, {
            artifacts,
            active,
            mode: selection.mode,
            clipboard: host.marsClipboard,
            onSelect(id) {
              artifactPane = { ...selection, id, mode: "preview" };
              render();
            },
            onMode(mode) {
              artifactPane = { ...selection, mode };
              render();
            },
            onClose: closeArtifact,
          }) as unknown as HTMLElement)
        : inspectorOpen && !data.mods.includes("focus")
          ? detailPanel()
          : null,
    );
  }
  function buttonCard(title: string, sub: string, action: () => void) {
    const b = button("", action, "suggestion");
    b.append(
      el("strong", {}, title, el("span", { "aria-hidden": "true" }, "↗")),
      el("small", {}, sub),
    );
    return b;
  }
  function taskView(t: Task) {
    const status = t.status;
    const evidence = currentReview();
    const completion =
      status === "completed" ? completionSummary(evidence) : undefined;
    const answer = completion && evidence?.answer;
    const review = t.recovery === "review_required";
    const resume =
      status === "paused" && t.recovery !== "no_session"
        ? button(
            "Resume session",
            () => void taskAction("resume", review ? t : undefined),
            "button primary",
            undefined,
            busy || review,
          )
        : null;
    const missing = events.filter((row) => row.payload === undefined).length;
    const activity = el(
      "div",
      { class: "session-activity" },
      moreEvents
        ? button("Load more activity", () => void loadDetails(), "button")
        : null,
      eventCount > events.length
        ? el(
            "p",
            { class: "muted" },
            `Showing the latest ${events.length} loaded events. Usage covers this window only.`,
          )
        : null,
      missing
        ? el(
            "p",
            { class: "muted" },
            `Details unavailable for ${missing} ${missing === 1 ? "event" : "events"}.`,
          )
        : null,
      ...(renderTranscript(
        doc as unknown as ShellDocument,
        projectTranscript({ events }),
        eventCount,
        moreEvents,
      ) as unknown as Node[]),
    );
    return el(
      "div",
      { class: "session-workspace" },
      el(
        "section",
        { class: "conversation has-messages" },
        el(
          "div",
          { class: "task-title" },
          el(
            "span",
            { class: `status-pill ${status}`, role: "status" },
            el("span", { class: `status-dot ${status}` }),
            completion?.label ?? status,
          ),
          el(
            "h1",
            {},
            localSession()?.title ?? t.title ?? t.request.slice(0, 100),
          ),
        ),
        el(
          "div",
          { class: "messages" },
          el(
            "article",
            { class: "message user" },
            el(
              "div",
              { class: "message-avatar" },
              data.profile.name.slice(0, 1),
            ),
            el(
              "div",
              { class: "message-copy" },
              el("strong", {}, data.profile.name),
              el("div", { class: "message-text" }, t.request),
            ),
          ),
          el(
            "article",
            { class: "message assistant" },
            el("div", { class: "message-avatar" }, badge(activeBot())),
            el(
              "div",
              { class: "message-copy" },
              el("strong", {}, activeBot().name),
              answer ? el("div", { class: "message-text" }, answer) : null,
              answer && completion && evidence?.diff?.files.length === 0
                ? el(
                    "details",
                    { class: "muted" },
                    el("summary", {}, "Expected file changes?"),
                    el("p", {}, completion.message),
                  )
                : el(
                    "p",
                    answer ? { class: "muted" } : {},
                    status === "pending"
                      ? "This session is saved. If you want the agent to change files, enable Edit files below before starting."
                      : status === "running"
                        ? "Working in your local workspace. Session status updates automatically."
                        : completion
                          ? completion.message
                          : status === "paused"
                            ? t.recovery === "no_session"
                              ? "The workbench stopped before saving a session. Review any changes and cancel this task. It cannot be resumed."
                              : review
                                ? "The workbench stopped unexpectedly. Check the activity, files and external actions before continuing. Instructions that may already have run won’t be sent again."
                                : "This session is paused and needs your attention."
                            : status === "failed"
                              ? "The session stopped with an error. Check your model connection and the session details."
                              : "This session was cancelled.",
                  ),
              review && resume
                ? checkbox(
                    "I reviewed the interrupted work and it’s safe to continue.",
                    false,
                    (checked) => {
                      resume.disabled = busy || !checked;
                    },
                    busy,
                  )
                : null,
              el(
                "div",
                { class: "task-actions" },
                button(
                  "Review changes",
                  () => {
                    inspectorOpen = true;
                    detailTab = "changes";
                    render();
                    void loadDetails();
                  },
                  "button",
                  "split",
                ),
                status === "pending"
                  ? button(
                      busy ? "Starting…" : "Start session",
                      () => void taskAction("start"),
                      "button primary",
                      "send",
                      busy || paidLaunchBlocked(),
                    )
                  : null,
                ["pending", "running", "paused"].includes(status)
                  ? button(
                      "Cancel session",
                      () => void taskAction("cancel"),
                      "button danger",
                    )
                  : null,
                resume,
              ),
              status === "pending"
                ? el("div", {}, permissions(), modelControls())
                : null,
            ),
          ),
        ),
        activity,
        status === "running" ? steeringComposer() : null,
        el(
          "div",
          { class: "session-bottom-note" },
          "Session activity is provided by the local workbench. Completion is not verification.",
        ),
      ),
      inspectorOpen && !data.mods.includes("focus") ? detailPanel() : null,
    );
  }
  function steeringComposer() {
    const input = el("textarea", {
      class: "steer-input",
      rows: "2",
      maxlength: "8000",
      placeholder: "Give your agent a little direction…",
      "aria-label": "Steering instruction",
      "data-focus": "steer",
    });
    input.value = steerDraft;
    input.disabled = busy;
    input.addEventListener("input", () => {
      steerDraft = input.value;
    });
    const send = button("Send direction", () => void steer(), "button");
    send.disabled = busy;
    return el("div", { class: "steering-composer" }, input, send);
  }
  async function steer() {
    const t = task();
    if (!t || !host.marsWorkbench || busy || !steerDraft.trim()) return;
    busy = true;
    render();
    try {
      const r = await host.marsWorkbench["tasks.steer"]({
        task_id: t.task_id,
        instruction: steerDraft.trim(),
      });
      if (!r.ok) throw new Error(r.error.message);
      steerDraft = "";
      notice = "Direction sent to your agent.";
    } catch (error) {
      notice =
        error instanceof Error ? error.message : "Could not send direction.";
    } finally {
      busy = false;
      render();
      void loadDetails();
    }
  }
  function currentReview() {
    const t = task();
    if (!workbenchAvailable || !t) return undefined;
    if (!review) return review;
    return review.taskId === t.task_id && review.taskRevision === t.revision
      ? review
      : undefined;
  }
  async function savePatch() {
    const patch = currentReview()?.handoff;
    if (!patch || busy || !host.marsPatchHandoff) return;
    busy = true;
    render();
    try {
      const result = await host.marsPatchHandoff.save(patch);
      notice =
        result.status === "saved"
          ? `Verified patch saved to ${result.folder}.`
          : result.status === "blocked"
            ? result.reason
            : "No files saved.";
    } catch {
      notice =
        "Could not save the verified patch. Refresh the session details and try again.";
    } finally {
      busy = false;
      render();
    }
  }
  async function gitHandoff(action: ParamsFor<"tasks.gitHandoff">["action"]) {
    const patch = currentReview()?.handoff;
    const handoff = host.marsWorkbench?.["tasks.gitHandoff"];
    if (!patch || busy || !description?.capabilities.git_handoff || !handoff)
      return;
    const generation = workspaceGeneration;
    busy = true;
    notice =
      action === "branch"
        ? "Creating a Git branch…"
        : "Publishing a Git branch and opening a pull request…";
    render();
    try {
      const response = await handoff({
        ...patch,
        action,
        attribution: data.gitAttribution,
      });
      if (generation !== workspaceGeneration) return;
      if (!response.ok) throw new Error(response.error.message);
      const result = response.result;
      if (result.status === "blocked") {
        notice = result.reason;
      } else {
        notice = `Committed verified patch to ${result.branch} (${result.commit.slice(0, 8)}). Your checked-out branch is unchanged.`;
        if (result.publication.status === "opened")
          notice += ` Pull request: ${result.publication.url}`;
        else if (result.publication.status === "manual")
          notice += ` ${result.publication.instructions}`;
      }
    } catch (error) {
      if (generation === workspaceGeneration)
        notice =
          error instanceof Error
            ? error.message
            : "Could not hand off the verified patch to Git.";
    } finally {
      busy = false;
      render();
    }
  }
  function gitHandoffActions() {
    if (
      !description?.capabilities.git_handoff ||
      !host.marsWorkbench?.["tasks.gitHandoff"] ||
      !currentReview()?.handoff
    )
      return null;
    return el(
      "div",
      { class: "stack" },
      button(
        "Commit to Git branch",
        () => void gitHandoff("branch"),
        "button",
        undefined,
        busy,
      ),
      button(
        "Push and open pull request",
        () => void gitHandoff("pull_request"),
        "button",
        undefined,
        busy,
      ),
    );
  }
  function changePickerAction(t: Task) {
    const bridge = host.marsWorkbench;
    const current = description;
    if (
      !workbenchAvailable ||
      !current?.capabilities.combine ||
      t.status !== "completed" ||
      !bridge?.["tasks.changes"] ||
      !bridge["tasks.combine"]
    )
      return null;
    const candidates = tasks.filter((task) => task.status === "completed");
    if (candidates.length < 2) return null;
    return button(
      "Combine changes",
      () => {
        const generation = workspaceGeneration;
        showChangePicker(doc, t, candidates, current, bridge, (created) => {
          if (disposed || generation !== workspaceGeneration) return;
          tasks = [
            created,
            ...tasks.filter((item) => item.task_id !== created.task_id),
          ];
          inspectorOpen = true;
          openSession(created.task_id, "checks");
          notice =
            created.status === "running"
              ? "Patch reconstructed. See Checks for the combined task’s results."
              : "Patch reconstructed. No required checks were selected.";
          render();
        });
      },
      "button combine-changes",
      "split",
      busy,
    );
  }
  function detailPanel() {
    const t = task();
    const evidence = currentReview();
    return el(
      "aside",
      { class: "detail-panel", "aria-label": "Session details" },
      el(
        "header",
        { class: "detail-header" },
        el("strong", {}, "Session details"),
        iconButton("Close details", "close", () => {
          inspectorOpen = false;
          render();
        }),
      ),
      el(
        "div",
        {
          class: "tabs",
          role: "tablist",
          "aria-label": "Session detail sections",
        },
        ...(["overview", "changes", "checks"] as const).map((tab) => {
          const b = button(
            tab.charAt(0).toUpperCase() + tab.slice(1),
            () => {
              detailTab = tab;
              render();
              void loadDetails();
            },
            `tab ${detailTab === tab ? "active" : ""}`,
          );
          b.setAttribute("role", "tab");
          b.setAttribute("aria-selected", String(detailTab === tab));
          return b;
        }),
      ),
      el(
        "div",
        { class: "detail-body" },
        detailError ? el("p", { class: "error" }, detailError) : null,
        !t
          ? el(
              "div",
              { class: "empty-detail" },
              icon("split"),
              el("h3", {}, "A place for the details"),
              el(
                "p",
                {},
                "Changes and verification from your agent session will appear here.",
              ),
            )
          : detailTab === "overview"
            ? el(
                "div",
                { class: "stack" },
                el("h3", {}, "Workspace"),
                el("p", {}, description?.workspaceLabel ?? "Local workspace"),
                el("h3", {}, "Session status"),
                el(
                  "p",
                  {},
                  t.status === "completed"
                    ? completionSummary(evidence).label
                    : t.status,
                ),
                el("h3", {}, "Acceptance criteria"),
                el(
                  "ul",
                  {},
                  ...t.acceptance_criteria.map((s) => el("li", {}, s)),
                ),
                el("h3", {}, "Budget"),
                el(
                  "p",
                  {},
                  `Up to $${t.budget.max_usd} · ${Math.round(t.budget.max_duration_ms / 60000)} minutes`,
                ),
                taskArtifacts.length
                  ? el(
                      "section",
                      { class: "task-artifacts" },
                      el("h3", {}, "Artifacts"),
                      ...taskArtifacts.map(
                        (artifact) =>
                          renderTaskArtifact(
                            shellDoc,
                            artifact,
                          ) as unknown as HTMLElement,
                      ),
                    )
                  : null,
              )
            : el(
                "div",
                { class: "stack" },
                detailTab === "changes" && changePickerAction(t),
                renderPatchReview(
                  shellDoc,
                  evidence,
                  detailTab,
                ) as unknown as HTMLElement,
                detailTab === "checks" &&
                  evidence?.handoff &&
                  host.marsPatchHandoff
                  ? button(
                      "Save verified patch",
                      () => void savePatch(),
                      "button primary",
                    )
                  : null,
                detailTab === "checks" && gitHandoffActions(),
              ),
      ),
      t
        ? button(
            "Refresh details",
            () => void loadDetails(),
            "button detail-refresh",
          )
        : null,
    );
  }
  function botsPage() {
    const grid = el(
      "div",
      { class: "bot-grid" },
      ...data.bots.map((b) => {
        const top = el(
          "div",
          { class: "bot-card-top" },
          badge(b, true),
          b.id === "mars"
            ? el("span", { class: "subtle-badge" }, "Built-in")
            : null,
          iconButton(`Edit ${b.name}`, "settings", () => botEditor(b)),
        );
        const footer = el(
          "div",
          { class: "bot-card-footer" },
          button("View sessions", () => selectBot(b.id), "button"),
          button(
            "New bot session",
            () => void botComposer(b.id),
            "button",
            "plus",
          ),
          button("Use in My Sessions", () => newSession(b.id), "text-button"),
          b.id !== "mars"
            ? button("Delete", () => confirmDeleteBot(b), "text-button danger")
            : null,
        );
        return el(
          "article",
          { class: "bot-card" },
          top,
          el("h2", {}, b.name),
          el("p", {}, b.description || "Your custom engineering assistant."),
          footer,
        );
      }),
    );
    return el(
      "div",
      { class: "page-content" },
      pageHeader(
        "Bots",
        "Your team, built around the way you work.",
        button("Create bot", () => botEditor(), "button primary", "plus"),
      ),
      grid,
      el(
        "div",
        { class: "info-note" },
        "Bots share your local workbench and model connection. Their instructions are included when you send a request.",
      ),
    );
  }
  function confirmDeleteBot(b: Bot) {
    const related = data.sessions.filter((s) => s.botId === b.id);
    related.forEach((s) => {
      s.botId = "mars";
    });
    data.bots = data.bots.filter((v) => v.id !== b.id);
    if (botId === b.id) botId = "mars";
    if (selectedBotId === b.id) selectedBotId = undefined;
    save();
    notice = `${b.name} deleted. Bot-created sessions remain in Dashboard.`;
    render();
  }
  function botName(id: string) {
    return data.bots.find((bot) => bot.id === id)?.name ?? id;
  }
  function availableSkillIds(skills: ResultFor<"skills.list">) {
    return skills
      .filter((s) => s.status !== "archived" && !s.outcomes?.quarantined)
      .map((s) => s.name);
  }
  function skillPicker(ids: string[], preset = new Set<string>()) {
    const node = el(
      "fieldset",
      { class: "skill-options" },
      el("legend", {}, "Skills"),
    );
    const inputs = new Map<string, HTMLInputElement>();
    function add(id: string, label = id) {
      const input = el("input", { type: "checkbox", value: id });
      input.checked = preset.has(id);
      inputs.set(id, input);
      node.append(el("label", {}, input, label));
    }
    for (const id of ids) add(id);
    return {
      node,
      inputs,
      add,
      selected: () =>
        [...inputs].filter(([, input]) => input.checked).map(([id]) => id),
    };
  }
  function dashboardPage() {
    const { sessions, summaries } = botDashboard(data.bots, tasks, folders);
    const count = (status: Task["status"]) =>
      sessions.filter((t) => t.status === status).length;
    const stats = [
      ["Total Bots", summaries.length],
      [
        "Active Bots",
        summaries.filter((bot) => bot.status === "running").length,
      ],
      ["Total Bot Sessions", sessions.length],
      ["Running", count("running")],
      ["Needs Attention", count("paused")],
      ["Completed", count("completed")],
      ["Failed", count("failed")],
    ] as const;
    const readable = (status: string) =>
      status === "needs_attention"
        ? "Needs attention"
        : status.charAt(0).toUpperCase() + status.slice(1);
    const pill = (status: string) =>
      el("span", { class: `dashboard-pill ${status}` }, readable(status));
    const time = (value?: string) =>
      value
        ? el("time", { datetime: value }, new Date(value).toLocaleString())
        : el("span", { class: "muted" }, "—");
    const botFilter = el(
      "select",
      {
        class: "field-input",
        "aria-label": "Filter dashboard by bot",
        "data-focus": "dashboard-bot",
      },
      el("option", { value: "" }, "All bots"),
      ...summaries.map((bot) => el("option", { value: bot.id }, bot.name)),
    );
    botFilter.value = dashboardBot;
    botFilter.addEventListener("change", () => {
      dashboardBot = botFilter.value;
      render();
    });
    const query = el("input", {
      type: "search",
      class: "search-input",
      "aria-label": "Search bot sessions on dashboard",
      placeholder: "Search bot sessions…",
      "data-focus": "dashboard-search",
    });
    query.value = dashboardSearch;
    query.addEventListener("input", () => {
      dashboardSearch = query.value;
      render();
    });
    const filters = [
      "",
      "running",
      "paused",
      "completed",
      "failed",
      "pending",
      "cancelled",
    ];
    const rows = sessions
      .filter(
        (t) =>
          (!dashboardBot || botOwner(t) === dashboardBot) &&
          (!dashboardStatus || t.status === dashboardStatus) &&
          sessionTitle(t)
            .toLowerCase()
            .includes(dashboardSearch.trim().toLowerCase()),
      )
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
    return el(
      "div",
      { class: "page-content dashboard" },
      pageHeader(
        "Dashboard",
        "Live status for every bot and the sessions they create.",
      ),
      el(
        "div",
        { class: "dashboard-kpis", "aria-label": "Bot status summary" },
        ...stats.map(([label, value]) =>
          el(
            "div",
            { class: "dashboard-kpi" },
            el("strong", {}, String(value)),
            el("span", {}, label),
          ),
        ),
      ),
      el(
        "section",
        { class: "dashboard-panel" },
        el("h2", {}, "All Bots Status"),
        el(
          "div",
          { class: "bot-grid" },
          ...summaries.map((bot) => {
            const profile = data.bots.find((item) => item.id === bot.id);
            const open = button(
              "",
              () => selectBot(bot.id),
              "dashboard-bot-open",
            );
            open.setAttribute("aria-label", `View ${bot.name} sessions`);
            open.append(
              profile ? badge(profile) : icon("bots"),
              el("strong", {}, bot.name),
              pill(bot.status),
            );
            return el(
              "article",
              { class: "dashboard-bot-card" },
              open,
              el("p", {}, `${bot.total} sessions · ${bot.folderCount} folders`),
              el(
                "div",
                { class: "dashboard-chips" },
                ...Object.entries(bot.counts).map(([status, total]) =>
                  el(
                    "span",
                    { class: "subtle-badge" },
                    `${readable(status)} ${total}`,
                  ),
                ),
              ),
              el(
                "p",
                { class: "muted" },
                "Last activity: ",
                time(bot.lastActivity),
              ),
              button(
                "New bot session",
                () => void botComposer(bot.id),
                "button",
                "plus",
              ),
            );
          }),
        ),
      ),
      el(
        "section",
        { class: "dashboard-panel" },
        el("h2", {}, "All Bot Sessions"),
        el("div", { class: "dashboard-filters" }, botFilter, query),
        el(
          "div",
          {
            class: "dashboard-chips",
            "aria-label": "Filter by session status",
          },
          ...filters.map((status) => {
            const filter = button(
              status ? readable(status) : "All statuses",
              () => {
                dashboardStatus = status;
                render();
              },
              "button dashboard-filter",
            );
            filter.setAttribute(
              "aria-pressed",
              String(status === dashboardStatus),
            );
            filter.setAttribute("data-focus", `dashboard-status:${status}`);
            return filter;
          }),
        ),
        el(
          "div",
          { class: "dashboard-table-wrap" },
          el(
            "table",
            { class: "dashboard-table", "aria-label": "All bot sessions" },
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                ...[
                  "Session",
                  "Bot",
                  "Folder",
                  "Status",
                  "Model",
                  "Skills",
                  "Updated",
                ].map((label) => el("th", { scope: "col" }, label)),
              ),
            ),
            el(
              "tbody",
              {},
              ...rows.map((t) => {
                const owner = botOwner(t) ?? "";
                const folder = folders.find(
                  (f) => f.bot_id === owner && f.folder_id === t.folder_id,
                );
                return el(
                  "tr",
                  {},
                  el(
                    "td",
                    {},
                    button(
                      sessionTitle(t),
                      () => openSession(t.task_id),
                      "text-button dashboard-session",
                    ),
                  ),
                  el(
                    "td",
                    {},
                    el("span", { class: "subtle-badge" }, botName(owner)),
                  ),
                  el(
                    "td",
                    {},
                    el(
                      "span",
                      { class: "dashboard-folder-badge" },
                      folderIcon(doc, folder?.icon ?? "folder"),
                      folder?.name ?? "Unfiled",
                    ),
                  ),
                  el("td", {}, pill(t.status)),
                  el(
                    "td",
                    {},
                    el(
                      "span",
                      { class: "subtle-badge" },
                      t.requested_model_id ?? "Default",
                    ),
                  ),
                  el(
                    "td",
                    {},
                    el(
                      "div",
                      { class: "dashboard-chips" },
                      ...(t.requested_skill_ids ?? []).map((skill) =>
                        el("span", { class: "subtle-badge" }, skill),
                      ),
                      !t.requested_skill_ids?.length ? "—" : null,
                    ),
                  ),
                  el("td", {}, time(t.updated_at)),
                );
              }),
            ),
          ),
          !rows.length
            ? el(
                "p",
                { class: "muted" },
                "No bot sessions match these filters.",
              )
            : null,
        ),
      ),
    );
  }
  function botFolders(id: string) {
    return folders
      .filter((folder) => folder.bot_id === id)
      .sort(
        (a, b) =>
          a.sort_order - b.sort_order ||
          a.created_at.localeCompare(b.created_at) ||
          a.folder_id.localeCompare(b.folder_id),
      );
  }
  function newScopedSession() {
    if (selectedBotId) void botComposer(selectedBotId);
    else newSession();
  }
  function folderSelect(id: string, label: string, value = "") {
    const select = el(
      "select",
      { class: "field-input", "aria-label": label },
      el("option", { value: "" }, "Unfiled"),
      ...botFolders(id).map((f) =>
        el("option", { value: f.folder_id }, f.name),
      ),
    );
    select.value = value;
    return select;
  }
  function folderFields(folder?: SessionFolder) {
    const name = el("input", {
      class: "field-input",
      "aria-label": "Folder name",
      maxlength: "100",
      placeholder: "Folder name",
    });
    name.value = folder?.name ?? "";
    const custom = el("input", {
      class: "field-input",
      "aria-label": "Custom folder icon",
      placeholder: "Emoji or short glyph",
    });
    const options = el("div", {
      class: "folder-icon-options",
      role: "group",
      "aria-label": "Folder icon",
    });
    const keys: readonly string[] = CURATED_FOLDER_ICONS;
    let selected =
      folder?.icon && !keys.includes(folder.icon)
        ? "custom"
        : (folder?.icon ?? "folder");
    if (selected === "custom") custom.value = folder?.icon ?? "";
    const controls = [...keys, "custom"].map((key) => {
      const control = button(
        key === "custom" ? "Custom" : "",
        () => {
          selected = key;
          sync();
          if (key === "custom") custom.focus();
        },
        "button folder-icon-choice",
      );
      control.title = key;
      control.setAttribute("aria-label", `Folder icon: ${key}`);
      if (key !== "custom") control.append(folderIcon(doc, key));
      return { key, control };
    });
    function sync() {
      for (const { key, control } of controls)
        control.setAttribute("aria-pressed", String(key === selected));
      custom.hidden = selected !== "custom";
    }
    options.append(...controls.map(({ control }) => control));
    sync();
    return {
      node: el(
        "div",
        { class: "folder-fields" },
        el("label", {}, "Folder name", name),
        options,
        custom,
      ),
      read() {
        const clean = name.value.trim();
        if (!clean || clean.length > 100 || containsModelKey(clean))
          throw new Error("Enter a valid folder name (1–100 characters).");
        const result = SessionFolderIconSchema.safeParse(
          selected === "custom" ? custom.value : selected,
        );
        if (!result.success)
          throw new Error(
            "Use an emoji or a short glyph of up to eight characters.",
          );
        return { name: clean, icon: result.data };
      },
    };
  }
  async function rpcValue<T>(
    promise?: Promise<
      { ok: true; result: T } | { ok: false; error: { message: string } }
    >,
  ) {
    if (!promise)
      throw new Error("This workbench does not support this action.");
    const response = await promise;
    if (!response.ok) throw new Error(response.error.message);
    return response.result;
  }
  function reportError(error: unknown) {
    return error instanceof Error
      ? error.message
      : "The workbench could not complete the action.";
  }
  async function folderAction(
    action: () => Promise<void>,
    errorNode?: HTMLElement,
  ) {
    if (busy) return;
    busy = true;
    const generation = workspaceGeneration;
    try {
      await action();
    } catch (error) {
      if (generation !== workspaceGeneration || disposed) return;
      if (errorNode) errorNode.textContent = reportError(error);
      else notice = reportError(error);
    } finally {
      busy = false;
      if (generation === workspaceGeneration && !disposed) {
        render();
        await refresh();
      }
    }
  }
  function editFolder(bot: string, folder?: SessionFolder) {
    const fields = folderFields(folder);
    const error = el("p", { class: "muted", role: "alert" });
    const saveButton = button(
      "Save folder",
      () =>
        void folderAction(async () => {
          const values = fields.read();
          const result = folder
            ? await rpcValue(
                host.marsWorkbench?.["folders.update"]?.({
                  folder_id: folder.folder_id,
                  ...values,
                }),
              )
            : await rpcValue(
                host.marsWorkbench?.["folders.create"]?.({
                  bot_id: bot,
                  ...values,
                }),
              );
          if (!error.isConnected) return;
          folders = [
            ...folders.filter((f) => f.folder_id !== result.folder_id),
            result,
          ];
          close();
        }, error),
      "button primary",
    );
    const close = modal(
      folder ? "Edit folder" : "Create folder",
      el("div", { class: "folder-dialog" }, fields.node, error),
      saveButton,
      "Cancel",
    );
  }
  function deleteFolder(folder: SessionFolder) {
    const error = el("p", { role: "alert" });
    const remove = button(
      "Delete folder",
      () =>
        void folderAction(async () => {
          await rpcValue(
            host.marsWorkbench?.["folders.delete"]?.({
              folder_id: folder.folder_id,
            }),
          );
          if (!error.isConnected) return;
          folders = folders.filter((f) => f.folder_id !== folder.folder_id);
          tasks = tasks.map((t) =>
            t.folder_id === folder.folder_id ? { ...t, folder_id: null } : t,
          );
          close();
        }, error),
      "button danger",
    );
    const close = modal(
      "Delete folder?",
      el(
        "div",
        { class: "folder-dialog" },
        el("p", {}, `Sessions in “${folder.name}” will move to Unfiled.`),
        error,
      ),
      remove,
      "Cancel",
    );
  }
  function reorderFolder(bot: string, source: string, target: number) {
    const order = botFolders(bot).map((f) => f.folder_id);
    const from = order.indexOf(source);
    if (from < 0 || target < 0 || target >= order.length || target === from)
      return;
    order.splice(from, 1);
    order.splice(target, 0, source);
    const generation = workspaceGeneration;
    void folderAction(async () => {
      const result = await rpcValue(
        host.marsWorkbench?.["folders.reorder"]?.({
          bot_id: bot,
          folder_ids: order,
        }),
      );
      if (generation === workspaceGeneration)
        folders = [...folders.filter((f) => f.bot_id !== bot), ...result];
    });
  }
  function assignSession(t: Task, folderId: string) {
    const generation = workspaceGeneration;
    void folderAction(async () => {
      const result = await rpcValue(
        host.marsWorkbench?.["folders.assign_session"]?.({
          task_id: t.task_id,
          folder_id: folderId || null,
        }),
      );
      if (generation === workspaceGeneration)
        tasks = tasks.map((old) =>
          old.task_id === result.task_id ? { ...old, ...result } : old,
        );
    });
  }
  function folderTree(bot: string, compact: boolean) {
    const ordered = botFolders(bot);
    const matching = new Set(currentSessions().map((s) => s.id));
    const visible = scopedTasks(tasks, bot).filter((t) =>
      matching.has(t.task_id),
    );
    const groups = [...ordered, null].map((folder, index) => {
      const name = folder?.name ?? "Unfiled";
      const rows = visible
        .filter((t) =>
          folder
            ? t.folder_id === folder.folder_id
            : !ordered.some((f) => f.folder_id === t.folder_id),
        )
        .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
      const heading = el(
        "div",
        { class: "folder-heading" },
        folderIcon(doc, folder?.icon ?? "folder"),
        el("strong", {}, name),
        el("span", { class: "count" }, String(rows.length)),
      );
      if (folder && !compact && foldersReady) {
        heading.setAttribute("draggable", "true");
        heading.addEventListener("dragstart", (event) => {
          draggedFolder = folder.folder_id;
          event.dataTransfer?.setData("text/plain", folder.folder_id);
        });
        heading.addEventListener("dragend", () => {
          draggedFolder = undefined;
        });
        heading.addEventListener("dragover", (event) => {
          if (draggedFolder) event.preventDefault();
        });
        heading.addEventListener("drop", (event) => {
          if (!draggedFolder) return;
          event.preventDefault();
          reorderFolder(bot, draggedFolder, index);
          draggedFolder = undefined;
        });
        const up = iconButton(`Move ${name} up`, "↑", () =>
          reorderFolder(bot, folder.folder_id, index - 1),
        );
        const down = iconButton(`Move ${name} down`, "↓", () =>
          reorderFolder(bot, folder.folder_id, index + 1),
        );
        up.disabled = index === 0;
        down.disabled = index === ordered.length - 1;
        heading.append(
          up,
          down,
          iconButton(`Edit ${name}`, "settings", () => editFolder(bot, folder)),
          iconButton(`Delete ${name}`, "close", () => deleteFolder(folder)),
        );
      }
      return el(
        "section",
        { class: "folder-group", "aria-label": name },
        heading,
        ...rows.map((t) => {
          const row = button(
            "",
            () => openSession(t.task_id),
            `session-row ${sessionId === t.task_id ? "active" : ""}`,
          );
          row.setAttribute("data-session-id", t.task_id);
          row.append(
            el("span", { class: `status-dot ${t.status}` }),
            el("span", {}, sessionTitle(t)),
          );
          if (compact) return row;
          const select = folderSelect(
            bot,
            `Move ${sessionTitle(t)} to folder`,
            folder?.folder_id ?? "",
          );
          select.disabled = !foldersReady;
          select.addEventListener("change", () =>
            assignSession(t, select.value),
          );
          return el(
            "div",
            { class: "folder-session-row" },
            row,
            el("span", { class: "subtle-badge" }, t.status),
            select,
          );
        }),
        !compact && !rows.length
          ? el("p", { class: "muted folder-empty" }, "No sessions")
          : null,
      );
    });
    return el(
      "div",
      { class: compact ? "folder-tree compact-tree" : "folder-tree" },
      !compact
        ? button(
            "Create folder",
            () => editFolder(bot),
            "button",
            "plus",
            !foldersReady,
          )
        : null,
      !compact && !foldersReady
        ? el(
            "p",
            { class: "muted" },
            "Folder editing is unavailable until the workbench connects.",
          )
        : null,
      ...groups,
    );
  }
  async function botComposer(id: string) {
    if (busy || doc.querySelector(".modal-overlay")) return;
    const scope = description?.scope;
    const bridge = host.marsWorkbench;
    if (!scope || !bridge) {
      notice = "Connect to a workbench to create a bot session.";
      render();
      return;
    }
    const generation = workspaceGeneration;
    const botApprovals = { read: true, write: false, execute: false };
    const botCheckIds = new Set<string>();
    const title = el("input", {
      class: "field-input",
      "aria-label": "Session title",
      maxlength: "100",
    });
    const prompt = el("textarea", {
      class: "field-input",
      "aria-label": "Session prompt",
      maxlength: "8000",
      rows: "4",
    });
    const status = el(
      "p",
      { class: "muted", role: "status" },
      "Loading models, skills, and folders…",
    );
    const body = el(
      "div",
      { class: "bot-composer" },
      el("label", {}, "Title", title),
      el("label", {}, "Prompt", prompt),
      status,
    );
    const action = button(
      "Create and start",
      () => void launch(scope),
      "button primary",
      undefined,
      true,
    );
    let aborted = false;
    const close = modal(
      `New bot session · ${botName(id)}`,
      body,
      action,
      "Cancel",
      () => {
        aborted = true;
      },
    );
    async function catalogs() {
      return Promise.all([
        rpcValue(bridge?.["models.list"]?.({})),
        rpcValue(bridge?.["skills.list"]?.({})),
        rpcValue(bridge?.["folders.list"]?.({ bot_id: id })),
      ]);
    }
    async function launch(launchScope: Task["scope"]) {
      if (action.disabled || !launchSelection) return;
      await folderAction(async () => {
        action.disabled = true;
        try {
          const selection = launchSelection?.();
          if (!selection || generation !== workspaceGeneration)
            throw new Error(
              "The workspace changed. Reopen the session composer.",
            );
          const bot = data.bots.find((b) => b.id === id);
          const request = bot
            ? taskPrompt(bot, prompt.value)
            : prompt.value.trim();
          const clean = title.value.trim();
          if (
            !clean ||
            !prompt.value.trim() ||
            request.length > 8000 ||
            containsModelKey(`${clean}\n${request}`)
          )
            throw new Error(
              "Enter a title and prompt under 8,000 characters without model keys.",
            );
          const approvals = { ...botApprovals };
          const required_checks = requiredHostChecks(approvals.execute, [
            ...botCheckIds,
          ]);
          const skillSelection = selection.skillIds.length
            ? { skill_ids: selection.skillIds }
            : {};
          let folderId = selection.folderId;
          if (selection.newFolder)
            folderId = (
              await rpcValue(
                bridge?.["folders.create"]?.({
                  bot_id: id,
                  ...selection.newFolder,
                }),
              )
            ).folder_id;
          if (generation !== workspaceGeneration) return;
          const taskId = globalThis.crypto.randomUUID();
          const created = await rpcValue(
            bridge?.["tasks.create"]({
              task: {
                schema_version: 1,
                task_id: taskId,
                session_id: taskId,
                scope: launchScope,
                title: clean,
                request,
                acceptance_criteria: [clean],
                budget: {
                  max_tokens: 120000,
                  max_usd: 5,
                  max_duration_ms: 600000,
                  max_depth: 3,
                  max_concurrency: 2,
                },
                status: "pending",
                revision: 0,
                specialist_revision: null,
                artifacts: [],
              },
              launch_key: taskId,
              created_by_kind: "bot",
              created_by_bot_id: id,
              folder_id: folderId,
              model_id: selection.modelId,
              ...skillSelection,
            }),
          );
          if (generation !== workspaceGeneration) return;
          tasks = [created, ...tasks.filter((t) => t.task_id !== taskId)];
          if (aborted) return;
          let error: string | undefined;
          try {
            const started = await rpcValue(
              bridge?.["tasks.start"]({
                task_id: created.task_id,
                expected_revision: created.revision,
                approvals,
                required_checks,
                model_id: selection.modelId,
                ...skillSelection,
                ...(selection.pricing
                  ? { approved_model_pricing: selection.pricing }
                  : {}),
              }),
            );
            if (generation === workspaceGeneration)
              tasks = tasks.map((t) =>
                t.task_id === started.task_id ? started : t,
              );
          } catch (cause) {
            error = reportError(cause);
          }
          if (generation !== workspaceGeneration || aborted) return;
          close();
          busy = false;
          openSession(created.task_id);
          notice = error
            ? `Session saved but could not start: ${error}`
            : "Bot session started in your local workbench.";
        } finally {
          action.disabled = false;
        }
      }, status);
    }
    let launchSelection:
      | (() => {
          modelId: string;
          pricing?: NonNullable<
            ParamsFor<"tasks.start">["approved_model_pricing"]
          >;
          skillIds: string[];
          folderId: string | null;
          newFolder?: ReturnType<ReturnType<typeof folderFields>["read"]>;
        })
      | undefined;
    try {
      const [catalog, skills, ownedFolders] = await catalogs();
      if (!status.isConnected || generation !== workspaceGeneration) return;
      folders = [...folders.filter((f) => f.bot_id !== id), ...ownedFolders];
      const model = el(
        "select",
        { class: "field-input", "aria-label": "Session model" },
        el("option", { value: "" }, "Choose a model"),
        ...catalog.models.map((m) => {
          const option = el(
            "option",
            { value: m.model_id },
            `${m.label} · ${m.is_paid ? "Paid" : m.tier === "local" ? "Local" : "Free"} · ${m.model_id}${m.eligible ? "" : " (unavailable)"}`,
          );
          option.disabled = !m.eligible;
          return option;
        }),
      );
      model.value = catalog.default_model_id ?? "";
      const consent = el("input", {
        type: "checkbox",
        "aria-label": "Approve paid model usage",
      });
      const terms = el("span");
      const consentRow = el("label", { class: "paid-terms" }, consent, terms);
      const consentMessage =
        "Approve the paid model and its configured rates before starting.";
      const clearConsentMessage = () => {
        if (status.textContent === consentMessage) status.textContent = "";
      };
      consent.addEventListener("change", () => {
        if (consent.checked) clearConsentMessage();
      });
      const pickedModel = () =>
        catalog.models.find((m) => m.model_id === model.value && m.eligible);
      const syncModel = () => {
        clearConsentMessage();
        consent.checked = false;
        const picked = pickedModel();
        consentRow.hidden = !picked?.is_paid;
        terms.textContent = picked?.is_paid
          ? `Approve ${picked.model_id}: $${picked.pricing.input_per_million_usd} input / $${picked.pricing.output_per_million_usd} output per million tokens; session limit $5.`
          : "";
        action.disabled = !picked;
      };
      model.addEventListener("change", syncModel);
      syncModel();
      const available = availableSkillIds(skills);
      const picker = skillPicker(available);
      const configured = data.bots.find((b) => b.id === id)?.skillIds;
      const parentIds = configured ?? available;
      const parentInputs = parentIds.flatMap((skillId) => {
        const input = picker.inputs.get(skillId);
        return input ? [input] : [];
      });
      const all = el("input", { type: "checkbox" });
      all.disabled = parentInputs.length === 0;
      all.addEventListener("change", () => {
        for (const input of parentInputs) input.checked = all.checked;
        all.indeterminate = false;
      });
      for (const input of parentInputs)
        input.addEventListener("change", () => {
          all.checked = parentInputs.every((skill) => skill.checked);
          all.indeterminate =
            !all.checked && parentInputs.some((skill) => skill.checked);
        });
      picker.node
        .querySelector("legend")
        ?.after(
          el(
            "label",
            { class: "parent-skills" },
            all,
            `All skills from parent bot (${parentInputs.length})`,
          ),
        );
      if (!available.length)
        picker.node.append(el("p", { class: "muted" }, "No available skills."));
      const folder = folderSelect(id, "Session folder");
      const checks = description?.checks ?? [];
      const hostChecks = el(
        "fieldset",
        { class: "skill-options" },
        el("legend", {}, "Host checks"),
        ...checks.map(({ id, label }) =>
          checkbox(label, false, (checked) => {
            if (checked) botCheckIds.add(id);
            else botCheckIds.delete(id);
          }),
        ),
      );
      hostChecks.disabled = true;
      const checkHint = el(
        "p",
        { class: "muted" },
        "Enable Run commands to require host checks.",
      );
      const add = el("input", { type: "checkbox" });
      const fields = folderFields();
      fields.node.hidden = true;
      add.addEventListener("change", () => {
        fields.node.hidden = !add.checked;
        folder.disabled = add.checked;
      });
      status.textContent = "";
      body.insertBefore(
        el(
          "div",
          { class: "bot-composer-options" },
          el("label", {}, "Model", model),
          consentRow,
          picker.node,
          el(
            "fieldset",
            { class: "skill-options" },
            el("legend", {}, "Permissions"),
            checkbox("Edit files", false, (value) => {
              botApprovals.write = value;
            }),
            checkbox(
              "Run commands",
              false,
              (value) => {
                botApprovals.execute = value;
                hostChecks.disabled = !value;
                checkHint.hidden = value;
              },
              !description?.capabilities.execute,
            ),
          ),
          description?.capabilities.execute && checks.length
            ? el("div", {}, checkHint, hostChecks)
            : null,
          el("label", {}, "Folder", folder),
          el("label", { class: "inline-check" }, add, "Create a new folder"),
          fields.node,
        ),
        status,
      );
      launchSelection = () => {
        const selected = SessionSkillIdsSchema.safeParse(picker.selected());
        if (!selected.success) throw new Error("Choose at most 32 skills.");
        const picked = pickedModel();
        if (!picked) throw new Error("Choose an available model.");
        const { input_per_million_usd, output_per_million_usd } =
          picked.pricing;
        if (
          picked.is_paid &&
          (!consent.checked ||
            input_per_million_usd === null ||
            output_per_million_usd === null)
        )
          throw new Error(consentMessage);
        return {
          modelId: picked.model_id,
          ...(picked.is_paid &&
          input_per_million_usd !== null &&
          output_per_million_usd !== null
            ? {
                pricing: {
                  model_id: picked.model_id,
                  provider_id: picked.provider,
                  input_per_million_usd,
                  output_per_million_usd,
                },
              }
            : {}),
          skillIds: selected.data,
          folderId: folder.value || null,
          ...(add.checked ? { newFolder: fields.read() } : {}),
        };
      };
    } catch (error) {
      if (status.isConnected) status.textContent = reportError(error);
    }
  }
  function closeComparison() {
    doc.querySelector<HTMLDialogElement>("dialog.change-picker[open]")?.close();
    doc
      .querySelector<HTMLDialogElement>("dialog.chat-comparison[open]")
      ?.close();
  }
  function sessionsPage() {
    const list = currentSessions();
    const input = el("input", {
      type: "search",
      class: "search-input page-search",
      placeholder: selectedBotId
        ? "Search bot sessions…"
        : "Search all sessions…",
      "aria-label": selectedBotId
        ? "Search bot sessions"
        : "Search all sessions",
      "data-focus": "page-search",
    });
    input.value = search;
    input.addEventListener("input", () => {
      search = input.value;
      render();
    });
    return el(
      "div",
      { class: "page-content" },
      pageHeader(
        selectedBotId ? `${botName(selectedBotId)} sessions` : "My Sessions",
        selectedBotId
          ? "Sessions created by this bot."
          : "Your drafts, chats, and workbench tasks.",
        button(
          selectedBotId ? "New bot session" : "New session",
          () => newScopedSession(),
          "button primary",
          "plus",
        ),
      ),
      selectedBotId
        ? null
        : (renderProjectProgress(shellDoc, {
            tasks,
            available: workbenchAvailable,
          }) as unknown as HTMLElement),
      !selectedBotId && chats.length > 1
        ? el(
            "div",
            { class: "comparison-search" },
            input,
            button(
              "Compare chats",
              () => {
                if (busy || chats.length < 2) return;
                showChatComparison(
                  doc,
                  chats.map((c) => ({
                    ...c,
                    title:
                      data.sessions.find((s) => s.id === c.id)?.title ??
                      c.title,
                  })),
                  openComparedChat,
                  sessionId,
                );
              },
              "button",
              "split",
              busy,
            ),
          )
        : input,
      !selectedBotId && cloud?.tasks?.length
        ? el(
            "section",
            { class: "settings-section" },
            el("h2", {}, "From other devices"),
            el(
              "p",
              { class: "muted" },
              "Open a task request as a new draft. Execution stays on the original device.",
            ),
            ...cloud.tasks
              .filter((t) =>
                t.title.toLowerCase().includes(search.toLowerCase()),
              )
              .map((t) =>
                button(
                  t.title + " · " + t.status,
                  () => {
                    if (busy) return;
                    if (
                      composerDrafts.get("mars") ||
                      (botId === "mars" && !sessionId && draft)
                    ) {
                      notice =
                        "Save your existing MARS draft before opening a cloud request.";
                      render();
                      return;
                    }
                    newSession();
                    mode = "task";
                    draft = t.request.slice(0, 8000);
                    notice =
                      t.request.length > 8000
                        ? "Only the first 8,000 characters fit in a draft. Review and edit before running."
                        : "Cloud request copied to a local draft. Review before running.";
                    render();
                  },
                  "session-table-row",
                ),
              ),
          )
        : null,
      selectedBotId
        ? folderTree(selectedBotId, false)
        : list.length
          ? el(
              "div",
              { class: "session-table" },
              el(
                "div",
                { class: "table-heading" },
                el("span", {}, "Session"),
                el("span", {}, "Bot"),
                el("span", {}, "Status"),
              ),
              ...list.map((s) => {
                const b = button(
                  "",
                  () => openSession(s.id),
                  "session-table-row",
                );
                b.append(
                  el(
                    "span",
                    { class: "session-table-title" },
                    icon("sessions"),
                    s.title,
                  ),
                  el(
                    "span",
                    { class: "muted" },
                    data.bots.find((v) => v.id === s.bot)?.name ?? "MARS",
                  ),
                  el(
                    "span",
                    { class: "table-status" },
                    el("span", { class: `status-dot ${s.status}` }),
                    s.status,
                  ),
                );
                const local = data.sessions.find((local) => local.id === s.id);
                return local
                  ? el(
                      "div",
                      { class: "local-session-row" },
                      b,
                      iconButton("Remove local copy", "close", () => {
                        const close = modal(
                          "Remove local session copy?",
                          el(
                            "p",
                            {},
                            local.taskId || chat()?.id === s.id
                              ? "This removes only the local draft and bot association. Workbench tasks and chat history are kept."
                              : "This deletes the saved draft from this device.",
                          ),
                          button(
                            "Remove local copy",
                            () => {
                              data.sessions = data.sessions.filter(
                                (row) => row.id !== s.id,
                              );
                              if (sessionId === s.id) {
                                sessionId = undefined;
                                draft = "";
                              }
                              save();
                              close();
                              render();
                            },
                            "button danger",
                          ),
                        );
                      }),
                    )
                  : b;
              }),
            )
          : empty(
              "sessions",
              search ? "No matching sessions" : "A fresh start",
              search
                ? "Try a different search."
                : "Start a session with any bot. Your work will be waiting right here.",
              button("Start a session", () => newSession(), "button"),
            ),
    );
  }
  function empty(
    glyph: string,
    title: string,
    body: string,
    action?: HTMLElement,
  ) {
    return el(
      "section",
      { class: "empty-state" },
      el("div", { class: "empty-icon" }, icon(glyph)),
      el("h2", {}, title),
      el("p", {}, body),
      action,
    );
  }
  function needsPage() {
    const needs = scopedTasks(tasks, selectedBotId).filter(
      (t) => t.status === "paused" || t.status === "failed",
    );
    return el(
      "div",
      { class: "page-content" },
      pageHeader(
        "Needs you",
        "The things that need a human, all in one place.",
      ),
      !configured && selectedBotId === undefined
        ? el(
            "article",
            { class: "inbox-card" },
            el("span", { class: "inbox-icon" }, icon("plus")),
            el(
              "div",
              { class: "inbox-copy" },
              el("h3", {}, "Connect your model"),
              el(
                "p",
                {},
                "Add an OpenRouter, OpenAI, Anthropic, Grok, DeepSeek, or other API key to start agent sessions and chat.",
              ),
            ),
            button("Set up", () => navigate("settings"), "button"),
          )
        : null,
      ...needs.map((t) =>
        el(
          "article",
          { class: "inbox-card" },
          icon("needs"),
          el(
            "div",
            { class: "inbox-copy" },
            el("h3", {}, sessionTitle(t)),
            el(
              "p",
              {},
              t.status === "failed"
                ? "Session failed · Review your model and session details"
                : "Session paused · Your attention is needed",
            ),
          ),
          button(
            "Open session",
            () => {
              inspectorOpen = true;
              openSession(
                data.sessions.find((s) => s.taskId === t.task_id)?.id ??
                  t.task_id,
              );
            },
            "button",
          ),
        ),
      ),
      configured && needs.length === 0
        ? empty(
            "needs",
            "You’re all caught up",
            "When a session needs your attention, you’ll find it here.",
          )
        : null,
    );
  }
  async function extensionAction(item: ExtensionItem) {
    if (busy || !host.marsExtensions) return;
    busy = true;
    notice = "";
    render();
    try {
      const r = item.installed
        ? await host.marsExtensions.remove?.(item.id)
        : await host.marsExtensions.install(item.id);
      notice =
        r === "installed"
          ? `${item.name} installed.`
          : r === "removed"
            ? `${item.name} removed.`
            : r === "cancelled"
              ? "No changes made."
              : "This add-on is not available.";
      extensions = await host.marsExtensions.list();
    } catch {
      notice = "The add-on could not be changed. Try again.";
    } finally {
      busy = false;
      render();
    }
  }
  function modsPage() {
    const presets = [
      {
        id: "compact",
        name: "Compact layout",
        description: "A little less space. A little more room to work.",
        symbol: "▤",
        category: "Layout",
      },
      {
        id: "focus",
        name: "Focus mode",
        description:
          "Keep conversations front and center. Hide the details panel.",
        symbol: "◎",
        category: "Workspace",
      },
      {
        id: "midnight",
        name: "Midnight",
        description: "A quiet, dark workspace for your late-night ideas.",
        symbol: "◐",
        category: "Appearance",
      },
    ];
    return el(
      "div",
      { class: "page-content" },
      pageHeader("Mods", "Make MARS work your way."),
      el(
        "div",
        { class: "section-intro" },
        el("h2", {}, "Workspace mods"),
        el(
          "p",
          { class: "muted" },
          "Small changes to the way your app looks and feels. No code execution or extra permissions.",
        ),
      ),
      el(
        "div",
        { class: "mod-grid" },
        ...presets.map((m) =>
          el(
            "article",
            { class: "mod-card" },
            el(
              "div",
              { class: `mod-art mod-${m.id}` },
              el("span", {}, m.symbol),
              el("div", { class: "mini-lines" }, el("i"), el("i"), el("i")),
            ),
            el(
              "div",
              { class: "mod-copy" },
              el("small", { class: "muted" }, m.category),
              el("h3", {}, m.name),
              el("p", {}, m.description),
              button(
                data.mods.includes(m.id) ? "Uninstall" : "Install mod",
                () => {
                  data.mods = data.mods.includes(m.id)
                    ? data.mods.filter((id) => id !== m.id)
                    : [...data.mods, m.id];
                  save();
                  notice = `${m.name} ${data.mods.includes(m.id) ? "installed" : "uninstalled"}.`;
                  render();
                },
                `button ${data.mods.includes(m.id) ? "installed" : ""}`,
              ),
            ),
          ),
        ),
      ),
      el(
        "div",
        { class: "section-intro" },
        el("h2", {}, "Tools & skills"),
        el(
          "p",
          { class: "muted" },
          "Extend your agents with verified tools and reusable workflows. Desktop installation requires a permissions review.",
        ),
      ),
      extensions.length
        ? el(
            "div",
            { class: "addon-list" },
            ...extensions.map((item) => {
              const b = button(
                busy
                  ? "Please wait…"
                  : item.installed
                    ? item.removable
                      ? "Remove"
                      : "Installed"
                    : "Add to MARS",
                () => void extensionAction(item),
                "button",
              );
              b.disabled = busy || (item.installed && !item.removable);
              return el(
                "article",
                { class: "addon-row" },
                el(
                  "span",
                  { class: "addon-icon" },
                  icon(item.kind === "skill" ? "sessions" : "mods"),
                ),
                el(
                  "div",
                  { class: "addon-copy" },
                  el(
                    "h3",
                    {},
                    item.name,
                    el("small", { class: "subtle-badge" }, item.kind),
                  ),
                  el("p", {}, item.description),
                  el("small", { class: "muted" }, item.permissions.join(" · ")),
                ),
                b,
              );
            }),
          )
        : el(
            "div",
            { class: "info-note" },
            native
              ? "The add-on library is unavailable. Try refreshing."
              : "Open the installed desktop app to browse and install tools and skills.",
          ),
    );
  }
  function settingsPage() {
    pilotDiagnostics ??= renderPilotDiagnostics(
      shellDoc,
      host.marsPilotDiagnostics,
    );
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Settings", "Your workspace, your connections."),
      el(
        "div",
        { class: "settings-tabs" },
        el("span", { class: "active" }, "General"),
        button("Appearance", () => navigate("customize"), "text-button"),
        button("Profile", () => navigate("profile"), "text-button"),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Model connection"),
        el(
          "p",
          { class: "muted" },
          "Connect OpenRouter, OpenAI, Anthropic, Grok (xAI), DeepSeek, or other providers for paid Chat and agent sessions. OpenRouter bills Chat usage separately from task budgets. Direct providers bill Chat to your provider account. Keys stay in the native desktop app, never in browser storage.",
        ),
        el(
          "div",
          { class: "setting-row" },
          el(
            "div",
            {},
            el(
              "strong",
              {},
              configuredProviders.length > 0
                ? configuredProviders.map((item) => item.label).join(", ")
                : "Model providers",
            ),
            el(
              "p",
              {},
              configured
                ? activeProvider?.label
                  ? `Connected · Chat active: ${activeProvider.label}`
                  : "Connected to your model provider"
                : "No model connected",
            ),
          ),
          button(
            configured ? "Manage keys" : "Connect model",
            () => void configure(),
            "button",
          ),
        ),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Workspace"),
        el(
          "div",
          { class: "setting-row" },
          el(
            "div",
            {},
            el("strong", {}, "Local execution"),
            el(
              "p",
              {},
              native
                ? (description?.workspaceLabel ?? "Connecting…")
                : "Browser preview · execution is only available in the desktop app",
            ),
          ),
          el(
            "span",
            { class: "subtle-badge" },
            description ? "Connected" : "Local",
          ),
        ),
        el(
          "div",
          { class: "setting-row" },
          el(
            "div",
            {},
            el("strong", {}, "Session permissions"),
            el(
              "p",
              {},
              "File edits and command execution are off by default. Review them before starting each session.",
            ),
          ),
        ),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Git contributor attribution"),
        el(
          "p",
          { class: "muted" },
          "Choose who gets credit on commits created when you hand off verified patches to Git.",
        ),
        el(
          "div",
          { class: "git-attribution-options" },
          ...(
            [
              ["user_and_mars", "User + MARS"],
              ["user_only", "User only"],
              ["mars_only", "MARS only"],
            ] as const
          ).map(([mode, label]) => {
            const selected = data.gitAttribution === mode;
            const control = button(
              label,
              () => {
                data.gitAttribution = mode;
                save();
                render();
              },
              selected ? "button primary" : "button",
            );
            control.setAttribute("data-focus", `git-attribution-${mode}`);
            control.setAttribute("aria-pressed", String(selected));
            return control;
          }),
        ),
      ),
      pilotDiagnostics as unknown as HTMLElement,
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "About MARS"),
        el(
          "p",
          { class: "muted" },
          `Version ${desktopVersion} · ${desktopBuild}`,
        ),
        el(
          "p",
          { class: "muted" },
          "MARS Desktop · A local workspace for your AI engineering team.",
        ),
        button("Help & getting started", () => navigate("help"), "button"),
      ),
    );
  }
  function customizePage() {
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Customizations", "A workspace that feels like yours."),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Appearance"),
        el("p", { class: "muted" }, "Choose how MARS looks on this device."),
        el(
          "div",
          { class: "theme-options" },
          ...(["light", "dark", "mars", "system"] as const).map((theme) => {
            const b = button(
              "",
              () => {
                data.appearance = theme;
                data.mods = data.mods.filter((m) => m !== "midnight");
                save();
                render();
              },
              `theme-card ${data.appearance === theme ? "chosen" : ""}`,
            );
            b.append(
              el(
                "div",
                { class: `theme-preview theme-${theme}` },
                el("span"),
                el("div", {}, el("i"), el("i"), el("i")),
              ),
              el("strong", {}, theme.charAt(0).toUpperCase() + theme.slice(1)),
              ...(data.appearance === theme
                ? [el("span", { class: "theme-check" }, "✓")]
                : []),
            );
            b.setAttribute("data-focus", `appearance-${theme}`);
            b.setAttribute("aria-pressed", String(data.appearance === theme));
            return b;
          }),
        ),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Go a little further"),
        el(
          "p",
          { class: "muted" },
          "Install mods to change density, focus your workspace, and add new capabilities.",
        ),
        button("Explore mods", () => navigate("mods"), "button", "mods"),
      ),
    );
  }
  function syncSettings() {
    if (!accountName || !cloud) return null;
    const panel = el(
      "section",
      { class: "settings-section" },
      el("h2", {}, "Cloud sync"),
      el(
        "p",
        { role: "status", class: "muted" },
        browserSignIn
          ? "Sign in through your browser, then confirm the account in MARS."
          : cloud.message,
      ),
    );
    if (cloud.phase === "unavailable") return panel;
    const on =
      cloud.phase === "connected" ||
      cloud.phase === "paused" ||
      cloud.phase === "other";
    panel.append(
      el(
        "p",
        { class: "muted" },
        "Links one project per local profile to a verified email. On other devices, choose the matching project before linking. MARS stores chat titles and messages, personal task requests, titles and status in the cloud. These may contain pasted code or bot instructions. Files, provider settings, drafts and running agents stay here.",
      ),
    );
    if (on) {
      const paused = cloud.phase === "paused";
      if (paused)
        panel.append(
          el(
            "p",
            { class: "muted" },
            "Resuming sync can put previously removed history back in the cloud.",
          ),
        );
      const linked = cloud.phase !== "other";
      const control = (
        label: string,
        request: CloudRequest,
        style = "button",
      ) =>
        button(
          label,
          () => void cloudAction(request),
          style,
          undefined,
          syncing,
        );
      panel.append(
        el(
          "div",
          { class: "task-actions" },
          linked &&
            (paused
              ? control("Resume sync", { action: "resume" })
              : control("Sync now", { action: "sync" })),
          control("Turn off on this device", { action: "disconnect" }),
          linked &&
            control(
              "Remove my cloud copy",
              { action: "deleteHistory" },
              "button danger",
            ),
        ),
      );
    } else {
      if (browserSignIn) {
        panel.append(
          button("Cancel sign-in", () => {
            void host.marsCloud
              ?.request({ action: "cancelOAuth" })
              .catch(() => {});
          }),
        );
        return panel;
      }
      const code = cloud.phase === "code";
      if (!code) {
        for (const provider of cloud.providers ?? []) {
          panel.append(
            button("Continue with " + providerLabels[provider], () => {
              if (!chatWorkspace) {
                notice = "Open a project before enabling sync.";
                render();
                return;
              }
              void cloudAction({
                action: "oauth",
                provider,
                workspace: chatWorkspace,
              });
            }),
          );
        }
      }
      const f = el("form", {
        class: "stack",
        "aria-label": "Cloud sync",
        method: "post",
      });
      const input = el("input", {
        type: code ? "text" : "email",
        name: code ? "code" : "email",
        autocomplete: code ? "one-time-code" : "email",
        required: "",
        maxlength: code ? "10" : "254",
        "data-focus": "cloud-signin",
      });
      if (code) {
        input.setAttribute("inputmode", "numeric");
        input.setAttribute("pattern", "[0-9]{6,10}");
      }
      f.append(
        el(
          "label",
          { class: "field" },
          el("span", {}, code ? "Email code" : "Email for this project"),
          input,
        ),
      );
      formSubmit(
        f,
        code ? "Verify and sync this project" : "Send email code",
        () => {
          if (code) {
            if (!chatWorkspace) {
              notice = "Open a project before enabling sync.";
              render();
              return;
            }
            void cloudAction({
              action: "verify",
              code: input.value.trim(),
              workspace: chatWorkspace,
            });
          } else
            void cloudAction({ action: "email", email: input.value.trim() });
        },
      );
      if (code)
        f.append(
          button(
            "Use another sign-in method",
            () => void cloudAction({ action: "disconnect" }),
            "text-button",
          ),
        );
      panel.append(f);
    }
    return panel;
  }
  function profilePage() {
    const name = field("Display name", data.profile.name, 60);
    name.input.required = true;
    const role = field("Workspace name", data.profile.role, 100);
    const form = el(
      "form",
      { class: "stack profile-form" },
      name.node,
      role.node,
    );
    formSubmit(form, "Save changes", () => {
      if (!name.input.value.trim()) return;
      data.profile = {
        name: name.input.value.trim(),
        role: role.input.value.trim(),
      };
      save();
      notice = "Profile saved on this device.";
      render();
    });
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Profile", "The person behind the work."),
      el(
        "section",
        { class: "settings-section" },
        el(
          "div",
          { class: "profile-banner" },
          el(
            "span",
            { class: "profile-avatar large" },
            data.profile.name.slice(0, 1).toUpperCase(),
          ),
          el(
            "div",
            {},
            el("h2", {}, data.profile.name),
            el("p", { class: "muted" }, data.profile.role),
          ),
        ),
        form,
      ),
      syncSettings(),
      accounts
        ? el(
            "section",
            { class: "settings-section" },
            el(
              "h2",
              {},
              accountName ? "Signed in as " + accountName : "Local account",
            ),
            el(
              "p",
              { class: "muted" },
              accountName
                ? "Sign out to restart MARS and switch or create accounts on this device."
                : "Keep this workspace and require a password when opening MARS. Other accounts start with a separate workspace.",
            ),
            accountButton("button"),
          )
        : el(
            "p",
            { class: "muted" },
            "This is a local profile, not an online account. Your bots, drafts, and preferences are saved on this device.",
          ),
    );
  }
  function helpPage() {
    const items = [
      [
        "What is a bot?",
        "A bot is a reusable name, role, and set of instructions. Create bots for code review, frontend work, or any other workflow. Instructions are included with each request you send.",
      ],
      [
        "How do I start a session?",
        "Choose a bot, write your request, and connect your model. Agent sessions run in your local workbench. Review file and command permissions before starting. Chat sends conversation messages to your connected model without file or tool access.",
      ],
      [
        "What does Needs you show?",
        "Model setup and paused or failed agent sessions that need your attention. Session status comes from your local workbench, not a simulated activity feed.",
      ],
      [
        "What are mods?",
        "Workspace mods change this app’s appearance or layout. Tools and skills extend agents and use the desktop’s verified installer and native permissions review. Arbitrary third-party code cannot be installed from this screen.",
      ],
      [
        "Does completed mean verified?",
        "No. A completed agent session is not proof of correctness. Session details show changes and the host verification state. Only the workbench’s checks can report verified results.",
      ],
      [
        "Where is my data stored?",
        "Bots, drafts and appearance stay local. In Profile, you can opt in to sync chat history and personal task requests. API keys stay in native model settings.",
      ],
      [
        "Keyboard shortcuts",
        "Ctrl or ⌘ + K opens Sessions search. Ctrl or ⌘ + N starts a new session. Ctrl or ⌘ + Enter sends your request. Escape closes dialogs and the profile menu.",
      ],
    ];
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Help", "A little guidance, whenever you need it."),
      el(
        "div",
        { class: "help-intro" },
        badge(activeBot(), true),
        el(
          "div",
          {},
          el("h2", {}, "Meet your new workspace"),
          el(
            "p",
            { class: "muted" },
            "Bots, sessions, and a clear place for the things that need you.",
          ),
        ),
      ),
      el(
        "div",
        { class: "faq-list" },
        ...items.map(([q, a]) =>
          el("details", { class: "faq" }, el("summary", {}, q), el("p", {}, a)),
        ),
      ),
      button("Start a session", () => newSession(), "button primary", "plus"),
    );
  }
  function render(preserveDiff = false) {
    if (disposed) return;
    // Activity can finish after the user has expanded the current patch.
    const expanded = preserveDiff
      ? Array.from(
          root?.querySelectorAll<HTMLDetailsElement>(".diff-file") ?? [],
          (file) => file.open,
        )
      : [];
    if (page !== "settings") pilotDiagnostics = undefined;
    const focus =
      doc.activeElement?.getAttribute("data-focus") ??
      doc.activeElement?.getAttribute("data-focus-key");
    const scrollSelector =
      ".rail,.sidebar-scroll,.page-content,.conversation,.detail-body,.team-messages,.knowledge-main,.recorded-sample";
    const active = doc.activeElement;
    const selection =
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLInputElement
        ? { start: active.selectionStart, end: active.selectionEnd }
        : undefined;
    const scroll = Array.from(
      root?.querySelectorAll<HTMLElement>(scrollSelector) ?? [],
    ).map((node) => ({ className: node.className, top: node.scrollTop }));
    applyTheme();
    root?.setAttribute(
      "class",
      `${data.mods.includes("compact") ? "compact" : ""} ${sidebarOpen ? "" : "sidebar-hidden"} ${host.marsMenu ? "with-menubar" : ""}`,
    );
    const content =
      page === "home"
        ? sessionView()
        : page === "bots"
          ? botsPage()
          : page === "dashboard"
            ? dashboardPage()
            : page === "sessions"
              ? sessionsPage()
              : page === "needs"
                ? needsPage()
                : page === "editor"
                  ? (ide?.element as unknown as HTMLElement | undefined)
                  : page === "knowledge"
                    ? (renderKnowledge(shellDoc, {
                        tasks: workbenchAvailable ? tasks : [],
                        knowledge,
                        ...(contextTask ? { selectedTask: contextTask } : {}),
                        ...(contextError ? { eventsError: contextError } : {}),
                        onInspectContext: (id) => void inspectContext(id),
                        onRefresh: () => {
                          const selected = contextTask ?? task() ?? tasks[0];
                          if (selected) void inspectContext(selected.task_id);
                        },
                      }) as unknown as HTMLElement)
                    : page === "team"
                      ? teamPane()
                      : page === "sample"
                        ? (renderSample(
                            shellDoc,
                            () => newSession(),
                            () => navigate("home"),
                          ) as unknown as HTMLElement)
                        : page === "mods"
                          ? modsPage()
                          : page === "settings"
                            ? settingsPage()
                            : page === "customize"
                              ? customizePage()
                              : page === "profile"
                                ? profilePage()
                                : helpPage();
    const bar = menuBar();
    root?.replaceChildren(
      ...(bar ? [bar] : []),
      rail(),
      sidebar(),
      el(
        "main",
        { class: "main-pane", id: "main-content" },
        toolbar(),
        notice
          ? el(
              "div",
              { class: "notice", role: "status" },
              el("span", {}, notice),
              iconButton("Dismiss notification", "close", () => {
                notice = "";
                render();
              }),
            )
          : null,
        !storageAvailable
          ? el(
              "div",
              { class: "notice warning", role: "status" },
              "Local storage is unavailable. Changes may not survive closing the app.",
            )
          : null,
        content,
      ),
      profileOpen
        ? el(
            "div",
            { class: "profile-menu" },
            el(
              "div",
              { class: "profile-menu-heading" },
              el("strong", {}, data.profile.name),
              el("small", { class: "muted" }, data.profile.role),
            ),
            button("Profile", () => navigate("profile"), "menu-item"),
            button("Customizations", () => navigate("customize"), "menu-item"),
            button("Settings", () => navigate("settings"), "menu-item"),
            button("Help", () => navigate("help"), "menu-item"),
            accountButton("menu-item"),
            el(
              "div",
              { class: "menu-footer" },
              accountName ? "MARS · " + accountName : "MARS · Local workspace",
            ),
          )
        : el("span", { hidden: "" }),
    );
    if (expanded.length)
      root
        ?.querySelectorAll<HTMLDetailsElement>(".diff-file")
        .forEach((file, index) => {
          if (expanded[index]) file.open = true;
        });
    for (const item of scroll) {
      const node = Array.from(
        root?.querySelectorAll<HTMLElement>(scrollSelector) ?? [],
      ).find((n) => n.className === item.className);
      if (node) node.scrollTop = item.top;
    }
    if (focus) {
      const next = Array.from(
        root?.querySelectorAll<HTMLElement>("[data-focus], [data-focus-key]") ??
          [],
      ).find(
        (n) =>
          (n.getAttribute("data-focus") ?? n.getAttribute("data-focus-key")) ===
          focus,
      );
      next?.focus({ preventScroll: true });
      if (
        selection &&
        (next instanceof HTMLTextAreaElement ||
          next instanceof HTMLInputElement) &&
        next.type !== "search"
      )
        try {
          next.setSelectionRange(selection.start, selection.end);
        } catch {}
    }
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      if (page === "editor") return;
      event.preventDefault();
      navigate("sessions");
      doc.querySelector<HTMLInputElement>(".page-search")?.focus();
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
      event.preventDefault();
      newSession();
      doc.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
      if (host.marsMenu) {
        event.preventDefault();
        void host.marsMenu.act("open-project");
      }
    }
    if (event.key === "Escape" && (profileOpen || menuOpen)) {
      const closingProfile = profileOpen;
      profileOpen = false;
      menuOpen = "";
      extensionMenuOpen = false;
      if (closingProfile) render();
      else refreshMenuBar();
    }
  };
  doc.addEventListener("keydown", onKey);
  if (host.marsMenu)
    doc.addEventListener("click", (event) => {
      const target = event.target;
      if (
        menuOpen &&
        !(target instanceof HTMLElement && target.closest(".menubar"))
      ) {
        menuOpen = "";
        extensionMenuOpen = false;
        refreshMenuBar();
      }
    });
  host.marsAssistant?.onWorkbenchChanged?.(() => {
    stash();
    closeComparison();
    workspaceGeneration++;
    doc
      .querySelector(".modal-overlay:has(.bot-composer, .folder-dialog)")
      ?.remove();
    clearPendingChat();
    resetActivity();
    detailsNeedRefresh = true;
    paidModelConsent = false;
    description = undefined;
    workbenchAvailable = false;
    tasks = [];
    clearContext();
    folders = [];
    foldersReady = false;
    chats = [];
    chatCards.clear();
    chatConsent = false;
    configured = false;
    configuredProviders = [];
    activeProvider = undefined;
    chatWorkspace = undefined;
    render();
    void refresh();
    if (
      cloud?.phase === "other" ||
      cloud?.phase === "connected" ||
      cloud?.phase === "paused"
    )
      void cloudAction({ action: "status" });
    if (page === "editor") void ide?.load();
  });
  const stopExtensions = host.marsExtensions?.onChanged?.(
    () => void loadExtensions(),
  );
  async function loadExtensions() {
    try {
      extensions = (await host.marsExtensions?.list()) ?? [];
      if (!disposed) render();
    } catch {}
  }
  const polling = desktopPolling(doc, () => {
    if (!busy && !doc.querySelector(".modal-overlay")) void refresh();
  });
  const timer = setInterval(() => {
    if (!busy && !doc.querySelector(".modal-overlay")) {
      const comparing = !!doc.querySelector("dialog.chat-comparison[open]");
      if (polling.tick(comparing || modelChoice === "paid")) void refresh();
      if (comparing) return;
      if (
        cloud?.phase === "connected" &&
        Date.now() - lastSync >= 30000 &&
        page !== "profile"
      )
        void cloudAction({ action: "sync" }, true);
    }
  }, POLL_MS);
  const dispose = () => {
    closeComparison();
    disposed = true;
    scheme?.removeEventListener("change", applyTheme);
    clearInterval(timer);
    polling.dispose();
    stopExtensions?.();
    stopChatDeltas?.();
    clearPendingChat();
    ide?.dispose();
    intro?.dispose();
    team.close();
    doc.removeEventListener("keydown", onKey);
    stash();
  };
  host.addEventListener("pagehide", dispose, { once: true });
  render();
  void accountAction("current");
  void loadExtensions();
  const ready = refresh();
  return { dispose, ready };
}
