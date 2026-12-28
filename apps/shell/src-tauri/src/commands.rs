use crate::{
    authority::{CallerContext, WindowKind},
    errors::{DesktopHostTransportError, TransportCode},
    keychain::{Credentials, OsKeychain},
    profile::TauriProfilePaths,
    project::Project,
    settings::Settings,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{sync_channel, RecvTimeoutError},
        Mutex, RwLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    ipc::{InvokeBody, Request},
    Manager, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;

const RESPONSE_LIMIT: usize = 4 * 1024 * 1024 + 64 * 1024;
const WORKBENCH_METHODS: &[&str] = &[
    "workbench.describe",
    "tasks.list",
    "tasks.inspect",
    "tasks.events",
    "tasks.artifact",
    "tasks.diff",
    "tasks.changes",
    "tasks.verification",
    "tasks.evidence",
    "tasks.journal",
    "tasks.create",
    "tasks.combine",
    "tasks.start",
    "tasks.resume",
    "tasks.steer",
    "tasks.cancel",
    "tasks.export",
    "tasks.gitHandoff",
    "models.list",
    "skills.list",
    "folders.list",
    "folders.create",
    "folders.update",
    "folders.reorder",
    "folders.delete",
    "folders.assign_session",
];
const TEAM_METHODS: &[&str] = &[
    "team.state",
    "team.open",
    "team.send",
    "team.markRead",
    "team.setPinned",
    "team.setReaction",
    "team.resolveReference",
    "team.search",
    "team.searchCode",
    "team.switchViewer",
];

pub(crate) struct DesktopHost {
    pub profile: TauriProfilePaths,
    pub project: RwLock<Project>,
    pub project_busy: AtomicBool,
    pub closing: AtomicBool,
    pub workbench_change: Mutex<()>,
    pub task_launch: RwLock<()>,
    pub credentials: Credentials,
    pub settings: Settings,
    pub model_generation: AtomicU64,
    pub assistant_turn: std::sync::Arc<crate::assistant::ActiveTurn>,
    pub welcome: Mutex<crate::windows::Welcome>,
    pub journal_gate: Mutex<()>,
    pub diagnostic_send: AtomicBool,
    pub diagnostic_generation: AtomicU64,
    pub extension_busy: AtomicBool,
    pub account: crate::account::AccountState,
    pub cloud: crate::cloud::Cloud,
    pub ide_command: Mutex<crate::ide::CommandPhase>,
    pub ide_git_approvals: Mutex<HashMap<PathBuf, String>>,
    pub resources: PathBuf,
    patch_busy: AtomicBool,
}

impl DesktopHost {
    pub fn new(profile: TauriProfilePaths, resources: PathBuf, project: Project) -> Self {
        let credentials = Credentials::new(&profile, OsKeychain);
        let settings = Settings::new(&profile);
        let account = crate::account::AccountState::new(&profile);
        let cloud = crate::cloud::Cloud::default();
        Self {
            profile,
            project: RwLock::new(project),
            project_busy: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            workbench_change: Mutex::new(()),
            task_launch: RwLock::new(()),
            credentials,
            settings,
            model_generation: AtomicU64::new(0),
            assistant_turn: Default::default(),
            welcome: Mutex::default(),
            journal_gate: Mutex::new(()),
            diagnostic_send: AtomicBool::new(false),
            diagnostic_generation: AtomicU64::new(0),
            extension_busy: AtomicBool::new(false),
            account,
            cloud,
            ide_command: Mutex::default(),
            ide_git_approvals: Mutex::default(),
            resources,
            patch_busy: AtomicBool::new(false),
        }
    }

    pub(crate) fn workspace_id(&self) -> String {
        self.current_project().id()
    }

    pub(crate) fn current_project(&self) -> Project {
        self.project
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

pub(crate) fn permits(
    window: &WebviewWindow,
    kind: WindowKind,
    managed: bool,
    login_pending: bool,
) -> bool {
    if kind != WindowKind::Login && !window.state::<DesktopHost>().account.permits_primary() {
        return false;
    }
    // Tauri command arguments do not expose a frame identifier. Exact navigation
    // and frame-src 'none' restrict this app's IPC to its top-level document.
    window.url().is_ok_and(|url| {
        CallerContext {
            label: window.label(),
            url: &url,
            is_main_frame: true,
            managed_mode: true,
            login_pending,
        }
        .permits(kind, managed)
    })
}

pub(crate) fn payload<'a>(request: &'a Request<'_>) -> Option<&'a Value> {
    let InvokeBody::Json(value) = request.body() else {
        return None;
    };
    let object = value.as_object()?;
    if object.len() == 1 {
        object.get("payload")
    } else {
        None
    }
}

fn envelope(value: &Value) -> Option<&str> {
    let object = value.as_object()?;
    if object.len() != 2 || !object.contains_key("params") {
        return None;
    }
    object.get("method")?.as_str()
}

fn workbench_failure(kind: &str, message: &'static str) -> Value {
    json!({ "ok": false, "error": { "kind": kind, "message": message } })
}

pub(crate) fn run_service(
    channel: &str,
    payload: Value,
    app: &tauri::AppHandle,
) -> Result<Value, DesktopHostTransportError> {
    let seconds = match channel {
        "patch" => 55,
        "workbench"
            if matches!(
                payload["method"].as_str(),
                Some("tasks.gitHandoff" | "tasks.combine" | "tasks.changes")
            ) =>
        {
            120
        }
        _ => 15,
    };
    run_service_until(channel, payload, app, Duration::from_secs(seconds), || {
        false
    })
}

pub(crate) fn run_service_until(
    channel: &str,
    payload: Value,
    app: &tauri::AppHandle,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Result<Value, DesktopHostTransportError> {
    let project = app.state::<DesktopHost>().current_project();
    run_project_service(channel, payload, app, &project, timeout, cancelled)
}

pub(crate) fn run_project_service(
    channel: &str,
    payload: Value,
    app: &tauri::AppHandle,
    project: &Project,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Result<Value, DesktopHostTransportError> {
    let started = Instant::now();
    if cancelled() {
        return Err(TransportCode::Unavailable.into());
    }
    let data = serde_json::to_vec(&payload).map_err(|_| TransportCode::Internal)?;
    let response_limit = if matches!(channel, "cloud" | "cloud-tasks") {
        8_000_000
    } else {
        RESPONSE_LIMIT
    };
    let mut child = service_command(channel, app, project)
        .spawn()
        .map_err(|_| TransportCode::Unavailable)?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let reply = thread::scope(|scope| {
        let input = scope.spawn(move || stdin.write_all(&data));
        let output = scope.spawn(move || {
            let mut bytes = Vec::new();
            stdout
                .take(response_limit as u64 + 1)
                .read_to_end(&mut bytes)?;
            Ok::<_, std::io::Error>(bytes)
        });
        let status = loop {
            if cancelled() || started.elapsed() >= timeout {
                break Err(TransportCode::Unavailable);
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => thread::sleep(Duration::from_millis(10)),
                Err(_) => break Err(TransportCode::Unavailable),
            }
        };
        if status.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let output = output
            .join()
            .map_err(|_| TransportCode::Internal)?
            .map_err(|_| TransportCode::Unavailable)?;
        let sent = input.join().map_err(|_| TransportCode::Internal)?;
        if output.len() > response_limit {
            return Err(TransportCode::InvalidResponse);
        }
        if !status?.success() || sent.is_err() {
            return Err(TransportCode::Unavailable);
        }
        serde_json::from_slice(&output).map_err(|_| TransportCode::InvalidResponse)
    });
    reply.map_err(Into::into)
}

fn service_command(channel: &str, app: &tauri::AppHandle, project: &Project) -> Command {
    let host = app.state::<DesktopHost>();
    let name = if cfg!(windows) { "bun.exe" } else { "bun" };
    let bundled = host.resources.join(name);
    let bun = if bundled.is_file() {
        bundled
    } else {
        PathBuf::from(name)
    };
    let staged = host.resources.join("desktop-service.js");
    let service = if staged.is_file() {
        staged
    } else {
        host.resources
            .join("apps/shell/src-tauri/service-bridge.ts")
    };
    let mut command = Command::new(bun);
    command
        .arg("--no-env-file")
        .arg(service)
        .arg(channel)
        .arg(project.state.join("connection.json"))
        .arg(&project.source)
        .arg(host.profile.root())
        .current_dir(&host.resources)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

pub(crate) fn stream_assistant(
    payload: Value,
    app: &tauri::AppHandle,
    project: &Project,
    cancelled: impl Fn() -> bool,
    on_delta: impl FnMut(String),
) -> Result<Value, DesktopHostTransportError> {
    run_assistant_stream(
        service_command("assistant-complete", app, project),
        payload,
        Duration::from_secs(60),
        cancelled,
        on_delta,
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum AssistantFrame {
    Delta(String),
    Result(Value),
}

fn run_assistant_stream(
    mut command: Command,
    payload: Value,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
    mut on_delta: impl FnMut(String),
) -> Result<Value, DesktopHostTransportError> {
    let started = Instant::now();
    let stopped = || cancelled() || started.elapsed() >= timeout;
    if stopped() {
        return Err(TransportCode::Unavailable.into());
    }
    let data = serde_json::to_vec(&payload).map_err(|_| TransportCode::Internal)?;
    let mut child = command.spawn().map_err(|_| TransportCode::Unavailable)?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let reply = thread::scope(|scope| {
        let input = scope.spawn(move || stdin.write_all(&data));
        let (send, receive) = sync_channel(16);
        scope.spawn(move || {
            let mut reader = BufReader::new(stdout.take(RESPONSE_LIMIT as u64 + 1));
            let mut line = Vec::new();
            loop {
                line.clear();
                let frame = match reader.read_until(b'\n', &mut line) {
                    Ok(0) => break,
                    Ok(_) if reader.get_ref().limit() != 0 && line.ends_with(b"\n") => {
                        serde_json::from_slice(&line).map_err(|_| TransportCode::InvalidResponse)
                    }
                    Ok(_) => Err(TransportCode::InvalidResponse),
                    Err(_) => Err(TransportCode::Unavailable),
                };
                let failed = frame.is_err();
                if send.send(frame).is_err() || failed {
                    break;
                }
            }
        });
        let result = (|| {
            let mut result = None;
            let poll = Duration::from_millis(10);
            loop {
                if stopped() {
                    return Err(TransportCode::Unavailable);
                }
                let frame = match receive.recv_timeout(poll) {
                    Ok(frame) => frame?,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => break,
                };
                if stopped() {
                    return Err(TransportCode::Unavailable);
                }
                if result.is_some() {
                    return Err(TransportCode::InvalidResponse);
                }
                match frame {
                    AssistantFrame::Delta(text) => on_delta(text),
                    AssistantFrame::Result(value) => result = Some(value),
                }
            }
            loop {
                if stopped() {
                    return Err(TransportCode::Unavailable);
                }
                match child.try_wait().map_err(|_| TransportCode::Unavailable)? {
                    Some(status) if status.success() => break,
                    Some(_) => return Err(TransportCode::Unavailable),
                    None => thread::sleep(poll),
                }
            }
            result.ok_or(TransportCode::InvalidResponse)
        })();
        drop(receive);
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let sent = input.join().map_err(|_| TransportCode::Internal)?;
        let result = result?;
        if sent.is_err() || stopped() {
            return Err(TransportCode::Unavailable);
        }
        Ok(result)
    });
    reply.map_err(Into::into)
}

async fn service(
    channel: &'static str,
    value: Value,
    app: tauri::AppHandle,
) -> Result<Value, DesktopHostTransportError> {
    tauri::async_runtime::spawn_blocking(move || run_service(channel, value, &app))
        .await
        .map_err(|_| TransportCode::Internal)?
}

#[cfg(test)]
mod assistant_stream_tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        net::TcpListener,
    };

    fn request(url: String) -> Value {
        json!({
            "turn": {
                "action": "send", "workspace": "a".repeat(64),
                "id": uuid::Uuid::new_v4(), "seenMessages": 0, "consent": true,
                "text": "Say hello"
            },
            "messages": [],
            "provider": {"id":"fixture", "kind":"openai-compatible",
                         "baseUrl": url, "defaultModel":"fixture"},
            "key": "fixture-key",
            "known": ["fixture-key"]
        })
    }

    fn fixture_command(args: &[&str]) -> Command {
        let mut command = Command::new(if cfg!(windows) { "bun.exe" } else { "bun" });
        command
            .arg("--no-env-file")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        command
    }

    fn provider_stream(
        cancel_on_first: bool,
    ) -> (Result<Value, DesktopHostTransportError>, Vec<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let (advance, next) = std::sync::mpsc::channel();
        let server = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(8);
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("{error}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(8)))
                .unwrap();
            let mut headers = BufReader::new(&mut socket);
            let mut content_length = 0;
            loop {
                let mut line = String::new();
                assert_ne!(headers.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(length) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    content_length = length.trim().parse().unwrap();
                }
            }
            headers.read_exact(&mut vec![0; content_length]).unwrap();
            let socket = headers.into_inner();
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            let mut send = |content| {
                writeln!(
                    socket,
                    "data: {}\n",
                    json!({"choices":[{"delta":{"content":content}}]})
                )
                .unwrap();
            };
            send("Hello ");
            next.recv_timeout(Duration::from_secs(8)).unwrap();
            if cancel_on_first {
                assert_eq!(socket.read(&mut [0]).unwrap(), 0);
                return;
            }
            send("fixture-");
            send("key world ");
            next.recv_timeout(Duration::from_secs(8)).unwrap();
            write!(socket, "data: [DONE]\n\n").unwrap();
        });
        let mut deltas = Vec::new();
        let cancelled = Cell::new(false);
        let result = run_assistant_stream(
            fixture_command(&["service-bridge.ts", "assistant-complete"]),
            request(url),
            Duration::from_secs(10),
            || cancelled.get(),
            |delta| {
                deltas.push(delta);
                cancelled.set(cancel_on_first);
                advance.send(()).unwrap();
            },
        );
        server.join().unwrap();
        (result, deltas)
    }

    #[test]
    fn assistant_stream_delivers_provider_sse_before_eof_in_fifo_order() {
        let (result, deltas) = provider_stream(false);
        assert_eq!(deltas, ["Hello ", "[redacted] world "]);
        assert_eq!(result.unwrap()["reply"], "Hello fixture-key world ");
    }

    #[test]
    fn assistant_stream_cancellation_closes_the_pending_provider_response() {
        let (result, deltas) = provider_stream(true);
        assert_eq!(deltas, ["Hello "]);
        assert_eq!(
            serde_json::to_value(result.unwrap_err()).unwrap()["code"],
            "unavailable"
        );
    }

    #[test]
    fn assistant_stream_discards_queued_deltas_on_cancel_and_rejects_deltas_after_result() {
        let run = |cancel_on_first| {
            let command = fixture_command(&[
                "-e",
                r#"process.stdout.write('{"delta":"first"}\n{"delta":"second"}\n{"result":{}}\n{"delta":"late"}\n')"#,
            ]);
            let deltas = RefCell::new(Vec::new());
            let result = run_assistant_stream(
                command,
                Value::Null,
                Duration::from_secs(5),
                || cancel_on_first && !deltas.borrow().is_empty(),
                |delta| deltas.borrow_mut().push(delta),
            );
            let deltas = deltas.into_inner();
            if cancel_on_first {
                assert_eq!(deltas, ["first"]);
            } else {
                assert_eq!(deltas, ["first", "second"]);
            }
            serde_json::to_value(result.unwrap_err()).unwrap()["code"].clone()
        };
        assert_eq!(run(true), "unavailable");
        assert_eq!(run(false), "invalid_response");
    }
}

fn renderer_export(params: &Value) -> bool {
    params
        .as_object()
        .is_some_and(|params| !params.contains_key("review_destination"))
}

#[tauri::command]
pub(crate) async fn workbench_rpc(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    let refused =
        || workbench_failure("refused", "The desktop host refused the Workbench request.");
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(refused());
    }
    let Some((value, method)) = payload(&request).and_then(|v| envelope(v).map(|m| (v, m))) else {
        return Ok(refused());
    };
    if !WORKBENCH_METHODS.contains(&method) {
        return Ok(refused());
    }
    if !value["params"].is_object()
        || (method == "tasks.export" && !renderer_export(&value["params"]))
    {
        return Ok(workbench_failure("protocol", "Invalid Workbench request."));
    }
    if matches!(method, "tasks.start" | "tasks.resume") {
        let value = value.clone();
        let project = window.state::<DesktopHost>().current_project();
        return tauri::async_runtime::spawn_blocking(move || {
            let host = window.state::<DesktopHost>();
            let unavailable = || workbench_failure("unavailable", "The Workbench is changing.");
            let Ok(_launch) = host.task_launch.try_read() else {
                return Ok(unavailable());
            };
            if host.closing.load(Ordering::Acquire) || host.current_project() != project {
                return Ok(unavailable());
            }
            run_project_service(
                "workbench",
                value,
                window.app_handle(),
                &project,
                Duration::from_secs(15),
                || host.closing.load(Ordering::Acquire),
            )
        })
        .await
        .map_err(|_| TransportCode::Internal)?;
    }
    service("workbench", value.clone(), window.app_handle().clone()).await
}

#[tauri::command]
pub(crate) async fn team_chat_call(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    let failure = |code| json!({ "ok": false, "code": code });
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(failure("forbidden"));
    }
    let Some((value, method)) = payload(&request).and_then(|v| envelope(v).map(|m| (v, m))) else {
        return Ok(failure("invalid"));
    };
    if !TEAM_METHODS.contains(&method) {
        return Ok(failure("forbidden"));
    }
    if !value["params"].is_object() {
        return Ok(failure("invalid"));
    }
    Ok(service("team", value.clone(), window.app_handle().clone())
        .await
        .unwrap_or_else(|_| failure("unavailable")))
}

pub(crate) struct Busy<'a>(&'a AtomicBool);

impl<'a> Busy<'a> {
    pub(crate) fn claim(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()?;
        Some(Self(flag))
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn choose_folder(window: &WebviewWindow) -> Option<PathBuf> {
    let app = window.app_handle();
    let builder = app.dialog().file().set_title("Save verified patch handoff");
    #[cfg(not(target_os = "linux"))]
    let builder = builder.set_parent(window);
    builder.blocking_pick_folder()?.into_path().ok()
}

fn blocked(reason: &str) -> Value {
    json!({ "status": "blocked", "reason": reason })
}

#[tauri::command]
pub(crate) async fn patch_handoff_save(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(blocked("The desktop host refused the patch handoff."));
    }
    let Some(params) = payload(&request)
        .filter(|params| renderer_export(params))
        .cloned()
    else {
        return Ok(blocked("Invalid patch handoff request."));
    };
    tauri::async_runtime::spawn_blocking(move || {
        let host = window.state::<DesktopHost>();
        let project = host.current_project();
        let Some(_busy) = Busy::claim(&host.patch_busy) else {
            return blocked("A patch handoff is already open.");
        };
        if run_service("patch-validate", params.clone(), window.app_handle())
            != Ok(Value::Bool(true))
        {
            return blocked("Invalid patch handoff request.");
        }
        let Some(destination) = choose_folder(&window) else {
            return json!({ "status": "cancelled" });
        };
        if !permits(&window, WindowKind::Primary, false, false)
            || !destination.is_absolute()
            || project != host.current_project()
        {
            return blocked("The patch handoff is no longer active.");
        }
        run_project_service(
            "patch",
            json!({ "params": params, "destination": destination }),
            window.app_handle(),
            &project,
            Duration::from_secs(55),
            || project != host.current_project(),
        )
        .unwrap_or_else(|_| blocked("Could not save the patch handoff."))
    })
    .await
    .map_err(|_| TransportCode::Internal.into())
}
