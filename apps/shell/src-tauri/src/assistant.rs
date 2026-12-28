use crate::{
    authority::WindowKind,
    commands::{payload, permits, stream_assistant, DesktopHost},
    events::{self, AssistantDelta},
    history::{
        redact, valid_uuid, valid_workspace, Chat, History, HistoryError, Message, Role,
        LOCAL_LIMIT,
    },
    windows::open_settings,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc, Mutex};
use tauri::{ipc::Request, Manager, WebviewWindow};

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Input {
    Load,
    Settings,
    Cancel {
        turn_id: String,
    },
    Send {
        workspace: String,
        id: String,
        turn_id: Option<String>,
        provider_id: Option<String>,
        seen_messages: usize,
        consent: bool,
        text: String,
    },
    Interact {
        workspace: String,
        id: String,
        turn_id: Option<String>,
        provider_id: Option<String>,
        seen_messages: usize,
        consent: bool,
        interaction: Value,
    },
}

#[derive(Default)]
pub(crate) struct ActiveTurn(Mutex<Option<Turn>>);

struct Turn {
    id: Option<String>,
    stopped: bool,
}

struct TurnGuard(Arc<ActiveTurn>);

impl Drop for TurnGuard {
    fn drop(&mut self) {
        *self.0 .0.lock().unwrap() = None;
    }
}

impl ActiveTurn {
    fn start(self: &Arc<Self>, id: Option<String>) -> Option<TurnGuard> {
        let mut active = self.0.lock().unwrap();
        if active.is_some() {
            return None;
        }
        *active = Some(Turn { id, stopped: false });
        Some(TurnGuard(self.clone()))
    }

    fn cancel(&self, id: &str) -> bool {
        let mut active = self.0.lock().unwrap();
        let Some(turn) = active.as_mut().filter(|t| t.id.as_deref() == Some(id)) else {
            return false;
        };
        turn.stopped = true;
        true
    }

    fn stopped(&self) -> bool {
        self.0.lock().unwrap().as_ref().is_some_and(|t| t.stopped)
    }

    // Serialize Stop with the point after which the reply can be committed.
    fn seal(&self) -> bool {
        let mut active = self.0.lock().unwrap();
        let turn = active.as_mut().expect("registered turn");
        turn.id = None;
        turn.stopped
    }
}

fn unavailable(message: &str) -> Value {
    json!({ "ok": false, "error": message })
}

fn reload(message: &str) -> Value {
    json!({ "ok": false, "error": message, "reloadHistory": true })
}

fn assistant(window: &WebviewWindow, mut value: Value, input: Input) -> Value {
    let host = window.state::<DesktopHost>();
    let generation = host.model_generation.load(Ordering::Acquire);
    let project = host.current_project();
    let workspace = project.id();
    let Ok(history) = History::new(&host.profile, &workspace) else {
        return unavailable("Chat history is unavailable.");
    };
    let active = host.settings.active();
    let providers: Vec<_> = host
        .settings
        .providers()
        .into_iter()
        .filter_map(|provider| {
            host.credentials
                .get(&provider.id)
                .filter(|key| !key.is_empty())
                .map(|key| (provider, key))
        })
        .collect();
    let mut known: Vec<_> = providers.iter().map(|(_, key)| key.clone()).collect();
    known.push(project.source.to_string_lossy().into_owned());
    known.push(host.profile.root().to_string_lossy().into_owned());
    let selected = crate::settings::resolve_chat_provider(&providers, &active);
    let Ok(mut sessions) = history.list(&known) else {
        return unavailable("Chat history could not be read. It has not been overwritten.");
    };
    let success = |sessions| {
        let mut response = json!({
            "ok": true, "workspace": workspace, "sessions": sessions, "configured": selected.is_some(), "canConfigure": true,
            "configuredProviders": providers.iter().map(|(provider, _)| json!({ "id": provider.id, "label": provider.label })).collect::<Vec<_>>(),
        });
        if let Some((provider, _)) = selected {
            response["activeProvider"] = json!({ "id": provider.id, "label": provider.label, "model": provider.default_model, "free": false });
        }
        response
    };
    let (id, turn_id, provider_id, seen) = match input {
        Input::Cancel { .. } => unreachable!(),
        Input::Load => return success(sessions),
        Input::Settings => {
            let _ = open_settings(window);
            return success(sessions);
        }
        Input::Send {
            workspace: requested,
            id,
            turn_id,
            provider_id,
            seen_messages,
            consent,
            text,
        } => {
            let trimmed = text.trim();
            if !consent
                || !valid_workspace(&requested)
                || !(1..=8_000).contains(&trimmed.encode_utf16().count())
            {
                return unavailable("Invalid Chat request.");
            }
            if redact(trimmed, &known) != trimmed {
                return unavailable("Remove credentials or private file paths before sending.");
            }
            if requested != workspace {
                return reload("Your project changed. Review this project's chat before sending.");
            }
            value["text"] = json!(trimmed);
            (id, turn_id, provider_id, seen_messages)
        }
        Input::Interact {
            workspace: requested,
            id,
            turn_id,
            provider_id,
            seen_messages,
            consent,
            interaction,
        } => {
            if !consent
                || !valid_workspace(&requested)
                || !interaction.as_object().is_some_and(|fields| {
                    fields.len() == 2
                        && fields.contains_key("action")
                        && fields
                            .get("messageIndex")
                            .and_then(Value::as_u64)
                            .is_some_and(|index| index <= 99)
                })
            {
                return unavailable("Invalid Chat request.");
            }
            let encoded = interaction.to_string();
            if redact(&encoded, &known) != encoded {
                return unavailable("Remove credentials or private file paths before sending.");
            }
            if requested != workspace {
                return reload("Your project changed. Review this project's chat before sending.");
            }
            (id, turn_id, provider_id, seen_messages)
        }
    };
    if !valid_uuid(&id)
        || turn_id.as_ref().is_some_and(|id| !valid_uuid(id))
        || provider_id
            .as_ref()
            .is_some_and(|id| !(1..=64).contains(&id.encode_utf16().count()))
        || seen > 100
    {
        return unavailable("Invalid Chat request.");
    }
    let Some((provider, key)) = selected else {
        return unavailable("Connect a provider API key to start chatting.");
    };
    if provider_id.as_ref().is_some_and(|id| *id != provider.id) {
        return reload("Active Chat provider changed. Review consent before sending.");
    }
    let existing = sessions.iter().position(|session| session.chat.id == id);
    if existing.map_or(0, |index| sessions[index].chat.messages.len()) != seen {
        return reload("Chat history changed. Review the conversation before sending your draft.");
    }
    if existing.is_none() && sessions.len() >= LOCAL_LIMIT {
        return unavailable("This workspace has reached its conversation limit.");
    }
    if seen > 98 {
        return unavailable("This conversation is full. Start a new chat.");
    }
    let mut chat = existing
        .map(|index| sessions.swap_remove(index).chat)
        .unwrap_or(Chat {
            id,
            title: String::new(),
            messages: Vec::new(),
        });
    let cancelled = || {
        host.assistant_turn.stopped() || generation != host.model_generation.load(Ordering::Acquire)
    };
    let result = stream_assistant(
        json!({
            "turn": value, "messages": chat.messages, "provider": provider, "key": key,
            "known": known,
        }),
        window.app_handle(),
        &project,
        cancelled,
        |text| {
            if let Some(delta) = turn_id
                .as_deref()
                .and_then(|id| AssistantDelta::new(id, &text, &known))
            {
                if !cancelled() {
                    let _ = events::emit(window, events::ASSISTANT_DELTA, delta);
                }
            }
        },
    );
    if host.assistant_turn.stopped() {
        return unavailable("Reply stopped.");
    }
    if cancelled() || !permits(window, WindowKind::Primary, false, false) {
        return unavailable("Model settings or project changed. Please retry.");
    }
    let Ok(result) = result else {
        record_setup(window, "setup-provider-error");
        return unavailable("The provider did not reply. Your draft has been kept.");
    };
    if result["sensitive"] == true {
        return unavailable("Remove credentials or private file paths before sending.");
    }
    if result["invalid"] == true {
        return unavailable("This action is not available for this card.");
    }
    if result["contextLimit"] == true {
        return unavailable("This conversation has reached its context limit. Start a new chat.");
    }
    let (Some(text), Some(reply)) = (
        result["text"].as_str(),
        result["reply"]
            .as_str()
            .filter(|reply| !reply.trim().is_empty()),
    ) else {
        return unavailable("The provider did not reply. Your draft has been kept.");
    };
    if seen == 0 {
        let mut length = 0;
        chat.title = text
            .chars()
            .take_while(|c| {
                length += c.len_utf16();
                length <= 100
            })
            .collect();
    }
    chat.messages.push(Message {
        role: Role::User,
        content: text.into(),
        interaction: value.get("interaction").cloned(),
    });
    chat.messages.push(Message {
        role: Role::Assistant,
        content: reply.into(),
        interaction: None,
    });
    if host.assistant_turn.seal() {
        return unavailable("Reply stopped.");
    }
    match history.commit_turn(chat, seen, &known) {
        Ok(sessions) => {
            record_setup(window, "setup-replied");
            success(sessions)
        }
        Err(HistoryError::Stale) => {
            reload("Chat history changed. Review the conversation before sending your draft.")
        }
        Err(_) => unavailable("Could not save Chat history. Your draft has been kept."),
    }
}

fn record_setup(window: &WebviewWindow, action: &str) {
    let host = window.state::<DesktopHost>();
    let Ok(_gate) = host.journal_gate.try_lock() else {
        return;
    };
    let _ = crate::commands::run_service(action, Value::Null, window.app_handle());
}

#[tauri::command]
pub(crate) async fn assistant_request(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, ()> {
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(unavailable("The desktop host refused the Chat request."));
    }
    let Some(value) = payload(&request).cloned() else {
        return Ok(unavailable("Invalid Chat request."));
    };
    let Ok(input) = serde_json::from_value::<Input>(value.clone()) else {
        return Ok(unavailable("Invalid Chat request."));
    };
    let host = window.state::<DesktopHost>();
    let guard = match &input {
        Input::Cancel { turn_id } => {
            return Ok(json!(
                valid_uuid(turn_id) && host.assistant_turn.cancel(turn_id)
            ))
        }
        Input::Send { turn_id, .. } | Input::Interact { turn_id, .. } => {
            let Some(guard) = host.assistant_turn.start(turn_id.clone()) else {
                return Ok(unavailable("A reply is already in progress. Please wait."));
            };
            Some(guard)
        }
        _ => None,
    };
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let result = assistant(&window, value, input);
        if guard.is_some() && window.state::<DesktopHost>().assistant_turn.seal() {
            return unavailable("Reply stopped.");
        }
        result
    })
    .await
    .unwrap_or_else(|_| unavailable("Chat is unavailable.")))
}

#[tauri::command]
pub(crate) async fn assistant_setup(window: WebviewWindow) -> Option<Value> {
    if !permits(&window, WindowKind::Primary, false, false) {
        return None;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let host = window.state::<DesktopHost>();
        let _gate = host.journal_gate.lock().ok()?;
        crate::commands::run_service("setup", Value::Null, window.app_handle()).ok()
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_targets_only_the_matching_uncommitted_turn() {
        let active = Arc::new(ActiveTurn::default());
        let first = active.start(Some("first".into())).unwrap();
        assert!(!active.cancel("other"));
        assert!(!active.stopped());
        assert!(active.cancel("first"));
        assert!(active.stopped());
        assert!(active.seal());
        drop(first);
        let _next = active.start(Some("next".into())).unwrap();
        assert!(!active.cancel("first"));
        assert!(!active.seal());
        assert!(!active.cancel("next"));
        assert!(active.start(None).is_none());
    }
}
