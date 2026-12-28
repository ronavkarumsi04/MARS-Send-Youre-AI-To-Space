use crate::{
    authority::WindowKind,
    commands::{payload, permits, run_service, Busy, DesktopHost},
    profile::TauriProfilePaths,
    windows::{secondary_window, ADAPTER},
};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex,
    },
};
use tauri::{ipc::Request, Manager, WebviewWindow, WindowEvent};

pub(crate) struct AccountState {
    startup: AtomicBool,
    busy: AtomicBool,
    prompt: Mutex<Option<mpsc::Sender<Option<String>>>>,
    current: Mutex<Option<String>>,
}

impl AccountState {
    pub(crate) fn new(profile: &TauriProfilePaths) -> Self {
        let registry = profile.root().join("local-account/desktop-accounts.json");
        Self {
            startup: AtomicBool::new(std::fs::symlink_metadata(registry).is_ok()),
            busy: AtomicBool::new(false),
            prompt: Mutex::new(None),
            current: Mutex::new(None),
        }
    }

    pub(crate) fn permits_primary(&self) -> bool {
        !self.startup.load(Ordering::Acquire)
    }

    pub(crate) fn current(&self) -> Option<String> {
        self.current.lock().ok()?.clone()
    }
}

pub(crate) fn open_login(
    primary: &WebviewWindow,
    enrolling: bool,
) -> tauri::Result<mpsc::Receiver<Option<String>>> {
    let host = primary.state::<DesktopHost>();
    let mut prompt = host
        .account
        .prompt
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if prompt.is_some() {
        return Err(tauri::Error::WebviewLabelAlreadyExists(
            WindowKind::Login.label().into(),
        ));
    }
    let account_dir = host.profile.private_subdir(Path::new("local-account"))?;
    if let Ok(metadata) = std::fs::symlink_metadata(account_dir.join("desktop-accounts.json")) {
        if !metadata.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Invalid local account registry",
            )
            .into());
        }
    }
    let directory = host.profile.private_subdir(Path::new("login-webview"))?;
    let (send, receive) = mpsc::channel();
    *prompt = Some(send);
    drop(prompt);
    let app = primary.app_handle();
    let kind = WindowKind::Login;
    let (script, parent) = if enrolling {
        (
            format!("window.__MARS_ENROLLING__ = true; {ADAPTER}"),
            Some(primary),
        )
    } else {
        (ADAPTER.to_owned(), None)
    };
    let build = (|| {
        let builder = secondary_window(app, kind, directory)
            .title("MARS · Local account")
            .inner_size(470.0, 650.0)
            .min_inner_size(390.0, 490.0)
            .initialization_script(script);
        let builder = if let Some(parent) = parent {
            builder.parent(parent)?
        } else {
            builder
        };
        builder.build()
    })();
    match build {
        Ok(window) => {
            let app = app.clone();
            window.on_window_event(move |event| {
                let host = app.state::<DesktopHost>();
                match event {
                    WindowEvent::CloseRequested { api, .. }
                        if host.account.busy.load(Ordering::Acquire) =>
                    {
                        api.prevent_close()
                    }
                    WindowEvent::Destroyed => {
                        if let Ok(mut active) = host.account.prompt.lock() {
                            if let Some(active) = active.take() {
                                let _ = active.send(host.account.current());
                            }
                        }
                        if !host.account.permits_primary() {
                            app.exit(0);
                        } else if let Some(main) =
                            app.get_webview_window(WindowKind::Primary.label())
                        {
                            let _ = main.set_enabled(true);
                            crate::windows::show_primary_when_ready(&main);
                            if !enrolling {
                                let _ = main.eval("location.reload()");
                            }
                            let _ = main.set_focus();
                        }
                    }
                    _ => {}
                }
            });
            if enrolling {
                let _ = primary.set_enabled(false);
            }
            Ok(receive)
        }
        Err(error) => {
            if let Ok(mut active) = host.account.prompt.lock() {
                active.take();
            }
            Err(error)
        }
    }
}

fn valid(input: &Value) -> bool {
    let Some(fields) = input.as_object().filter(|fields| fields.len() == 3) else {
        return false;
    };
    matches!(input["action"].as_str(), Some("create" | "login"))
        && fields
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|name| {
                (1..=40).contains(&name.len())
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
            })
        && fields
            .get("password")
            .and_then(Value::as_str)
            .is_some_and(|password| (12..=256).contains(&password.encode_utf16().count()))
}

#[tauri::command]
pub(crate) async fn login_submit(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Option<String>, ()> {
    let host = window.state::<DesktopHost>();
    let pending = host
        .account
        .prompt
        .lock()
        .is_ok_and(|prompt| prompt.is_some());
    if !permits(&window, WindowKind::Login, false, pending) {
        return Ok(Some("Request refused.".into()));
    }
    let Some(input) = payload(&request).filter(|input| valid(input)).cloned() else {
        return Ok(Some("Use 1–40 letters, numbers, dots, underscores or hyphens and a 12–256 character password.".into()));
    };
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let host = window.state::<DesktopHost>();
        let Some(busy) = Busy::claim(&host.account.busy) else {
            return Some("Please wait for the current request.".into());
        };
        let Ok(result) = run_service("login", input, window.app_handle()) else {
            return Some("Local account storage is unavailable.".into());
        };
        let Some(name) = result["name"].as_str() else {
            return Some(
                result["error"]
                    .as_str()
                    .unwrap_or("Local account storage is unavailable.")
                    .into(),
            );
        };
        *host
            .account
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(name.into());
        host.account.startup.store(false, Ordering::Release);
        drop(busy);
        let _ = window.close();
        None
    })
    .await
    .unwrap_or_else(|_| Some("Local account storage is unavailable.".into()));
    Ok(outcome)
}

#[tauri::command]
pub(crate) async fn account_call(window: WebviewWindow, request: Request<'_>) -> Result<Value, ()> {
    if !permits(&window, WindowKind::Primary, true, false) {
        return Ok(Value::Null);
    }
    let host = window.state::<DesktopHost>();
    let current = host.account.current();
    match payload(&request).and_then(Value::as_str) {
        Some("current") => Ok(json!(current)),
        Some("enroll") if current.is_none() => {
            let (send, receive) = mpsc::sync_channel(1);
            let run = window.clone();
            if window
                .run_on_main_thread(move || {
                    let _ = send.send(open_login(&run, true));
                })
                .is_err()
            {
                return Ok(Value::Null);
            }
            let name = tauri::async_runtime::spawn_blocking(move || {
                receive.recv().ok()?.ok()?.recv().ok().flatten()
            })
            .await
            .ok()
            .flatten();
            Ok(json!(name))
        }
        Some("signOut") if current.is_some() => {
            let app = window.app_handle().clone();
            let _ = window.run_on_main_thread(move || {
                app.request_restart();
            });
            Ok(Value::Null)
        }
        _ => Ok(Value::Null),
    }
}

#[cfg(test)]
mod tests {
    use super::valid;
    use serde_json::json;

    #[test]
    fn validates_both_login_actions_and_never_accepts_other_fields() {
        for action in ["create", "login"] {
            assert!(valid(
                &json!({ "action": action, "name": " User_1 ", "password": "a".repeat(12) })
            ));
        }
        for value in [
            json!({ "action": "enroll", "name": "User", "password": "a".repeat(12) }),
            json!({ "action": "login", "name": "../User/", "password": "a".repeat(12) }),
            json!({ "action": "login", "name": "User", "password": "a".repeat(11) }),
            json!({ "action": "login", "name": "User", "password": "a".repeat(12), "sender": "login" }),
        ] {
            assert!(!valid(&value));
        }
    }
}
