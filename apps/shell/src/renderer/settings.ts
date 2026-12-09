import type {
  DesktopModelSettings,
  ModelSettingsState,
  ProviderKeySummary,
  ProviderKind,
} from "../shared/desktop-model";
import { settingsActions } from "./settings-actions";

const settings = (
  globalThis as typeof globalThis & {
    marsModelSettings?: DesktopModelSettings;
  }
).marsModelSettings;
const form = document.querySelector<HTMLFormElement>("#key-form");
const input = document.querySelector<HTMLInputElement>("#model-key");
const save = document.querySelector<HTMLButtonElement>(
  "#key-form [type=submit]",
);
const clear = document.querySelector<HTMLButtonElement>("#clear-key");
const useForChat = document.querySelector<HTMLButtonElement>("#use-for-chat");
const deleteCustom =
  document.querySelector<HTMLButtonElement>("#delete-custom");
const status = document.querySelector("#model-status");
const providerList = document.querySelector("#provider-list");
const providerPanel = document.querySelector<HTMLElement>("#provider-panel");
const customForm = document.querySelector<HTMLFormElement>(
  "#custom-provider-form",
);
const addCustomBtn = document.querySelector<HTMLButtonElement>(
  "#add-custom-provider",
);
const cancelCustomBtn =
  document.querySelector<HTMLButtonElement>("#cancel-custom");
const getKeyBtn = document.querySelector<HTMLButtonElement>("#get-key");

const closeSettings = () => window.close();
document
  .querySelector("#close-settings")
  ?.addEventListener("click", closeSettings);
document.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (event.key === "Escape" || (event.metaKey && event.key === "w")) {
    event.preventDefault();
    closeSettings();
  }
});

let addingCustom = false;

function showCustomMode(active: boolean) {
  addingCustom = active;
  if (providerPanel) providerPanel.hidden = active;
  if (customForm) customForm.hidden = !active;
  addCustomBtn?.setAttribute("aria-pressed", String(active));
  if (active) {
    document.querySelector<HTMLInputElement>("#custom-label")?.focus();
  }
}

function updateProviderDetail(
  present: boolean,
  provider?: ProviderKeySummary,
  activeChatProvider?: string,
) {
  const name = provider?.label ?? "OpenRouter";
  const host = provider?.keyPageHost ?? "openrouter.ai/settings/keys";
  const eyebrow = document.querySelector("#provider-eyebrow");
  if (eyebrow) eyebrow.textContent = `MODEL CONNECTION / ${name.toUpperCase()}`;
  const heading = document.querySelector("#key-heading");
  if (heading)
    heading.textContent = present ? `Manage ${name} key` : `Connect ${name}`;
  const step = document.querySelector("#key-step");
  if (step) {
    step.textContent = provider?.custom
      ? `Custom ${provider.kind === "anthropic" ? "Anthropic" : "OpenAI-compatible"} endpoint`
      : present
        ? "Get a replacement key"
        : "1. Create your key";
  }
  const helpCopy = document.querySelector("#key-help-copy");
  if (helpCopy) {
    helpCopy.textContent = "";
    if (provider?.custom) {
      helpCopy.textContent = `${provider.baseUrl} · default model: ${provider.defaultModel} · env: ${provider.envVar}`;
    } else {
      const strong = document.createElement("strong");
      strong.textContent = host;
      helpCopy.append("Visit ", strong, ", create an API key, and copy it.");
    }
  }
  if (getKeyBtn) {
    getKeyBtn.hidden = Boolean(provider?.custom);
    getKeyBtn.textContent = `Open ${name} key settings ↗`;
  }
  const label = document.querySelector("#key-label");
  if (label) {
    label.textContent = present
      ? `Paste a replacement ${name} API key`
      : provider?.custom
        ? `Paste your ${name} API key`
        : `2. Paste your ${name} API key`;
  }
  if (input) {
    input.placeholder = provider?.placeholder ?? "sk-or-v1-…";
  }
  if (save) {
    save.textContent = present ? "Replace key" : "Save & connect";
  }
  if (useForChat) {
    const canActivate =
      Boolean(provider?.configured) && provider?.id !== activeChatProvider;
    useForChat.hidden = !canActivate;
  }
  if (deleteCustom) {
    deleteCustom.hidden = !provider?.custom;
  }
}

function renderProviderList(
  state: ModelSettingsState,
  selectedId: string,
  onSelect: (id: string) => void,
) {
  if (!providerList) return;
  providerList.textContent = "";
  for (const provider of state.providers) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "provider-item";
    btn.setAttribute("role", "tab");
    btn.setAttribute("data-provider-id", provider.id);
    const isSelected = !addingCustom && provider.id === selectedId;
    btn.setAttribute("aria-selected", String(isSelected));
    if (isSelected) btn.classList.add("active");

    const title = document.createElement("span");
    title.className = "provider-item-name";
    title.textContent = provider.label;

    const badge = document.createElement("span");
    badge.className = "provider-badge";
    if (provider.configured) {
      badge.classList.add("connected");
      badge.textContent =
        state.activeChatProvider === provider.id ? "Chat" : "Key set";
    } else {
      badge.textContent = "—";
    }

    btn.append(title, badge);
    btn.addEventListener("click", () => {
      showCustomMode(false);
      onSelect(provider.id);
    });
    providerList.append(btn);
  }
}

if (settings && form && input && save && clear && status) {
  const actions = settingsActions(settings, {
    input,
    save,
    clear,
    status,
    showKeyMode: (present, provider) => {
      updateProviderDetail(
        present,
        provider,
        actions.state()?.activeChatProvider,
      );
    },
    onStateChange: (state, selectedId) => {
      renderProviderList(state, selectedId, (id) => actions.selectProvider(id));
      const selected = state.providers.find((item) => item.id === selectedId);
      updateProviderDetail(
        Boolean(selected?.removable),
        selected,
        state.activeChatProvider,
      );
    },
  });
  void actions.initialize();
  getKeyBtn?.addEventListener("click", () => void actions.openKeyPage());
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void actions.apply(input.value.trim());
  });
  clear.addEventListener("click", () => void actions.apply(null));
  useForChat?.addEventListener(
    "click",
    () => void actions.setActiveChatProvider(),
  );
  deleteCustom?.addEventListener(
    "click",
    () => void actions.removeCustomProvider(),
  );
  addCustomBtn?.addEventListener("click", () => {
    showCustomMode(true);
    const currentState = actions.state();
    if (currentState) {
      renderProviderList(currentState, actions.selectedProviderId(), (id) =>
        actions.selectProvider(id),
      );
    }
    status.textContent = "";
  });
  cancelCustomBtn?.addEventListener("click", () => {
    showCustomMode(false);
    const currentState = actions.state();
    if (currentState) {
      renderProviderList(currentState, actions.selectedProviderId(), (id) =>
        actions.selectProvider(id),
      );
    }
  });
  customForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const labelEl = document.querySelector<HTMLInputElement>("#custom-label");
    const kindEl = document.querySelector<HTMLSelectElement>("#custom-kind");
    const baseUrlEl =
      document.querySelector<HTMLInputElement>("#custom-base-url");
    const modelEl = document.querySelector<HTMLInputElement>("#custom-model");
    const apiKeyEl =
      document.querySelector<HTMLInputElement>("#custom-api-key");
    if (!labelEl || !kindEl || !baseUrlEl || !modelEl || !apiKeyEl) return;
    const result = await actions.addCustomProvider({
      label: labelEl.value.trim(),
      kind: (kindEl.value === "anthropic"
        ? "anthropic"
        : "openai-compatible") as ProviderKind,
      baseUrl: baseUrlEl.value.trim(),
      defaultModel: modelEl.value.trim(),
      apiKey: apiKeyEl.value.trim(),
    });
    if (result === "saved" || result === "session") {
      customForm.reset();
      showCustomMode(false);
      const currentState = actions.state();
      if (currentState) {
        renderProviderList(currentState, actions.selectedProviderId(), (id) =>
          actions.selectProvider(id),
        );
      }
    }
  });
}
