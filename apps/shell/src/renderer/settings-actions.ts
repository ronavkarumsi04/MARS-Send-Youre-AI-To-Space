import {
  type CustomProviderInput,
  type DesktopModelSettings,
  findDesktopProvider,
  type ModelSettingsResult,
  type ModelSettingsState,
  type ProviderKeySummary,
} from "../shared/desktop-model";

const defaultMessages: Record<ModelSettingsResult, string> = {
  saved: "Key saved in your system’s secure storage.",
  session:
    "Secure storage is unavailable. The key will be used only until MARS quits.",
  cleared: "Key removed from MARS. It was not revoked at the provider.",
  invalid: "Check your key: it must start with sk-or-v1-.",
  refused: "Model settings are unavailable.",
  unavailable: "Could not update the key.",
};

function resultMessage(
  result: ModelSettingsResult,
  provider?: ProviderKeySummary,
): string {
  if (result === "invalid") {
    return provider?.keyHint ?? defaultMessages.invalid;
  }
  if (result === "cleared") {
    const label = provider?.label ?? "OpenRouter";
    return `Key removed from MARS. It was not revoked at ${label}.`;
  }
  return defaultMessages[result];
}

export function settingsActions(
  settings: DesktopModelSettings,
  controls: {
    input: Pick<HTMLInputElement, "value" | "disabled" | "focus">;
    showKeyMode?: (present: boolean, provider?: ProviderKeySummary) => void;
    onStateChange?: (state: ModelSettingsState, selectedId: string) => void;
    save: Pick<HTMLButtonElement, "disabled">;
    clear: Pick<HTMLButtonElement, "disabled">;
    status: Pick<Element, "textContent"> &
      Partial<Pick<Element, "scrollIntoView">>;
  },
) {
  const { input, save, clear, status } = controls;
  let configured = false;
  let state: ModelSettingsState | undefined;
  let selectedId = "openrouter";

  const currentProvider = (): ProviderKeySummary | undefined =>
    state?.providers.find((item) => item.id === selectedId);

  const syncSelection = () => {
    const provider = currentProvider();
    configured = provider ? provider.removable : configured;
    clear.disabled = !configured;
    controls.showKeyMode?.(configured, provider);
    if (state) controls.onStateChange?.(state, selectedId);
  };

  const refreshList = async () => {
    if (!settings.listProviders) return;
    try {
      const next = await settings.listProviders();
      if (next.providers.length > 0) {
        state = next;
        if (!next.providers.some((item) => item.id === selectedId)) {
          selectedId =
            next.activeChatProvider || next.providers[0]?.id || "openrouter";
        }
        syncSelection();
      }
    } catch {
      // Fall back to legacy single-key mode.
    }
  };

  return {
    selectedProviderId: () => selectedId,
    state: () => state,
    selectProvider(providerId: string) {
      if (state && !state.providers.some((item) => item.id === providerId))
        return;
      selectedId = providerId;
      input.value = "";
      status.textContent = "";
      syncSelection();
    },
    async initialize() {
      if (settings.listProviders) {
        await refreshList();
        if (state) return;
      }
      configured = await settings.hasKey(selectedId).catch(() => false);
      clear.disabled = !configured;
      controls.showKeyMode?.(configured);
    },
    async openKeyPage(providerId = selectedId) {
      const provider =
        state?.providers.find((item) => item.id === providerId) ??
        findDesktopProvider(providerId);
      const host = provider?.keyPageHost ?? "openrouter.ai/settings/keys";
      const opened = await settings.openKeyPage(providerId).catch(() => false);
      status.textContent = opened
        ? `If no browser opened, visit ${host}.`
        : `Could not open your browser. Visit ${host} (Settings → API Keys).`;
      status.scrollIntoView?.({ block: "nearest" });
    },
    async apply(key: string | null, providerId = selectedId) {
      const target = state?.providers.find((item) => item.id === providerId);
      const isConfigured = target ? target.removable : configured;
      if (key === null && !isConfigured) return;
      status.textContent = "Updating model settings…";
      input.disabled = save.disabled = clear.disabled = true;
      const result = await settings
        .setKey(key, providerId)
        .catch(() => "unavailable" as const);
      if (result === "saved" || result === "session" || result === "cleared")
        input.value = "";
      if (settings.listProviders) {
        await refreshList();
      } else {
        if (result === "saved" || result === "session") configured = true;
        else if (result === "cleared") configured = false;
        controls.showKeyMode?.(configured);
      }
      input.disabled = save.disabled = false;
      const updated = currentProvider();
      clear.disabled = !(updated ? updated.removable : configured);
      status.textContent = resultMessage(result, updated ?? target);
      if (result === "invalid") input.focus();
      status.scrollIntoView?.({ block: "nearest" });
    },
    async setActiveChatProvider(providerId = selectedId) {
      if (!settings.setActiveChatProvider) return;
      status.textContent = "Updating active chat provider…";
      const ok = await settings
        .setActiveChatProvider(providerId)
        .catch(() => false);
      await refreshList();
      const target = state?.providers.find((item) => item.id === providerId);
      status.textContent = ok
        ? `${target?.label ?? providerId} is now active for Assistant chat.`
        : "Could not switch the active chat provider.";
      status.scrollIntoView?.({ block: "nearest" });
    },
    async addCustomProvider(inputData: CustomProviderInput) {
      if (!settings.addCustomProvider) return "unavailable" as const;
      status.textContent = "Adding custom provider…";
      const result = await settings
        .addCustomProvider(inputData)
        .catch(() => "unavailable" as const);
      if (result === "saved" || result === "session") {
        await refreshList();
        const added = state?.providers.find(
          (item) =>
            item.custom &&
            item.label.toLowerCase() === inputData.label.trim().toLowerCase(),
        );
        if (added) {
          selectedId = added.id;
          syncSelection();
        }
        status.textContent =
          result === "saved"
            ? `${inputData.label.trim()} saved in your system’s secure storage.`
            : "Secure storage is unavailable. The custom provider key will be used only until MARS quits.";
      } else if (result === "invalid") {
        status.textContent =
          "Check the provider name, HTTPS (or localhost) base URL, default model, and API key.";
      } else {
        status.textContent = defaultMessages[result];
      }
      status.scrollIntoView?.({ block: "nearest" });
      return result;
    },
    async removeCustomProvider(providerId = selectedId) {
      if (!settings.removeCustomProvider) return "unavailable" as const;
      status.textContent = "Removing custom provider…";
      const result = await settings
        .removeCustomProvider(providerId)
        .catch(() => "unavailable" as const);
      await refreshList();
      status.textContent =
        result === "cleared"
          ? "Custom provider removed from MARS."
          : "Could not remove the custom provider.";
      status.scrollIntoView?.({ block: "nearest" });
      return result;
    },
  };
}
