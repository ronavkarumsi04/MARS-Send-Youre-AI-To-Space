import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  type CustomProviderInput,
  type CustomProviderMetadata,
  DESKTOP_PROVIDERS,
  findDesktopProvider,
  type ProviderKind,
} from "../shared/desktop-model";

const MAX_KEY_LENGTH = 512;
const MAX_CUSTOM_PROVIDERS = 20;

export type DesktopProviderEndpoint = {
  baseUrl: string;
  keyPageUrl: string;
};

export const DESKTOP_PROVIDER_ENDPOINTS: Readonly<
  Record<string, DesktopProviderEndpoint>
> = {
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    keyPageUrl: "https://openrouter.ai/settings/keys",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    keyPageUrl: "https://platform.openai.com/api-keys",
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com",
    keyPageUrl: "https://console.anthropic.com/settings/keys",
  },
  xai: {
    baseUrl: "https://api.x.ai/v1",
    keyPageUrl: "https://console.x.ai",
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    keyPageUrl: "https://platform.deepseek.com/api_keys",
  },
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyPageUrl: "https://aistudio.google.com/apikey",
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    keyPageUrl: "https://console.groq.com/keys",
  },
  nvidia: {
    baseUrl: "https://integrate.api.nvidia.com/v1",
    keyPageUrl: "https://build.nvidia.com",
  },
  "github-models": {
    baseUrl: "https://models.github.ai/inference",
    keyPageUrl: "https://github.com/settings/tokens",
  },
};

export function desktopProviderEndpoint(
  providerId: string,
): DesktopProviderEndpoint | undefined {
  return DESKTOP_PROVIDER_ENDPOINTS[providerId];
}

const PROVIDER_KEY_PATTERNS: Record<string, RegExp> = {
  openrouter: /^sk-or-v1-[A-Za-z0-9_-]+$/,
  openai: /^sk-[A-Za-z0-9_-]{10,}$/,
  anthropic: /^sk-ant-[A-Za-z0-9_-]{10,}$/,
  xai: /^xai-[A-Za-z0-9_-]{10,}$/,
  deepseek: /^sk-[A-Za-z0-9_-]{10,}$/,
  gemini: /^AIza[A-Za-z0-9_-]{10,}$/,
  groq: /^gsk_[A-Za-z0-9_-]{10,}$/,
  nvidia: /^nvapi-[A-Za-z0-9_-]{10,}$/,
  "github-models": /^[\x21-\x7e]{10,512}$/,
};

const GENERIC_KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;

const CHAT_KEY_LEAK_PATTERNS: ReadonlyArray<{
  label: string;
  pattern: RegExp;
}> = [
  {
    label: "OpenRouter",
    pattern: /(?:^|[^A-Za-z0-9_-])sk-or-v1-[A-Za-z0-9_-]{20,}/,
  },
  {
    label: "Anthropic",
    pattern: /(?:^|[^A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/,
  },
  {
    label: "OpenAI",
    pattern:
      /(?:^|[^A-Za-z0-9_-])sk-(?:(?:proj|svcacct)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})/,
  },
  { label: "Grok (xAI)", pattern: /(?:^|[^A-Za-z0-9_-])xai-[A-Za-z0-9_-]{20,}/ },
  { label: "Groq", pattern: /(?:^|[^A-Za-z0-9_-])gsk_[A-Za-z0-9_-]{20,}/ },
  {
    label: "Google Gemini",
    pattern: /(?:^|[^A-Za-z0-9_-])AIza[A-Za-z0-9_-]{20,}/,
  },
  { label: "NVIDIA", pattern: /(?:^|[^A-Za-z0-9_-])nvapi-[A-Za-z0-9_-]{20,}/ },
  {
    label: "GitHub",
    pattern:
      /(?:^|[^A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/,
  },
];

export const CustomProviderMetadataSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
    label: z.string().trim().min(1).max(60),
    kind: z.enum(["openai-compatible", "anthropic"]),
    baseUrl: z.string().url().max(256),
    defaultModel: z.string().trim().min(1).max(160),
    apiKeyEnv: z.string().regex(/^MARS_PROVIDER_[A-Z0-9_]{1,48}_API_KEY$/),
  })
  .strict();

const StoredKeysSchema = z
  .object({
    version: z.literal(1),
    keys: z.record(z.string().min(1).max(64), z.string().min(1).max(512)),
  })
  .strict();

const CustomProvidersFileSchema = z
  .object({
    version: z.literal(1),
    providers: z.array(CustomProviderMetadataSchema).max(MAX_CUSTOM_PROVIDERS),
  })
  .strict();

const ModelPreferencesSchema = z
  .object({
    version: z.literal(1),
    activeChatProvider: z.string().min(1).max(64).optional(),
  })
  .strict();

export type KeyCipher = {
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
};

/** A stored key can be removed even if this login cannot decrypt it. */
export async function hasRemovableKey(
  path: string,
  sessionKey?: string,
): Promise<boolean> {
  if (sessionKey) return true;
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

export function validateProviderKey(providerId: string, key: unknown): boolean {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH
  )
    return false;
  const pattern = PROVIDER_KEY_PATTERNS[providerId] ?? GENERIC_KEY_PATTERN;
  return pattern.test(key);
}

/** Detects common provider API key formats accidentally pasted into chat. */
export function detectApiKeyInText(text: string): string | undefined {
  for (const entry of CHAT_KEY_LEAK_PATTERNS) {
    if (entry.pattern.test(text)) return entry.label;
  }
  return undefined;
}

export function isAllowedProviderBaseUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]"
    );
  }
  return false;
}

export function customProviderEnvVar(providerId: string): string {
  const normalized = providerId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return `MARS_PROVIDER_${normalized || "CUSTOM"}_API_KEY`;
}

export function normalizeCustomProviderId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function parseCustomProviderInput(
  raw: unknown,
  existingIds: ReadonlySet<string>,
):
  | { ok: true; metadata: CustomProviderMetadata; apiKey: string }
  | { ok: false } {
  if (!raw || typeof raw !== "object") return { ok: false };
  const input = raw as Partial<CustomProviderInput>;
  const label = typeof input.label === "string" ? input.label.trim() : "";
  const id = normalizeCustomProviderId(
    typeof input.id === "string" && input.id.trim() ? input.id : label,
  );
  const kind: ProviderKind | undefined =
    input.kind === "openai-compatible" || input.kind === "anthropic"
      ? input.kind
      : undefined;
  const baseUrl =
    typeof input.baseUrl === "string"
      ? input.baseUrl.trim().replace(/\/+$/, "")
      : "";
  const defaultModel =
    typeof input.defaultModel === "string" ? input.defaultModel.trim() : "";
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";

  if (!label || !id || !kind || !defaultModel) return { ok: false };
  if (findDesktopProvider(id) || existingIds.has(id)) return { ok: false };
  if (!isAllowedProviderBaseUrl(baseUrl)) return { ok: false };
  if (!validateProviderKey(id, apiKey)) return { ok: false };

  const metadata: CustomProviderMetadata = {
    id,
    label,
    kind,
    baseUrl,
    defaultModel,
    apiKeyEnv: customProviderEnvVar(id),
  };
  if (!CustomProviderMetadataSchema.safeParse(metadata).success)
    return { ok: false };
  return { ok: true, metadata, apiKey };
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

export async function loadProviderKeys(options: {
  keysFile: string;
  legacyOpenRouterKeyFile: string;
  cipher?: KeyCipher | undefined;
}): Promise<Record<string, string>> {
  const keys: Record<string, string> = {};
  if (!options.cipher) return keys;
  try {
    const raw = options.cipher.decryptString(await readFile(options.keysFile));
    const parsed = StoredKeysSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      for (const [id, value] of Object.entries(parsed.data.keys)) {
        if (value.trim()) keys[id] = value;
      }
    }
  } catch {
    // Missing or unreadable multi-provider keystore.
  }
  if (!keys.openrouter) {
    try {
      const legacy = options.cipher.decryptString(
        await readFile(options.legacyOpenRouterKeyFile),
      );
      if (legacy.trim()) keys.openrouter = legacy;
    } catch {
      // Missing or unreadable legacy key file.
    }
  }
  return keys;
}

export async function saveProviderKeys(options: {
  keysFile: string;
  legacyOpenRouterKeyFile: string;
  keys: Record<string, string>;
  cipher: KeyCipher;
}): Promise<void> {
  const entries = Object.fromEntries(
    Object.entries(options.keys).filter(([, value]) => value.trim().length > 0),
  );
  if (Object.keys(entries).length === 0) {
    await rm(options.keysFile, { force: true });
    await rm(options.legacyOpenRouterKeyFile, { force: true });
    return;
  }
  const payload = JSON.stringify(
    StoredKeysSchema.parse({ version: 1, keys: entries }),
  );
  await replacePrivate(options.keysFile, options.cipher.encryptString(payload));
  await rm(options.legacyOpenRouterKeyFile, { force: true });
}

export async function loadCustomProviders(
  filePath: string,
): Promise<CustomProviderMetadata[]> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = CustomProvidersFileSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.providers : [];
  } catch {
    return [];
  }
}

export async function saveCustomProviders(
  filePath: string,
  providers: CustomProviderMetadata[],
): Promise<void> {
  const payload = CustomProvidersFileSchema.parse({ version: 1, providers });
  await replacePrivate(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

export async function loadActiveChatProvider(
  filePath: string,
): Promise<string | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = ModelPreferencesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.activeChatProvider : undefined;
  } catch {
    return undefined;
  }
}

export async function saveActiveChatProvider(
  filePath: string,
  providerId: string | undefined,
): Promise<void> {
  const payload = ModelPreferencesSchema.parse({
    version: 1,
    ...(providerId ? { activeChatProvider: providerId } : {}),
  });
  await replacePrivate(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

/** Resolves the env-var map to pass to the local workbench for all configured providers. */
export function buildProviderEnvVars(
  keys: Readonly<Record<string, string>>,
  customProviders: readonly CustomProviderMetadata[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const provider of DESKTOP_PROVIDERS) {
    const key = keys[provider.id];
    if (key) env[provider.envVar] = key;
  }
  for (const provider of customProviders) {
    const key = keys[provider.id];
    if (key) env[provider.apiKeyEnv] = key;
  }
  return env;
}

/** Detects configured provider keys from process.env in attach mode. */
export function detectEnvProviderKeys(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const found: Record<string, string> = {};
  for (const provider of DESKTOP_PROVIDERS) {
    const value = env[provider.envVar]?.trim();
    if (value) found[provider.id] = value;
  }
  return found;
}

export type ActiveChatProviderTarget = {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKeyEnv: string;
  model: string;
  free: boolean;
  key: string;
};

/** Picks the active chat provider from configured keys, honoring preference if available. */
export function resolveActiveChatProvider(
  keys: Readonly<Record<string, string>>,
  customProviders: readonly CustomProviderMetadata[],
  preferredId?: string,
): ActiveChatProviderTarget | undefined {
  const lookup = (providerId: string): ActiveChatProviderTarget | undefined => {
    const key = keys[providerId];
    if (!key) return undefined;
    const builtin = findDesktopProvider(providerId);
    const endpoint = desktopProviderEndpoint(providerId);
    if (builtin && endpoint) {
      return {
        id: builtin.id,
        label: builtin.label,
        kind: builtin.kind,
        baseUrl: endpoint.baseUrl,
        apiKeyEnv: builtin.envVar,
        model: builtin.defaultModel,
        free: builtin.freeRoute,
        key,
      };
    }
    const custom = customProviders.find((item) => item.id === providerId);
    if (custom) {
      return {
        id: custom.id,
        label: custom.label,
        kind: custom.kind,
        baseUrl: custom.baseUrl,
        apiKeyEnv: custom.apiKeyEnv,
        model: custom.defaultModel,
        free: false,
        key,
      };
    }
    return undefined;
  };

  if (preferredId) {
    const preferred = lookup(preferredId);
    if (preferred) return preferred;
  }
  for (const provider of DESKTOP_PROVIDERS) {
    const target = lookup(provider.id);
    if (target) return target;
  }
  for (const provider of customProviders) {
    const target = lookup(provider.id);
    if (target) return target;
  }
  return undefined;
}
