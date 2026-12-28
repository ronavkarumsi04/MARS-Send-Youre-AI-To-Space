import {
  applyChatUiMoldPatch,
  CHAT_UI_MOLD_PRESET_STATES,
  ChatUiMoldPanelIdSchema,
  type ChatUiMoldPatch,
  ChatUiMoldPresetSchema,
  type ChatUiMoldRecord,
  ChatUiMoldRecordSchema,
  type ChatUiMoldScopeKind,
  DEFAULT_CHAT_UI_MOLD,
  isDefaultChatUiMold,
  resetChatUiMold,
  undoChatUiMold,
} from "@mars/contracts";
import type { ShellBridge } from "../shared/methods";

const STORAGE_KEY = "mars.chat-ui-mold.v1";
const FALLBACK_ERRORS = ["not_connected", "unavailable", "timeout", "protocol"];
const PRESET_LABELS = {
  default: "Custom layout",
  focus: "Focus",
  code_review: "Code review",
  research: "Research",
  compact: "Compact",
  wide_canvas: "Wide canvas",
};

type Address = { scope_kind: ChatUiMoldScopeKind; scope_id: string };
type Scope = { session?: string; bot: string; workspace?: string };
type View = { container: HTMLElement; toolbar: HTMLElement; scope: Scope };
type Loaded = { record: ChatUiMoldRecord; local: boolean };
type Mutation =
  | { kind: "undo" }
  | { kind: "reset" }
  | { kind: "update"; patch: ChatUiMoldPatch };

function recordFor(address: Address, value: unknown) {
  const result = ChatUiMoldRecordSchema.safeParse(value);
  if (
    result.success &&
    result.data.scope_kind === address.scope_kind &&
    result.data.scope_id === address.scope_id
  )
    return result.data;
}

export function createChatUiMoldController(options: {
  host: { localStorage?: Pick<Storage, "getItem" | "setItem"> };
  doc: Document;
  bridge: () => ShellBridge | undefined;
  onPrompt: (text: string) => boolean;
}) {
  const localRecords = new Map<string, ChatUiMoldRecord>();
  let view: View | undefined;
  let active: Loaded | undefined;
  let chrome: HTMLElement | undefined;
  let attributes: string[] = [];
  let generation = 0;
  let pendingRead: Promise<void> | undefined;
  let busy = false;
  let error = "";
  let disposed = false;

  function storageKey(address: Address, workspace: string | undefined) {
    return JSON.stringify([
      workspace ?? null,
      address.scope_kind,
      address.scope_id,
    ]);
  }

  function readStorage(): Record<string, unknown> {
    try {
      const parsed: unknown = JSON.parse(
        options.host.localStorage?.getItem(STORAGE_KEY) ?? "{}",
      );
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {}
    return {};
  }

  function local(
    address: Address,
    workspace: string | undefined,
  ): Loaded | undefined {
    const key = storageKey(address, workspace);
    const record = recordFor(
      address,
      localRecords.get(key) ??
        readStorage()[key] ?? {
          ...address,
          current: DEFAULT_CHAT_UI_MOLD,
          history: [],
          revision: 0,
          updated_at: new Date(0).toISOString(),
        },
    );
    return record ? { record, local: true } : undefined;
  }

  async function load(address: Address, workspace: string | undefined) {
    const get = options.bridge()?.["chatUiMold.get"];
    if (get) {
      try {
        const result = await get(address);
        if (result.ok) {
          const record = recordFor(address, result.result);
          return record ? { record, local: false } : undefined;
        }
        if (!FALLBACK_ERRORS.includes(result.error.kind)) return undefined;
      } catch {}
    }
    return local(address, workspace);
  }

  function clear() {
    chrome?.remove();
    chrome = undefined;
    if (attributes.length && view) {
      for (const attr of attributes) view.container.removeAttribute(attr);
      view.container.style.removeProperty("--chat-mold-code-size");
      view.container.style.removeProperty("--chat-mold-artifact-width");
    }
    attributes = [];
  }

  function paint() {
    clear();
    if (!view || !active || isDefaultChatUiMold(active.record.current)) return;
    const { container, toolbar } = view;
    const { current, history } = active.record;
    const { layout, theme } = current;
    const set = (name: string, value: string) => {
      const attr = `data-chat-mold-${name}`;
      container.setAttribute(attr, value);
      attributes.push(attr);
    };
    set("preset", current.preset);
    set("density", layout.density);
    set("message-width", layout.message_width);
    set("sidebar", layout.sidebar);
    set("split-view", layout.split_view);
    set("composer-position", layout.composer_position);
    set("surface", theme.surface);
    set("accent", theme.accent);
    set("font-scale", theme.font_scale);
    set("bubble-style", theme.bubble_style);
    container.style.setProperty(
      "--chat-mold-code-size",
      `${theme.code_font_size}px`,
    );
    for (const panel of current.panels) {
      set(`panel-${panel.id}`, panel.visible ? panel.position : "hidden");
      if (
        panel.id === "preview" &&
        panel.visible &&
        panel.width_px !== undefined
      )
        container.style.setProperty(
          "--chat-mold-artifact-width",
          `${panel.width_px}px`,
        );
    }

    const group = options.doc.createElement("div");
    group.setAttribute("class", "chat-mold-bar");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Chat layout");
    const label = options.doc.createElement("span");
    label.setAttribute("class", "chat-mold-label");
    const unchanged =
      JSON.stringify(current) ===
      JSON.stringify(CHAT_UI_MOLD_PRESET_STATES[current.preset]);
    label.textContent =
      current.preset !== "default" && !unchanged
        ? `${PRESET_LABELS[current.preset]} · Custom`
        : PRESET_LABELS[current.preset];
    const reason = history.at(-1)?.reason;
    group.append(label);
    if (reason) {
      const note = options.doc.createElement("span");
      note.setAttribute("class", "chat-mold-reason");
      note.textContent = reason;
      group.append(note);
    }
    function button(id: string, text: string, run: () => void) {
      const chip = options.doc.createElement("button");
      chip.type = "button";
      chip.disabled = busy;
      chip.setAttribute("data-focus-key", `chat-mold:${id}`);
      chip.textContent = text;
      chip.addEventListener("click", () => {
        if (chrome === group && !busy) run();
      });
      group.append(chip);
    }
    for (const control of current.controls) {
      button(`control:${control.id}`, control.label, () => {
        const target = control.target;
        switch (control.action) {
          case "prompt":
            if (target && !options.onPrompt(target)) {
              error = "There’s no composer in this session.";
              paint();
            }
            break;
          case "undo_ui":
            if (history.length) void mutate({ kind: "undo" });
            break;
          case "reset_ui":
            void mutate({ kind: "reset" });
            break;
          case "switch_preset": {
            const preset = ChatUiMoldPresetSchema.safeParse(target);
            if (preset.success)
              void mutate({ kind: "update", patch: { preset: preset.data } });
            break;
          }
          case "toggle_panel": {
            const id = ChatUiMoldPanelIdSchema.parse(target);
            const existing = current.panels.find((panel) => panel.id === id);
            const panels = existing
              ? current.panels.map((panel) =>
                  panel.id === id
                    ? { ...panel, visible: !panel.visible }
                    : panel,
                )
              : [
                  ...current.panels,
                  { id, visible: true, position: "right" as const },
                ];
            void mutate({ kind: "update", patch: { panels } });
          }
        }
      });
    }
    if (history.length)
      button("undo", "Undo", () => void mutate({ kind: "undo" }));
    button("reset", "Reset to Default", () => void mutate({ kind: "reset" }));
    if (error) {
      const status = options.doc.createElement("span");
      status.setAttribute("role", "status");
      status.textContent = error;
      group.append(status);
    }
    chrome = group;
    toolbar.append(group);
  }

  async function mutate(action: Mutation) {
    if (!view || !active || busy) return;
    const { record, local: offline } = active;
    const address = {
      scope_kind: record.scope_kind,
      scope_id: record.scope_id,
    };
    const { workspace } = view.scope;
    const own = ++generation;
    pendingRead = undefined;
    busy = true;
    error = "";
    paint();
    try {
      let next: ChatUiMoldRecord | undefined;
      if (offline) {
        const now = new Date().toISOString();
        next =
          action.kind === "undo"
            ? undoChatUiMold(record, now)
            : action.kind === "reset"
              ? resetChatUiMold(record, "user", now)
              : applyChatUiMoldPatch(record, action.patch, "user", now);
        if (next) {
          const key = storageKey(address, workspace);
          localRecords.set(key, next);
          try {
            options.host.localStorage?.setItem(
              STORAGE_KEY,
              JSON.stringify({ ...readStorage(), [key]: next }),
            );
          } catch {}
        }
      } else {
        const bridge = options.bridge();
        const result =
          action.kind === "undo"
            ? await bridge?.["chatUiMold.undo"]?.(address)
            : action.kind === "reset"
              ? await bridge?.["chatUiMold.reset"]?.({
                  ...address,
                  actor: "user",
                })
              : await bridge?.["chatUiMold.update"]?.({
                  ...address,
                  patch: action.patch,
                  actor: "user",
                });
        if (result?.ok) next = recordFor(address, result.result);
      }
      if (own !== generation) return;
      if (next) active = { record: next, local: offline };
      else error = "Couldn’t change this layout. Try again.";
    } catch {
      if (own === generation) error = "Couldn’t change this layout. Try again.";
    } finally {
      if (own === generation) {
        busy = false;
        paint();
      }
    }
  }

  function refresh() {
    if (!view || busy || pendingRead) return pendingRead;
    const { session, bot, workspace } = view.scope;
    const own = generation;
    pendingRead = (async () => {
      const scoped = session
        ? await load({ scope_kind: "session", scope_id: session }, workspace)
        : undefined;
      if (own !== generation) return;
      const next =
        scoped &&
        (scoped.record.revision > 0 ||
          !isDefaultChatUiMold(scoped.record.current))
          ? scoped
          : await load({ scope_kind: "bot_chat", scope_id: bot }, workspace);
      if (own !== generation) return;
      if (JSON.stringify(next) !== JSON.stringify(active)) {
        active = next;
        error = "";
        paint();
      }
    })().finally(() => {
      if (own === generation) pendingRead = undefined;
    });
    return pendingRead;
  }

  return {
    sync(container?: HTMLElement, toolbar?: HTMLElement, scope?: Scope) {
      if (disposed) return;
      const sameScope =
        view &&
        scope &&
        view.scope.session === scope.session &&
        view.scope.bot === scope.bot &&
        view.scope.workspace === scope.workspace;
      if (!sameScope) {
        generation++;
        pendingRead = undefined;
        active = undefined;
        busy = false;
        error = "";
      }
      if (
        !sameScope ||
        view?.container !== container ||
        view?.toolbar !== toolbar
      ) {
        clear();
        view =
          container && toolbar && scope
            ? { container, toolbar, scope }
            : undefined;
        paint();
      }
      if (!sameScope) return refresh();
    },
    refresh,
    dispose() {
      clear();
      generation++;
      pendingRead = undefined;
      view = undefined;
      disposed = true;
    },
  };
}

function stageChatMoldPrompt(doc: Document, text: string) {
  const input = doc.querySelector<HTMLTextAreaElement>(
    ".conversation .composer-input, .conversation .steer-input",
  );
  if (!input || input.disabled) return false;
  const next = input.value ? `${input.value}\n\n${text}` : text;
  if (input.maxLength >= 0 && next.length > input.maxLength) return false;
  input.value = next;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
  return true;
}

export function createDesktopChatUiMold(
  host: {
    document: Document;
    marsWorkbench?: ShellBridge;
    localStorage?: Pick<Storage, "getItem" | "setItem">;
  },
  connected: () => boolean,
) {
  const controller = createChatUiMoldController({
    host,
    doc: host.document,
    bridge: () => (connected() ? host.marsWorkbench : undefined),
    onPrompt: (text) => stageChatMoldPrompt(host.document, text),
  });
  return {
    ...controller,
    syncDesktop(
      container: HTMLElement,
      session: string | undefined,
      bot: string,
      workspace: string | undefined,
    ) {
      const toolbar = host.document.querySelector<HTMLElement>(
        "#main-content > .topbar",
      );
      return controller.sync(container, toolbar ?? undefined, {
        ...(session ? { session } : {}),
        bot,
        ...(workspace ? { workspace } : {}),
      });
    },
  };
}
