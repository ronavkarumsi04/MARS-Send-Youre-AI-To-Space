use crate::{
    authority::WindowKind,
    commands::{payload, permits, DesktopHost},
    keychain::StorageOutcome,
    profile::TauriProfilePaths,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, io::Write, path::PathBuf, sync::Mutex};
use tauri::{ipc::Request, Manager, Url, WebviewWindow};
use uuid::Uuid;

const DEFAULT_PROVIDER: &str = "openrouter";
const CUSTOM_LIMIT: usize = 20;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ProviderKind {
    OpenaiCompatible,
    Anthropic,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Provider {
    pub id: String,
    pub label: String,
    kind: ProviderKind,
    pub base_url: String,
    pub default_model: String,
    pub env_var: String,
}

struct Builtin {
    id: &'static str,
    label: &'static str,
    env: &'static str,
    base: &'static str,
    key_page: &'static str,
    model: &'static str,
    prefix: &'static str,
    min: usize,
}

const BUILTINS: &[Builtin] = &[
    Builtin {
        id: "openrouter",
        label: "OpenRouter",
        env: "OPENROUTER_API_KEY",
        base: "https://openrouter.ai/api/v1",
        key_page: "openrouter.ai/settings/keys",
        model: "openai/gpt-4.1-mini",
        prefix: "sk-or-v1-",
        min: 1,
    },
    Builtin {
        id: "openai",
        label: "OpenAI",
        env: "OPENAI_API_KEY",
        base: "https://api.openai.com/v1",
        key_page: "platform.openai.com/api-keys",
        model: "gpt-4o-mini",
        prefix: "sk-",
        min: 10,
    },
    Builtin {
        id: "anthropic",
        label: "Anthropic",
        env: "ANTHROPIC_API_KEY",
        base: "https://api.anthropic.com",
        key_page: "console.anthropic.com/settings/keys",
        model: "claude-sonnet-4-20250514",
        prefix: "sk-ant-",
        min: 10,
    },
    Builtin {
        id: "xai",
        label: "Grok (xAI)",
        env: "XAI_API_KEY",
        base: "https://api.x.ai/v1",
        key_page: "console.x.ai/api-keys",
        model: "grok-3-mini",
        prefix: "xai-",
        min: 10,
    },
    Builtin {
        id: "deepseek",
        label: "DeepSeek",
        env: "DEEPSEEK_API_KEY",
        base: "https://api.deepseek.com/v1",
        key_page: "platform.deepseek.com/api_keys",
        model: "deepseek-chat",
        prefix: "sk-",
        min: 10,
    },
    Builtin {
        id: "gemini",
        label: "Google Gemini",
        env: "GEMINI_API_KEY",
        base: "https://generativelanguage.googleapis.com/v1beta/openai",
        key_page: "aistudio.google.com/apikey",
        model: "gemini-2.5-flash",
        prefix: "AIza",
        min: 10,
    },
    Builtin {
        id: "groq",
        label: "Groq",
        env: "GROQ_API_KEY",
        base: "https://api.groq.com/openai/v1",
        key_page: "console.groq.com/keys",
        model: "llama-3.3-70b-versatile",
        prefix: "gsk_",
        min: 10,
    },
    Builtin {
        id: "nvidia",
        label: "NVIDIA NIM",
        env: "NVIDIA_API_KEY",
        base: "https://integrate.api.nvidia.com/v1",
        key_page: "build.nvidia.com/keys",
        model: "meta/llama-3.3-70b-instruct",
        prefix: "nvapi-",
        min: 10,
    },
    Builtin {
        id: "github-models",
        label: "GitHub Models",
        env: "GITHUB_TOKEN",
        base: "https://models.github.ai/inference",
        key_page: "github.com/settings/tokens",
        model: "openai/gpt-4o-mini",
        prefix: "",
        min: 10,
    },
];

fn builtin(id: &str) -> Option<&'static Builtin> {
    BUILTINS.iter().find(|provider| provider.id == id)
}

impl Builtin {
    fn spec(&self) -> Provider {
        Provider {
            id: self.id.into(),
            label: self.label.into(),
            kind: if self.id == "anthropic" {
                ProviderKind::Anthropic
            } else {
                ProviderKind::OpenaiCompatible
            },
            base_url: self.base.into(),
            default_model: self.model.into(),
            env_var: self.env.into(),
        }
    }
}

fn validate_key(provider: &str, key: &str) -> bool {
    if key.is_empty() || key.len() > 512 || !key.bytes().all(|c| c.is_ascii_graphic()) {
        return false;
    }
    let Some(builtin) = builtin(provider) else {
        return true;
    };
    let Some(rest) = key.strip_prefix(builtin.prefix) else {
        return false;
    };
    rest.len() >= builtin.min
        && (builtin.prefix.is_empty()
            || rest
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CustomProviderInput {
    label: String,
    id: Option<String>,
    kind: ProviderKind,
    base_url: String,
    default_model: String,
    api_key: String,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 48
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_')
}

fn valid_url(raw: &str) -> bool {
    if raw.encode_utf16().count() > 256 {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.query().is_none()
        && match url.scheme() {
            "https" => true,
            "http" => match url.host_str() {
                Some("localhost" | "[::1]") => true,
                Some(host) => host
                    .parse::<std::net::Ipv4Addr>()
                    .is_ok_and(|ip| ip.is_loopback()),
                None => false,
            },
            _ => false,
        }
}

impl CustomProviderInput {
    fn validate(self) -> Option<(Provider, String)> {
        let label = self.label.trim();
        let model = self.default_model.trim();
        if !(1..=60).contains(&label.encode_utf16().count())
            || !(1..=160).contains(&model.encode_utf16().count())
            || !valid_url(&self.base_url)
        {
            return None;
        }
        let id = self
            .id
            .unwrap_or_else(|| {
                label
                    .to_ascii_lowercase()
                    .split(|c: char| !c.is_ascii_alphanumeric())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("-")
                    .chars()
                    .take(48)
                    .collect()
            })
            .trim()
            .to_ascii_lowercase();
        if !valid_id(&id) || builtin(&id).is_some() || !validate_key(&id, &self.api_key) {
            return None;
        }
        let env_var = format!(
            "MARS_PROVIDER_{}_API_KEY",
            id.to_ascii_uppercase().replace('-', "_")
        );
        Some((
            Provider {
                id,
                label: label.into(),
                kind: self.kind,
                base_url: self.base_url,
                default_model: model.into(),
                env_var,
            },
            self.api_key,
        ))
    }
}

pub(crate) fn import_provider(
    id: String,
    label: String,
    kind: &str,
    base_url: String,
    default_model: String,
) -> Option<Provider> {
    let kind = match kind {
        "openai-compatible" => ProviderKind::OpenaiCompatible,
        "anthropic" => ProviderKind::Anthropic,
        _ => return None,
    };
    if !valid_id(&id)
        || builtin(&id).is_some()
        || !(1..=60).contains(&label.encode_utf16().count())
        || !(1..=160).contains(&default_model.encode_utf16().count())
        || !valid_url(&base_url)
        || [&id, &label, &base_url, &default_model]
            .iter()
            .any(|text| crate::history::redact(text, &[]) != **text)
    {
        return None;
    }
    let env_var = format!(
        "MARS_PROVIDER_{}_API_KEY",
        id.to_ascii_uppercase().replace('-', "_")
    );
    Some(Provider {
        id,
        label,
        kind,
        base_url,
        default_model,
        env_var,
    })
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Preferences {
    active_chat_provider: String,
    custom: Vec<Provider>,
    #[serde(default)]
    session_only: Vec<String>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            active_chat_provider: DEFAULT_PROVIDER.into(),
            custom: Vec::new(),
            session_only: Vec::new(),
        }
    }
}

pub(crate) struct Settings {
    path: PathBuf,
    pub(crate) gate: Mutex<()>,
}

impl Preferences {
    pub(crate) fn merge_electron(
        &mut self,
        active: Option<String>,
        providers: Vec<Provider>,
        fresh: bool,
    ) -> bool {
        let previous_len = self.custom.len();
        for provider in providers {
            if self.custom.len() < CUSTOM_LIMIT
                && !self
                    .custom
                    .iter()
                    .any(|p| p.id == provider.id || p.env_var == provider.env_var)
            {
                self.custom.push(provider);
            }
        }
        if let Some(id) = active.filter(|id| {
            fresh && (builtin(id).is_some() || self.custom.iter().any(|p| p.id == *id))
        }) {
            self.active_chat_provider = id;
            return true;
        }
        self.custom.len() != previous_len
    }
}

impl Settings {
    pub fn new(profile: &TauriProfilePaths) -> Self {
        Self {
            path: profile.root().join("model-settings.json"),
            gate: Mutex::new(()),
        }
    }

    fn read(&self) -> Option<Preferences> {
        let _access = crate::migration::profile_access();
        match fs::symlink_metadata(&self.path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Some(Preferences::default())
            }
            Ok(metadata) if metadata.is_file() && metadata.len() <= 64 * 1024 => {
                serde_json::from_slice(&fs::read(&self.path).ok()?).ok()
            }
            _ => None,
        }
    }

    fn save(&self, preferences: &Preferences) -> std::io::Result<()> {
        let temp = self.path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| {
            let mut file = options.open(&temp)?;
            file.write_all(&serde_json::to_vec(preferences)?)?;
            file.sync_all()?;
            fs::rename(&temp, &self.path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }

    pub(crate) fn providers(&self) -> Vec<Provider> {
        let mut providers: Vec<_> = BUILTINS.iter().map(Builtin::spec).collect();
        if let Some(prefs) = self.read() {
            providers.extend(prefs.custom);
        }
        providers
    }

    pub(crate) fn active(&self) -> String {
        self.read()
            .map_or_else(|| DEFAULT_PROVIDER.into(), |p| p.active_chat_provider)
    }
}

async fn change(window: &WebviewWindow, restart_workbench: bool) {
    let host = window.state::<DesktopHost>();
    host.model_generation
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    if let Some(primary) = window
        .app_handle()
        .get_webview_window(WindowKind::Primary.label())
    {
        if !restart_workbench {
            let _ = crate::events::emit(&primary, crate::events::WORKBENCH_CHANGED, ());
            return;
        }
        let _ = tauri::async_runtime::spawn_blocking(move || {
            crate::project::reconnect(&primary, None, || Ok(()))
        })
        .await;
    }
}

fn exists(host: &DesktopHost, id: &str) -> bool {
    host.settings.providers().iter().any(|p| p.id == id)
}

fn setting_id(value: &Value) -> Option<&str> {
    if value.is_null() {
        Some(DEFAULT_PROVIDER)
    } else {
        value.as_str()
    }
}

#[tauri::command]
pub(crate) fn model_settings_close(window: WebviewWindow) {
    if permits(&window, WindowKind::Settings, false, false) {
        let _ = window.close();
    }
}

#[tauri::command]
pub(crate) async fn model_settings_has_key(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<bool, ()> {
    if !permits(&window, WindowKind::Settings, false, false) {
        return Ok(false);
    }
    let host = window.state::<DesktopHost>();
    Ok(payload(&request)
        .and_then(setting_id)
        .is_some_and(|id| exists(&host, id) && host.credentials.has_key(id)))
}

#[tauri::command]
pub(crate) async fn model_settings_set_key(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, ()> {
    if !permits(&window, WindowKind::Settings, false, false) {
        return Ok(json!("refused"));
    }
    let host = window.state::<DesktopHost>();
    let Some(fields) = payload(&request).and_then(Value::as_object) else {
        return Ok(json!("invalid"));
    };
    if !fields
        .keys()
        .all(|key| matches!(key.as_str(), "key" | "providerId"))
    {
        return Ok(json!("invalid"));
    }
    let Some(id) = fields
        .get("providerId")
        .map_or(Some(DEFAULT_PROVIDER), Value::as_str)
    else {
        return Ok(json!("invalid"));
    };
    let key = match fields.get("key") {
        Some(Value::Null) => None,
        Some(Value::String(key)) if validate_key(id, key) => Some(key.as_str()),
        _ => return Ok(json!("invalid")),
    };
    let _gate = host.settings.gate.lock().unwrap_or_else(|e| e.into_inner());
    if !exists(&host, id) {
        return Ok(json!("invalid"));
    }
    if key.is_some() && builtin(id).is_none() {
        let Some(mut preferences) = host.settings.read() else {
            return Ok(json!("unavailable"));
        };
        // Fail closed if a durable write succeeds but metadata cannot be updated.
        if preferences.session_only.iter().any(|item| item == id) {
            preferences.session_only.retain(|item| item != id);
            if host.settings.save(&preferences).is_err() {
                return Ok(json!("unavailable"));
            }
            let outcome = host.credentials.set(id, key);
            if outcome == StorageOutcome::Session {
                preferences.session_only.push(id.into());
                host.settings.save(&preferences).map_err(|_| ())?;
            }
            drop(_gate);
            change(&window, true).await;
            return Ok(json!(outcome));
        }
    }
    let outcome = host.credentials.set(id, key);
    drop(_gate);
    change(&window, true).await;
    Ok(json!(outcome))
}

#[tauri::command]
pub(crate) async fn model_settings_open_key_page(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<bool, ()> {
    if !permits(&window, WindowKind::Settings, false, false) {
        return Ok(false);
    }
    let opened = payload(&request)
        .and_then(setting_id)
        .and_then(builtin)
        .is_some_and(|provider| {
            open::that_detached(format!("https://{}", provider.key_page)).is_ok()
        });
    Ok(opened)
}

#[tauri::command]
pub(crate) async fn model_settings_list_providers(window: WebviewWindow) -> Value {
    if !permits(&window, WindowKind::Settings, false, false) {
        return json!({ "providers": [], "activeChatProvider": DEFAULT_PROVIDER, "secureStorageAvailable": false });
    }
    let host = window.state::<DesktopHost>();
    let providers: Vec<_> = host
        .settings
        .providers()
        .into_iter()
        .map(|provider| {
            let configured = host.credentials.has_key(&provider.id);
            let built = builtin(&provider.id);
            let mut summary = json!(provider);
            summary["configured"] = json!(configured);
            summary["removable"] = json!(configured);
            summary["custom"] = json!(built.is_none());
            summary["freeRoute"] = json!(false);
            summary["placeholder"] =
                json!(built.map_or("API key".into(), |b| format!("{}…", b.prefix)));
            summary["keyHint"] = json!("Paste the key issued by this provider.");
            if let Some(built) = built {
                summary["keyPageHost"] = json!(built.key_page);
            }
            summary
        })
        .collect();
    json!({ "providers": providers, "activeChatProvider": host.settings.active(), "secureStorageAvailable": host.credentials.secure_storage_available() })
}

#[tauri::command]
pub(crate) async fn model_settings_set_active_chat_provider(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<bool, ()> {
    if !permits(&window, WindowKind::Settings, false, false) {
        return Ok(false);
    }
    let Some(id) = payload(&request).and_then(Value::as_str) else {
        return Ok(false);
    };
    let host = window.state::<DesktopHost>();
    let _gate = host.settings.gate.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut preferences) = host.settings.read() else {
        return Ok(false);
    };
    if !exists(&host, id) || !host.credentials.has_key(id) {
        return Ok(false);
    }
    preferences.active_chat_provider = id.into();
    if host.settings.save(&preferences).is_err() {
        return Ok(false);
    }
    drop(_gate);
    change(&window, false).await;
    Ok(true)
}

#[tauri::command]
pub(crate) async fn model_settings_add_custom_provider(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, ()> {
    if !permits(&window, WindowKind::Settings, false, false) {
        return Ok(json!("refused"));
    }
    let Some((provider, key)) = payload(&request)
        .cloned()
        .and_then(|value| serde_json::from_value::<CustomProviderInput>(value).ok())
        .and_then(CustomProviderInput::validate)
    else {
        return Ok(json!("invalid"));
    };
    let host = window.state::<DesktopHost>();
    let _gate = host.settings.gate.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut preferences) = host.settings.read() else {
        return Ok(json!("unavailable"));
    };
    if preferences.custom.len() >= CUSTOM_LIMIT
        || preferences
            .custom
            .iter()
            .any(|item| item.id == provider.id || item.env_var == provider.env_var)
    {
        return Ok(json!("invalid"));
    }
    let id = provider.id.clone();
    preferences.custom.push(provider);
    if host.settings.save(&preferences).is_err() {
        return Ok(json!("unavailable"));
    }
    let outcome = host.credentials.set(&id, Some(&key));
    if outcome == StorageOutcome::Session {
        preferences.session_only.push(id);
        host.settings.save(&preferences).map_err(|_| ())?;
    }
    drop(_gate);
    change(&window, true).await;
    Ok(json!(outcome))
}

#[tauri::command]
pub(crate) async fn model_settings_remove_custom_provider(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, ()> {
    if !permits(&window, WindowKind::Settings, false, false) {
        return Ok(json!("refused"));
    }
    let Some(id) = payload(&request).and_then(Value::as_str) else {
        return Ok(json!("invalid"));
    };
    let host = window.state::<DesktopHost>();
    let _gate = host.settings.gate.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut preferences) = host.settings.read() else {
        return Ok(json!("unavailable"));
    };
    let Some(index) = preferences
        .custom
        .iter()
        .position(|provider| provider.id == id)
    else {
        return Ok(json!("invalid"));
    };
    let outcome = host.credentials.set(id, None);
    if outcome != StorageOutcome::Cleared && !preferences.session_only.iter().any(|item| item == id)
    {
        return Ok(json!(outcome));
    }
    preferences.session_only.retain(|item| item != id);
    preferences.custom.remove(index);
    if preferences.active_chat_provider == id {
        preferences.active_chat_provider = DEFAULT_PROVIDER.into();
    }
    if host.settings.save(&preferences).is_err() {
        return Ok(json!("unavailable"));
    }
    drop(_gate);
    change(&window, true).await;
    Ok(json!(StorageOutcome::Cleared))
}
