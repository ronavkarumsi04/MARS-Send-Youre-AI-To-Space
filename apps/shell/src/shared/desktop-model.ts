import { CHAT_MODEL_ID } from "./chat-model";

export const DESKTOP_MODEL_CHANNEL = "mars-shell:desktop-model";
export const WORKBENCH_CHANGED = "mars-shell:workbench-changed";

export type ProviderKind = "openai-compatible" | "anthropic";

export type ModelSettingsResult =
  | "refused"
  | "invalid"
  | "unavailable"
  | "cleared"
  | "saved"
  | "session";

export type DesktopProviderSpec = {
  id: string;
  label: string;
  kind: ProviderKind;
  envVar: string;
  keyPageHost: string;
  placeholder: string;
  keyHint: string;
  defaultModel: string;
  freeRoute: boolean;
};

export const DESKTOP_PROVIDERS: readonly DesktopProviderSpec[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openai-compatible",
    envVar: "OPENROUTER_API_KEY",
    keyPageHost: "openrouter.ai/settings/keys",
    placeholder: "sk-or-v1-…",
    keyHint: "Check your key: it must start with sk-or-v1-.",
    defaultModel: CHAT_MODEL_ID,
    freeRoute: false,
  },
  {
    id: "openai",
    label: "OpenAI",
    kind: "openai-compatible",
    envVar: "OPENAI_API_KEY",
    keyPageHost: "platform.openai.com/api-keys",
    placeholder: "sk-…",
    keyHint: "Check your OpenAI key: it must start with sk-.",
    defaultModel: "gpt-4o-mini",
    freeRoute: false,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    envVar: "ANTHROPIC_API_KEY",
    keyPageHost: "console.anthropic.com/settings/keys",
    placeholder: "sk-ant-…",
    keyHint: "Check your Anthropic key: it must start with sk-ant-.",
    defaultModel: "claude-sonnet-4-20250514",
    freeRoute: false,
  },
  {
    id: "xai",
    label: "Grok (xAI)",
    kind: "openai-compatible",
    envVar: "XAI_API_KEY",
    keyPageHost: "console.x.ai",
    placeholder: "xai-…",
    keyHint: "Check your Grok (xAI) key: it must start with xai-.",
    defaultModel: "grok-3-mini",
    freeRoute: false,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "openai-compatible",
    envVar: "DEEPSEEK_API_KEY",
    keyPageHost: "platform.deepseek.com/api_keys",
    placeholder: "sk-…",
    keyHint: "Check your DeepSeek key: it must start with sk-.",
    defaultModel: "deepseek-chat",
    freeRoute: false,
  },
  {
    id: "gemini",
    label: "Google Gemini",
    kind: "openai-compatible",
    envVar: "GEMINI_API_KEY",
    keyPageHost: "aistudio.google.com/apikey",
    placeholder: "AIza…",
    keyHint: "Check your Gemini key: it must start with AIza.",
    defaultModel: "gemini-2.5-flash",
    freeRoute: false,
  },
  {
    id: "groq",
    label: "Groq",
    kind: "openai-compatible",
    envVar: "GROQ_API_KEY",
    keyPageHost: "console.groq.com/keys",
    placeholder: "gsk_…",
    keyHint: "Check your Groq key: it must start with gsk_.",
    defaultModel: "llama-3.3-70b-versatile",
    freeRoute: false,
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    kind: "openai-compatible",
    envVar: "NVIDIA_API_KEY",
    keyPageHost: "build.nvidia.com",
    placeholder: "nvapi-…",
    keyHint: "Check your NVIDIA key: it must start with nvapi-.",
    defaultModel: "meta/llama-3.3-70b-instruct",
    freeRoute: false,
  },
  {
    id: "github-models",
    label: "GitHub Models",
    kind: "openai-compatible",
    envVar: "GITHUB_TOKEN",
    keyPageHost: "github.com/settings/tokens",
    placeholder: "ghp_… or github_pat_…",
    keyHint: "Check your GitHub token: paste it with no spaces.",
    defaultModel: "openai/gpt-4o-mini",
    freeRoute: false,
  },
];

export function findDesktopProvider(
  providerId: string,
): DesktopProviderSpec | undefined {
  return DESKTOP_PROVIDERS.find((provider) => provider.id === providerId);
}

export type CustomProviderMetadata = {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  defaultModel: string;
  apiKeyEnv: string;
};

export type CustomProviderInput = {
  label: string;
  id?: string;
  kind: ProviderKind;
  baseUrl: string;
  defaultModel: string;
  apiKey: string;
};

export type ProviderKeySummary = {
  id: string;
  label: string;
  kind: ProviderKind;
  envVar: string;
  baseUrl: string;
  keyPageHost?: string;
  placeholder: string;
  keyHint: string;
  defaultModel: string;
  freeRoute: boolean;
  custom: boolean;
  configured: boolean;
  removable: boolean;
};

export type ModelSettingsState = {
  providers: ProviderKeySummary[];
  activeChatProvider: string;
  secureStorageAvailable: boolean;
};

export type DesktopModelSettings = {
  hasKey(providerId?: string): Promise<boolean>;
  setKey(key: string | null, providerId?: string): Promise<ModelSettingsResult>;
  openKeyPage(providerId?: string): Promise<boolean>;
  listProviders?(): Promise<ModelSettingsState>;
  setActiveChatProvider?(providerId: string): Promise<boolean>;
  addCustomProvider?(input: CustomProviderInput): Promise<ModelSettingsResult>;
  removeCustomProvider?(providerId: string): Promise<ModelSettingsResult>;
};
