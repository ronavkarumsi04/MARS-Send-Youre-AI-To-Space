use crate::{
    authority::WindowKind,
    commands::{payload, permits, run_project_service, DesktopHost},
    history::valid_workspace,
    project::Project,
};
use serde_json::{json, Value};
use std::{
    path::{Component, Path},
    sync::Mutex,
    time::Duration,
};
use tauri::{ipc::Request, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

fn valid(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    let Some(action) = value["action"].as_str() else {
        return false;
    };
    if action == "workspace" {
        return fields.len() == 1;
    }
    if !value["workspace"].as_str().is_some_and(valid_workspace) {
        return false;
    }
    let has_text = |key: &str, min, max, trim| {
        value[key].as_str().is_some_and(|text| {
            let text = if trim { text.trim() } else { text };
            (min..=max).contains(&text.encode_utf16().count())
        })
    };
    let path = || {
        has_text("path", 0, 4096, false)
            && value["path"].as_str().is_some_and(|p| {
                !p.contains(['\\', '\0'])
                    && Path::new(p)
                        .components()
                        .all(|component| matches!(component, Component::Normal(_)))
            })
    };
    match action {
        "list" => fields.len() == 3 && path(),
        "read" | "diff" => fields.len() == 3 && path() && value["path"] != "",
        "save" | "previewRewind" => {
            fields.len() == 5
                && path()
                && value["path"] != ""
                && value["hash"].as_str().is_some_and(valid_workspace)
                && has_text("text", 0, 524_288, false)
        }
        "find" => {
            fields.len() == 4 && has_text("query", 1, 200, true) && value["contents"].is_boolean()
        }
        "changes" | "stop" => fields.len() == 2,
        "run" => fields.len() == 3 && has_text("command", 1, 4096, true),
        "copy" => fields.len() == 3 && has_text("text", 0, 524_288, false),
        _ => false,
    }
}

#[tauri::command]
pub(crate) async fn ide_call(window: WebviewWindow, request: Request<'_>) -> Result<Value, ()> {
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(failure("The desktop host refused the editor request."));
    }
    let Some(value) = payload(&request).filter(|value| valid(value)).cloned() else {
        return Ok(failure("Invalid editor request."));
    };
    Ok(
        tauri::async_runtime::spawn_blocking(move || dispatch(&window, value))
            .await
            .unwrap_or_else(|_| failure("The local editor is unavailable.")),
    )
}

fn failure(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum CommandPhase {
    #[default]
    Idle,
    Confirming,
    Running,
}

struct CommandRun<'a> {
    phase: &'a Mutex<CommandPhase>,
    stop_file: &'a Path,
}

impl<'a> CommandRun<'a> {
    fn claim(phase: &'a Mutex<CommandPhase>, stop_file: &'a Path) -> Option<Self> {
        let mut current = phase.lock().ok()?;
        if *current != CommandPhase::Idle {
            return None;
        }
        *current = CommandPhase::Confirming;
        Some(Self { phase, stop_file })
    }

    fn start(&self) {
        let mut phase = self.phase.lock().unwrap_or_else(|e| e.into_inner());
        let _ = std::fs::remove_file(self.stop_file);
        *phase = CommandPhase::Running;
    }
}

impl Drop for CommandRun<'_> {
    fn drop(&mut self) {
        let mut phase = self.phase.lock().unwrap_or_else(|e| e.into_inner());
        if *phase == CommandPhase::Running {
            let _ = std::fs::remove_file(self.stop_file);
        }
        *phase = CommandPhase::Idle;
    }
}

pub(crate) fn stop_running(host: &DesktopHost) {
    stop_command(&host.ide_command, &host.profile.root().join("ide-stop"));
}

fn stop_command(phase: &Mutex<CommandPhase>, stop_file: &Path) {
    let phase = phase.lock().unwrap_or_else(|e| e.into_inner());
    if *phase == CommandPhase::Running {
        let _ = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(stop_file);
    }
}

#[cfg(target_os = "linux")]
fn copy_to_clipboard(window: &WebviewWindow, text: &str) -> bool {
    if text.contains('\0') {
        return false;
    }
    let text = text.to_owned();
    let (send, receive) = std::sync::mpsc::channel();
    window
        .run_on_main_thread(move || {
            let copied = gtk::gdk::Display::default()
                .and_then(|display| gtk::Clipboard::default(&display))
                .is_some_and(|clipboard| {
                    clipboard.set_text(&text);
                    clipboard.store();
                    true
                });
            let _ = send.send(copied);
        })
        .is_ok()
        && receive
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or(false)
}

fn inspect_git(window: &WebviewWindow, project: &Project, mut value: Value) -> Value {
    use std::sync::atomic::Ordering;

    let host = window.state::<DesktopHost>();
    let Ok(mut approvals) = host.ide_git_approvals.lock() else {
        return failure("The local editor is unavailable.");
    };
    let cancelled = || host.closing.load(Ordering::Acquire) || *project != host.current_project();
    let call = |value| {
        run_project_service(
            "ide",
            value,
            window.app_handle(),
            project,
            Duration::from_secs(30),
            cancelled,
        )
        .unwrap_or_else(|_| failure("The local editor is unavailable."))
    };
    if let Some(approval) = approvals.get(&project.source) {
        value["gitApproval"] = json!(approval);
    }
    let result = call(value.clone());
    let Some(required) = result["gitApprovalRequired"]
        .as_str()
        .filter(|id| valid_workspace(id))
    else {
        return result;
    };
    approvals.remove(&project.source);
    let label = project
        .source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("MARS");
    if cancelled()
        || !window
            .dialog()
            .message(format!(
                "Inspect Git changes in {label}?\n\nGit status and diff can execute local commands through project and initialized submodule content filters. Continue only if you trust this project and its submodules."
            ))
            .title("MARS Code Editor")
            .parent(window)
            .buttons(MessageDialogButtons::OkCancelCustom("Inspect changes".into(), "Cancel".into()))
            .blocking_show()
        || cancelled()
    {
        return failure("Git inspection cancelled. Configured content filters were not run.");
    }
    approvals.insert(project.source.clone(), required.to_owned());
    value["gitApproval"] = json!(required);
    let result = call(value);
    if result.get("gitApprovalRequired").is_some() {
        approvals.remove(&project.source);
        return failure("Git configuration changed. Refresh Source Changes to review it again.");
    }
    result
}

fn dispatch(window: &WebviewWindow, mut value: Value) -> Value {
    let host = window.state::<DesktopHost>();
    let project = host.current_project();
    let workspace = project.id();
    let action = value["action"].as_str().unwrap_or_default();
    if !ide_available(project.demo) {
        return failure("Open a local project to use the editor.");
    }
    if action == "workspace" {
        return json!({"ok":true,"kind":"workspace","workspace":{
            "id":workspace, "label":project.source.file_name().and_then(|s| s.to_str()).unwrap_or("MARS")
        }});
    }
    if value["workspace"] != workspace {
        return failure("The project changed. Refresh the editor before continuing.");
    }
    if matches!(action, "changes" | "diff") {
        return inspect_git(window, &project, value);
    }
    #[cfg(target_os = "linux")]
    if action == "copy"
        && value["text"]
            .as_str()
            .is_some_and(|text| copy_to_clipboard(window, text))
    {
        return json!({"ok":true,"kind":"done"});
    }
    let stop_file = host.profile.root().join("ide-stop");
    if action == "stop" {
        let current = host.project.read().unwrap_or_else(|e| e.into_inner());
        if *current == project {
            stop_running(&host);
        }
        return json!({"ok":true,"kind":"done"});
    }
    let mut _running = None;
    if action == "run" {
        let Some(command_run) = CommandRun::claim(&host.ide_command, &stop_file) else {
            return failure("A command is already running or awaiting confirmation.");
        };
        let command = value["command"].as_str().unwrap_or_default().trim();
        let label = project
            .source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("MARS");
        if !window
            .dialog()
            .message(format!(
                "Run this command in {label}?\n\n{command}\n\nThis runs on your computer in the source project, outside the agent sandbox. Interactive commands are not supported. Commands stop after 30 seconds or 128 KiB of output."
            ))
            .title("MARS Code Editor")
            .parent(window)
            .buttons(MessageDialogButtons::OkCancelCustom("Run command".into(), "Cancel".into()))
            .blocking_show()
        {
            return failure("Command cancelled. Nothing was run.");
        }
        let current = host.project.read().unwrap_or_else(|e| e.into_inner());
        if project != *current || host.closing.load(std::sync::atomic::Ordering::Acquire) {
            return failure("Command cancelled. Nothing was run.");
        }
        command_run.start();
        if host.closing.load(std::sync::atomic::Ordering::Acquire) {
            return failure("Command cancelled. Nothing was run.");
        }
        _running = Some(command_run);
    }
    let running = _running.is_some();
    value["workspace"] = json!(null);
    let mut result = run_project_service(
        "ide",
        value,
        window.app_handle(),
        &project,
        Duration::from_secs(if running { 35 } else { 30 }),
        // The service must stay alive to abort its detached command group via ide-stop.
        || !running && project != host.current_project(),
    )
    .unwrap_or_else(|_| failure("The local editor is unavailable."));
    if running {
        if let Some(output) = result["output"].as_str() {
            result["output"] = json!(crate::history::redact(output, &[]));
        }
    }
    result
}

fn ide_available(demo: bool) -> bool {
    !demo
}

#[cfg(test)]
mod tests {
    use super::valid;
    use serde_json::json;

    #[test]
    fn demo_cannot_use_ide_but_local_projects_can() {
        assert!(!super::ide_available(true));
        assert!(super::ide_available(false));
    }

    #[test]
    fn stop_only_signals_after_confirmation() {
        use super::{stop_command, CommandPhase, CommandRun};
        let phase = std::sync::Mutex::new(CommandPhase::Idle);
        let temp = tempfile::tempdir().unwrap();
        let stop_file = temp.path().join("ide-stop");
        let command = CommandRun::claim(&phase, &stop_file).unwrap();
        stop_command(&phase, &stop_file);
        assert!(!stop_file.exists());
        assert_eq!(*phase.lock().unwrap(), CommandPhase::Confirming);
        command.start();
        stop_command(&phase, &stop_file);
        assert!(stop_file.is_file());
        drop(command);
        assert!(!stop_file.exists());
        assert_eq!(*phase.lock().unwrap(), CommandPhase::Idle);
    }

    #[test]
    fn ide_rejects_host_paths_wrong_workspaces_and_extra_fields() {
        let workspace = "a".repeat(64);
        assert!(valid(&json!({ "action": "workspace" })));
        assert!(valid(
            &json!({ "action": "list", "workspace": workspace, "path": "" })
        ));
        assert!(valid(
            &json!({ "action": "run", "workspace": workspace, "command": " git status " })
        ));
        assert!(!valid(&json!({ "action": "workspace", "path": "" })));
        assert!(!valid(
            &json!({ "action": "read", "workspace": workspace, "path": "../another-project" })
        ));
        assert!(!valid(&json!({ "action": "stop", "workspace": "wrong" })));
    }
}
