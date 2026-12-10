import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistant } from "../src/main/assistant";
import {
  buildProviderEnvVars,
  desktopProviderEndpoint,
  detectApiKeyInText,
  detectEnvProviderKeys,
  isAllowedProviderBaseUrl,
  type KeyCipher,
  loadActiveChatProvider,
  loadCustomProviders,
  loadProviderKeys,
  parseCustomProviderInput,
  resolveActiveChatProvider,
  saveActiveChatProvider,
  saveCustomProviders,
  saveProviderKeys,
  validateProviderKey,
} from "../src/main/model-key";
import { settingsActions } from "../src/renderer/settings-actions";
import {
  DESKTOP_PROVIDERS,
  type DesktopModelSettings,
  type ModelSettingsState,
} from "../src/shared/desktop-model";

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "mars-multi-provider-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const xorCipher: KeyCipher = {
  encryptString: (value) =>
    Buffer.from(Buffer.from(value, "utf8").map((b) => b ^ 0x5a)),
  decryptString: (value) =>
    Buffer.from(value.map((b) => b ^ 0x5a)).toString("utf8"),
};

test("desktop provider presets include OpenAI, Anthropic, xAI (Grok), and DeepSeek", () => {
  const byId = new Map(DESKTOP_PROVIDERS.map((p) => [p.id, p]));
  expect(byId.get("openai")).toMatchObject({
    kind: "openai-compatible",
    envVar: "OPENAI_API_KEY",
  });
  expect(byId.get("anthropic")).toMatchObject({
    kind: "anthropic",
    envVar: "ANTHROPIC_API_KEY",
  });
  expect(byId.get("xai")).toMatchObject({
    kind: "openai-compatible",
    envVar: "XAI_API_KEY",
  });
  expect(byId.get("deepseek")).toMatchObject({
    kind: "openai-compatible",
    envVar: "DEEPSEEK_API_KEY",
  });
  for (const id of ["openrouter", "openai", "anthropic", "xai", "deepseek"]) {
    expect(desktopProviderEndpoint(id)?.baseUrl).toBeTruthy();
  }
});

test("validateProviderKey checks provider-specific formats and rejects malformed keys", () => {
  expect(validateProviderKey("openrouter", "sk-or-v1-abcdefghij123456")).toBe(
    true,
  );
  expect(validateProviderKey("openrouter", "sk-openai-1234567890")).toBe(false);

  expect(validateProviderKey("openai", "sk-proj-1234567890abcdef")).toBe(true);
  expect(validateProviderKey("openai", "invalid-key")).toBe(false);

  expect(validateProviderKey("anthropic", "sk-ant-api03-1234567890")).toBe(
    true,
  );
  expect(validateProviderKey("anthropic", "sk-1234567890abcdef")).toBe(false);

  expect(validateProviderKey("xai", "xai-1234567890abcdef")).toBe(true);
  expect(validateProviderKey("xai", "sk-1234567890abcdef")).toBe(false);

  expect(validateProviderKey("deepseek", "sk-1234567890abcdef")).toBe(true);
  expect(validateProviderKey("deepseek", "bad")).toBe(false);

  expect(validateProviderKey("custom-mistral", "mistral_key_12345")).toBe(true);
  expect(validateProviderKey("custom-mistral", "key with spaces")).toBe(false);
  expect(validateProviderKey("custom-mistral", "")).toBe(false);
  expect(validateProviderKey("custom-mistral", "a".repeat(513))).toBe(false);
});

test("detectApiKeyInText catches leaked keys across providers", () => {
  expect(
    detectApiKeyInText("here is my sk-or-v1-1234567890abcdefghij1234 key"),
  ).toBe("OpenRouter");
  expect(detectApiKeyInText("key sk-ant-api03-1234567890abcdefghij1234")).toBe(
    "Anthropic",
  );
  expect(detectApiKeyInText("using sk-proj-1234567890abcdefghij1234")).toBe(
    "OpenAI",
  );
  expect(detectApiKeyInText("xai-1234567890abcdefghij1234567890")).toBe(
    "Grok (xAI)",
  );
  expect(detectApiKeyInText("token ghp_1234567890abcdefghij1234567890")).toBe(
    "GitHub",
  );
  expect(
    detectApiKeyInText("github_pat_11ABCDEFG0123456789_abcdefghijklmnop"),
  ).toBe("GitHub");
  expect(
    detectApiKeyInText("-sk-proj-1234567890abcdefghij1234\n+placeholder"),
  ).toBe("OpenAI");
  expect(
    detectApiKeyInText("Check task-orchestration-service.ts for the bug"),
  ).toBe(undefined);
  expect(detectApiKeyInText("just a normal question about coding")).toBe(
    undefined,
  );
});

test("encrypted multi-provider key store migrates legacy OpenRouter key and persists multiple keys", async () => {
  const dir = await tempDir();
  const keysFile = join(dir, "provider-keys.bin");
  const legacyFile = join(dir, "openrouter-key.bin");

  await writeFile(
    legacyFile,
    xorCipher.encryptString("sk-or-v1-legacy-key-1234567890"),
  );

  const migrated = await loadProviderKeys({
    keysFile,
    legacyOpenRouterKeyFile: legacyFile,
    cipher: xorCipher,
  });
  expect(migrated).toEqual({
    openrouter: "sk-or-v1-legacy-key-1234567890",
  });

  await saveProviderKeys({
    keysFile,
    legacyOpenRouterKeyFile: legacyFile,
    keys: {
      ...migrated,
      openai: "sk-proj-openai-key-1234567890",
      anthropic: "sk-ant-api03-anthropic-key-1234",
      xai: "xai-grok-key-1234567890",
      deepseek: "sk-deepseek-key-1234567890",
    },
    cipher: xorCipher,
  });

  // Legacy file is cleaned up once migrated into multi-provider encrypted file.
  await expect(readFile(legacyFile)).rejects.toThrow();

  const reloaded = await loadProviderKeys({
    keysFile,
    legacyOpenRouterKeyFile: legacyFile,
    cipher: xorCipher,
  });
  expect(reloaded).toEqual({
    openrouter: "sk-or-v1-legacy-key-1234567890",
    openai: "sk-proj-openai-key-1234567890",
    anthropic: "sk-ant-api03-anthropic-key-1234",
    xai: "xai-grok-key-1234567890",
    deepseek: "sk-deepseek-key-1234567890",
  });
});

test("custom provider validation, URL policy, persistence, and env mapping", async () => {
  expect(isAllowedProviderBaseUrl("https://api.mistral.ai/v1")).toBe(true);
  expect(isAllowedProviderBaseUrl("http://127.0.0.1:8000/v1")).toBe(true);
  expect(isAllowedProviderBaseUrl("http://[::1]:8080/v1")).toBe(true);
  expect(isAllowedProviderBaseUrl("http://localhost:11434/v1")).toBe(true);
  expect(isAllowedProviderBaseUrl("http://api.mistral.ai/v1")).toBe(false);
  expect(isAllowedProviderBaseUrl("https://user:pass@api.mistral.ai/v1")).toBe(
    false,
  );

  const parsed = parseCustomProviderInput(
    {
      label: "Mistral AI",
      kind: "openai-compatible",
      baseUrl: "https://api.mistral.ai/v1/",
      defaultModel: "mistral-large-latest",
      apiKey: "mistral-secret-key-1234",
    },
    new Set(),
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.metadata).toEqual({
    id: "mistral-ai",
    label: "Mistral AI",
    kind: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    defaultModel: "mistral-large-latest",
    apiKeyEnv: "MARS_PROVIDER_MISTRAL_AI_API_KEY",
  });

  // Built-in ID collision is rejected.
  const collision = parseCustomProviderInput(
    {
      label: "OpenAI",
      kind: "openai-compatible",
      baseUrl: "https://example.com/v1",
      defaultModel: "gpt-4o",
      apiKey: "sk-1234567890abcdef",
    },
    new Set(),
  );
  expect(collision.ok).toBe(false);

  const dir = await tempDir();
  const customFile = join(dir, "custom-providers.json");
  const prefsFile = join(dir, "model-preferences.json");
  await saveCustomProviders(customFile, [parsed.metadata]);
  await saveActiveChatProvider(prefsFile, "mistral-ai");

  const loadedCustom = await loadCustomProviders(customFile);
  expect(loadedCustom).toEqual([parsed.metadata]);
  expect(await loadActiveChatProvider(prefsFile)).toBe("mistral-ai");

  const keys = {
    openai: "sk-proj-1234567890",
    "mistral-ai": parsed.apiKey,
  };
  expect(buildProviderEnvVars(keys, loadedCustom)).toEqual({
    OPENAI_API_KEY: "sk-proj-1234567890",
    MARS_PROVIDER_MISTRAL_AI_API_KEY: "mistral-secret-key-1234",
  });

  const active = resolveActiveChatProvider(keys, loadedCustom, "mistral-ai");
  expect(active?.id).toBe("mistral-ai");
  expect(active?.baseUrl).toBe("https://api.mistral.ai/v1");

  const envDetected = detectEnvProviderKeys({
    ANTHROPIC_API_KEY: "sk-ant-env-1234567890",
    XAI_API_KEY: "xai-env-1234567890",
  });
  expect(envDetected).toEqual({
    anthropic: "sk-ant-env-1234567890",
    xai: "xai-env-1234567890",
  });
});

test("assistant service streams through Anthropic and OpenAI-compatible adapters and blocks pasted keys", async () => {
  const dir = await tempDir();
  const anthropicSse = [
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":3}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello from Claude"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");

  const anthropicContext = {
    workspace: "/tmp/project",
    key: "sk-ant-api03-1234567890abcdefghij",
    provider: {
      id: "anthropic",
      label: "Anthropic",
      kind: "anthropic" as const,
      baseUrl: "https://api.anthropic.com",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      model: "claude-sonnet-4-20250514",
      free: false,
      key: "sk-ant-api03-1234567890abcdefghij",
    },
    configuredProviders: [{ id: "anthropic", label: "Anthropic" }],
  };

  const seenUrls: string[] = [];
  const service = createAssistant({
    directory: dir,
    context: () => anthropicContext,
    fetch: (async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Response(anthropicSse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch,
  });

  const loaded = await service.call({ action: "load" });
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const chatId = randomUUID();

  // Pasting an API key into chat is refused before any network request.
  const leaked = await service.call({
    action: "send",
    workspace: loaded.workspace,
    seenMessages: 0,
    id: chatId,
    text: "My key is sk-proj-1234567890abcdefghij1234",
    consent: true,
  });
  expect(leaked.ok).toBe(false);
  expect(seenUrls).toHaveLength(0);

  const mismatchedProvider = await service.call({
    action: "send",
    workspace: loaded.workspace,
    seenMessages: 0,
    id: chatId,
    providerId: "openrouter",
    text: "Say hi",
    consent: true,
  });
  expect(mismatchedProvider.ok).toBe(false);
  expect(seenUrls).toHaveLength(0);

  const chunks: string[] = [];
  const sent = await service.call(
    {
      action: "send",
      workspace: loaded.workspace,
      seenMessages: 0,
      id: chatId,
      turnId: randomUUID(),
      text: "Say hi",
      consent: true,
    },
    (delta) => chunks.push(delta.text),
  );
  expect(sent.ok).toBe(true);
  if (!sent.ok) return;
  expect(seenUrls[0]).toContain("api.anthropic.com/v1/messages");
  expect(chunks.join("")).toBe("Hello from Claude");
  expect(sent.activeProvider).toEqual({
    id: "anthropic",
    label: "Anthropic",
    model: "claude-sonnet-4-20250514",
    free: false,
  });
  expect(sent.configuredProviders).toEqual([
    { id: "anthropic", label: "Anthropic" },
  ]);
});

test("settingsActions supports selecting providers, saving keys, switching active chat provider, and custom providers", async () => {
  let state: ModelSettingsState = {
    activeChatProvider: "openrouter",
    secureStorageAvailable: true,
    providers: [
      {
        id: "openrouter",
        label: "OpenRouter",
        kind: "openai-compatible",
        envVar: "OPENROUTER_API_KEY",
        baseUrl: "https://openrouter.ai/api/v1",
        keyPageHost: "openrouter.ai/settings/keys",
        placeholder: "sk-or-v1-…",
        keyHint: "Check your key: it must start with sk-or-v1-.",
        defaultModel: "openrouter/free",
        freeRoute: true,
        custom: false,
        configured: false,
        removable: false,
      },
      {
        id: "openai",
        label: "OpenAI",
        kind: "openai-compatible",
        envVar: "OPENAI_API_KEY",
        baseUrl: "https://api.openai.com/v1",
        keyPageHost: "platform.openai.com/api-keys",
        placeholder: "sk-…",
        keyHint: "Check your OpenAI key: it must start with sk-.",
        defaultModel: "gpt-4o-mini",
        freeRoute: false,
        custom: false,
        configured: false,
        removable: false,
      },
    ],
  };

  const openedPages: string[] = [];
  const bridge: DesktopModelSettings = {
    async hasKey(providerId = "openrouter") {
      return Boolean(
        state.providers.find((p) => p.id === providerId)?.configured,
      );
    },
    async setKey(key, providerId = "openrouter") {
      if (key !== null && !validateProviderKey(providerId, key))
        return "invalid";
      state = {
        ...state,
        providers: state.providers.map((p) =>
          p.id === providerId
            ? { ...p, configured: key !== null, removable: key !== null }
            : p,
        ),
      };
      return key === null ? "cleared" : "saved";
    },
    async openKeyPage(providerId = "openrouter") {
      openedPages.push(providerId);
      return true;
    },
    async listProviders() {
      return state;
    },
    async setActiveChatProvider(providerId) {
      state = { ...state, activeChatProvider: providerId };
      return true;
    },
    async addCustomProvider(input) {
      state = {
        ...state,
        providers: [
          ...state.providers,
          {
            id: "mistral",
            label: input.label,
            kind: input.kind,
            envVar: "MARS_PROVIDER_MISTRAL_API_KEY",
            baseUrl: input.baseUrl,
            placeholder: "Paste API key…",
            keyHint: "Paste a valid API key.",
            defaultModel: input.defaultModel,
            freeRoute: false,
            custom: true,
            configured: true,
            removable: true,
          },
        ],
      };
      return "saved";
    },
    async removeCustomProvider(providerId) {
      state = {
        ...state,
        providers: state.providers.filter((p) => p.id !== providerId),
      };
      return "cleared";
    },
  };

  const input = { value: "", disabled: false, focus() {} };
  const save = { disabled: false };
  const clear = { disabled: true };
  const status = { textContent: "" };

  const actions = settingsActions(bridge, { input, save, clear, status });
  await actions.initialize();
  actions.selectProvider("openai");
  await actions.openKeyPage();
  expect(openedPages).toEqual(["openai"]);
  expect(status.textContent).toContain("platform.openai.com/api-keys");

  await actions.apply("bad-key");
  expect(status.textContent).toContain("OpenAI");

  await actions.apply("sk-proj-valid-openai-key-123456");
  expect(status.textContent).toContain("secure storage");
  expect(clear.disabled).toBe(false);

  await actions.setActiveChatProvider("openai");
  expect(state.activeChatProvider).toBe("openai");
  expect(status.textContent).toContain("OpenAI");

  await actions.addCustomProvider({
    label: "Mistral",
    kind: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    defaultModel: "mistral-large-latest",
    apiKey: "mistral-key-123456",
  });
  expect(actions.selectedProviderId()).toBe("mistral");

  await actions.removeCustomProvider("mistral");
  expect(state.providers.some((p) => p.id === "mistral")).toBe(false);
});
