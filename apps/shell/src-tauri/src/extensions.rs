use crate::{
    authority::WindowKind,
    commands::{payload, permits, run_service, Busy, DesktopHost},
    errors::{DesktopHostTransportError, TransportCode},
    events,
    history::valid_workspace,
    project::Project,
    verification::message,
    ManagedWorkbench,
};
use serde_json::{json, Value};
use tauri::{
    ipc::Request,
    menu::{Menu, MenuItem, Submenu},
    Manager, WebviewWindow,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub(crate) const ADD_MENU: &str = "mars-extension-add";
pub(crate) const REMOVE_MENU: &str = "mars-extension-remove";

fn operator(window: &WebviewWindow, project: &Project, request: Value) -> Option<Value> {
    let workbench = window.state::<ManagedWorkbench>();
    let mut slot = workbench.lock().ok()?;
    if window.state::<DesktopHost>().current_project() != *project {
        return None;
    }
    slot.as_mut()?.extension(request)
}

fn call(
    window: &WebviewWindow,
    project: &Project,
    request: Value,
) -> Result<Value, DesktopHostTransportError> {
    let app = window.app_handle();
    if run_service("extension-validate", request.clone(), app)? != true {
        return Err(TransportCode::Refused.into());
    }
    if request["action"] == "list" {
        let status =
            operator(window, project, request.clone()).ok_or(TransportCode::Unavailable)?;
        return run_service(
            "extension-plan",
            json!({ "action": request, "status": status }),
            app,
        );
    }
    let host = window.state::<DesktopHost>();
    let Some(_busy) = Busy::claim(&host.extension_busy) else {
        return Ok(json!("unavailable"));
    };
    let removing = request["action"] == "remove";
    let status = operator(
        window,
        project,
        if removing {
            json!({ "action": "preview-remove", "id": request["id"] })
        } else {
            json!({ "action": "list" })
        },
    );
    let Some(status) = status else {
        return Ok(json!("unavailable"));
    };
    let plan = run_service(
        "extension-plan",
        json!({ "action": request, "status": status }),
        app,
    )?;
    let (Some(message), Some(operation)) = (plan["message"].as_str(), plan.get("operation")) else {
        return Ok(json!("unavailable"));
    };
    let (title, confirm) = if removing {
        ("Remove project extension", "Remove from project")
    } else if operation["action"] == "restore" {
        ("Add verified extension", "Restore bundled instructions")
    } else {
        ("Add verified extension", "Add to project")
    };
    let confirmation = app
        .dialog()
        .message(format!(
            "{message}\n\nProject: {}",
            project.source.display()
        ))
        .title(title)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            confirm.into(),
            "Cancel".into(),
        ))
        .parent(window)
        .blocking_show();
    if !confirmation {
        return Ok(json!("cancelled"));
    }
    if !permits(window, WindowKind::Primary, true, false) {
        return Ok(json!("unavailable"));
    }
    if operator(window, project, operation.clone()).is_none() {
        return Ok(json!("unavailable"));
    }
    Ok(json!(if removing { "removed" } else { "installed" }))
}

fn notify_native_result(result: Option<&str>, emit: impl FnOnce()) {
    if result != Some("cancelled") {
        emit();
    }
}

#[derive(Debug, PartialEq, Eq)]
enum NativeAction<'a> {
    List {
        remove: bool,
    },
    Change {
        workspace: &'a str,
        action: &'a str,
        id: &'a str,
    },
}

fn parse_native(id: &str) -> Option<NativeAction<'_>> {
    match id {
        ADD_MENU => return Some(NativeAction::List { remove: false }),
        REMOVE_MENU => return Some(NativeAction::List { remove: true }),
        _ => {}
    }
    let mut parts = id.strip_prefix("mars-extension:")?.split(':');
    let workspace = parts.next().filter(|id| valid_workspace(id))?;
    let action = parts
        .next()
        .filter(|action| matches!(*action, "install" | "remove"))?;
    let id = parts.next().filter(|id| {
        (1..=64).contains(&id.len())
            && id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    })?;
    parts.next().is_none().then_some(NativeAction::Change {
        workspace,
        action,
        id,
    })
}

pub(crate) fn native_action(window: &WebviewWindow, id: &str) {
    let Some(action) = parse_native(id) else {
        return;
    };
    let project = window.state::<DesktopHost>().current_project();
    let window = window.clone();
    match action {
        NativeAction::List { remove } => {
            tauri::async_runtime::spawn_blocking(move || {
                let Ok(entries) = call(&window, &project, json!({"action":"list"})) else {
                    message(
                        &window,
                        "Project extensions",
                        "Open a local project to manage extensions.",
                    );
                    return;
                };
                let entries: Vec<_> = entries
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|entry| !remove || entry["removable"] == true)
                    .cloned()
                    .collect();
                if entries.is_empty() {
                    message(
                        &window,
                        "Project extensions",
                        "No project extensions are available for this action.",
                    );
                    return;
                }
                let run = window.clone();
                let _ = window.run_on_main_thread(move || {
                    if run.state::<DesktopHost>().current_project() == project {
                        let _ = popup(&run, &project, remove, &entries);
                    }
                });
            });
        }
        NativeAction::Change {
            workspace,
            action,
            id,
        } if workspace == project.id() => {
            let request = json!({"action":action,"id":id});
            tauri::async_runtime::spawn_blocking(move || {
                let result = call(&window, &project, request);
                if window.state::<DesktopHost>().current_project() != project {
                    return;
                }
                let outcome = result.as_ref().ok().and_then(Value::as_str);
                notify_native_result(outcome, || {
                    let _ = events::emit(&window, events::EXTENSIONS_CHANGED, ());
                });
                match outcome {
                    Some("cancelled") => {}
                    Some("installed") => message(
                        &window,
                        "Verified extension",
                        "The extension is ready for new tasks in this project.",
                    ),
                    Some("removed") => message(
                        &window,
                        "Project extension",
                        "The extension was removed from this project.",
                    ),
                    _ => message(
                        &window,
                        "Project extension",
                        "Could not confirm the change. Check the extension list before retrying.",
                    ),
                }
            });
        }
        _ => {}
    }
}

fn popup(
    window: &WebviewWindow,
    project: &Project,
    remove: bool,
    entries: &[Value],
) -> tauri::Result<()> {
    let menu = Menu::new(window)?;
    let item = |entry: &Value| {
        let id = entry["id"].as_str().unwrap_or_default();
        let name = entry["name"].as_str().unwrap_or(id);
        let action = if remove { "remove" } else { "install" };
        MenuItem::with_id(
            window,
            format!("mars-extension:{}:{action}:{id}", project.id()),
            name,
            true,
            None::<&str>,
        )
    };
    if remove {
        for entry in entries {
            menu.append(&item(entry)?)?;
        }
    } else {
        for (kind, label) in [
            ("mcp", "MCP servers — tools"),
            ("skill", "Skills — instructions"),
            ("plugin", "Plugins — bundles"),
        ] {
            let group = Submenu::new(window, label, true)?;
            for entry in entries.iter().filter(|entry| entry["kind"] == kind) {
                group.append(&item(entry)?)?;
            }
            menu.append(&group)?;
        }
    }
    window.popup_menu(&menu)
}

#[tauri::command]
pub(crate) async fn extensions_call(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    if !permits(&window, WindowKind::Primary, true, false) {
        return Err(TransportCode::Refused.into());
    }
    let request = payload(&request).cloned().ok_or(TransportCode::Refused)?;
    let project = window.state::<DesktopHost>().current_project();
    tauri::async_runtime::spawn_blocking(move || call(&window, &project, request))
        .await
        .map_err(|_| TransportCode::Internal)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_help_actions_route_to_the_catalog_and_current_project() {
        assert_eq!(
            parse_native(ADD_MENU),
            Some(NativeAction::List { remove: false })
        );
        assert_eq!(
            parse_native(REMOVE_MENU),
            Some(NativeAction::List { remove: true })
        );
        let workspace = "a".repeat(64);
        for action in ["install", "remove"] {
            assert_eq!(
                parse_native(&format!(
                    "mars-extension:{workspace}:{action}:mcp-filesystem"
                )),
                Some(NativeAction::Change {
                    workspace: &workspace,
                    action,
                    id: "mcp-filesystem"
                })
            );
        }
        assert_eq!(
            parse_native("mars-extension:other-project:install:mcp-filesystem"),
            None
        );
        assert_eq!(
            parse_native(&format!(
                "mars-extension:{workspace}:restore:mcp-filesystem"
            )),
            None
        );
    }

    #[test]
    fn native_extension_outcomes_invalidate_except_on_cancellation() {
        for result in [
            Some("installed"),
            Some("removed"),
            Some("unavailable"),
            None,
        ] {
            let mut notified = false;
            notify_native_result(result, || notified = true);
            assert!(notified);
        }
        notify_native_result(Some("cancelled"), || panic!("cancelled"));
    }
}
