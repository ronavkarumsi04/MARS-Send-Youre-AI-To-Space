//! X0/X1 end-to-end test: the Rust desktop bridge talks to the real TypeScript
//! demo host (`packages/workbench/scripts/demo-host.ts`, built on `serveWorkbench`).
//!
//! The host runs as a real child process on a loopback ephemeral port and writes
//! a 0600 `connection.json`. The test creates, starts, steers and cancels an
//! Outpost, pages events with a resume cursor, and checks that the demo host
//! never prints the token and removes the connection file on SIGTERM.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use mars_desktop::hostbridge::{self, HostClient, LocalConnection};
use serde_json::{json, Value};

fn read_all(mut reader: impl Read + Send + 'static) -> String {
    let mut bytes = Vec::new();
    let _ = reader.read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

fn check(cond: bool, msg: impl Into<String>) -> Result<(), String> {
    if cond {
        Ok(())
    } else {
        Err(msg.into())
    }
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repository root")
}

/// Removes the temp directory even when an assertion fails.
struct TempDir {
    path: PathBuf,
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn wait_for_file(path: &Path, timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if path.exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    path.exists()
}

fn run_checks(conn: &LocalConnection) -> Result<(), String> {
    let client = HostClient::new_with_timeout(conn, Duration::from_secs(5))?;

    // --- X0: describe ---
    let described = client.describe()?;
    check(
        described.schema_version == 1,
        format!("describe schema_version is {}", described.schema_version),
    )?;
    check(
        described.scope_owner_id == conn.owner_id
            && described.scope_project_id == conn.project_id,
        "describe scope does not match the connection scope",
    )?;
    check(
        described.workspace_label == "Demo workbench",
        format!("unexpected workspace label {:?}", described.workspace_label),
    )?;
    check(
        described.capabilities.is_object(),
        "describe capabilities is not an object",
    )?;

    // --- X0: list, inspect ---
    let tasks = client.list_tasks()?;
    check(
        tasks.len() >= 2,
        format!("expected at least 2 demo tasks, got {}", tasks.len()),
    )?;
    let csv = tasks
        .iter()
        .find(|t| t.task_id == "task-csv-parser")
        .ok_or("demo host did not list task-csv-parser")?;
    check(
        csv.status == "completed",
        format!("task-csv-parser status is {:?}", csv.status),
    )?;
    check(
        csv.session_id == "session-csv-parser",
        "task-csv-parser session id is wrong",
    )?;
    check(
        tasks
            .iter()
            .any(|t| t.task_id == "task-release-notes" && t.status == "pending"),
        "demo host did not list the pending task-release-notes",
    )?;

    let inspected = client.inspect_task("task-csv-parser")?;
    check(
        inspected.task_id == "task-csv-parser" && inspected.status == "completed",
        "inspect returned the wrong task",
    )?;
    check(
        inspected.title() == "Fix quoted-newline CSV parser bug",
        format!("unexpected task title {:?}", inspected.title()),
    )?;
    check(
        !inspected.artifacts.is_empty(),
        "task-csv-parser has no artifacts",
    )?;

    // --- X0: events paging with a resume cursor ---
    let first_page = client.events("task-csv-parser", None)?;
    check(!first_page.is_empty(), "task-csv-parser has no events")?;
    let first_ids: Vec<String> = first_page
        .iter()
        .map(|event| {
            event
                .get("event_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "event without event_id".to_string())
        })
        .collect::<Result<_, _>>()?;
    let mut paged_ids: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0usize;
    loop {
        let page = client.events("task-csv-parser", cursor.as_deref())?;
        if page.is_empty() {
            break;
        }
        pages += 1;
        check(pages <= 20, "event cursor paging did not end")?;
        for event in &page {
            let event_id = event
                .get("event_id")
                .and_then(Value::as_str)
                .ok_or("event without event_id")?
                .to_string();
            check(
                event.get("schema_version").and_then(Value::as_u64) == Some(1),
                "event schema_version is not 1",
            )?;
            check(
                event.get("task_id").and_then(Value::as_str) == Some("task-csv-parser"),
                "event belongs to a different task",
            )?;
            check(
                !paged_ids.contains(&event_id),
                format!("cursor paging returned duplicate event {event_id}"),
            )?;
            paged_ids.push(event_id);
        }
        cursor = paged_ids.last().cloned();
    }
    check(
        paged_ids == first_ids,
        "cursor paging did not return the full ordered event list without gaps",
    )?;

    // --- X0: diff and artifact ---
    let diff = client.diff("task-csv-parser")?;
    let files = diff
        .get("files")
        .and_then(Value::as_array)
        .ok_or("diff has no files array")?;
    check(
        files.iter().any(|file| {
            file.get("path").and_then(Value::as_str) == Some("src/csv.ts")
                && file.get("status").and_then(Value::as_str) == Some("modified")
        }),
        "diff does not list src/csv.ts as modified",
    )?;

    let artifact = client.artifact("task-csv-parser", &inspected.artifacts[0])?;
    let data = artifact
        .get("data_base64")
        .and_then(Value::as_str)
        .ok_or("artifact has no data_base64")?;
    check(!data.is_empty(), "artifact data_base64 is empty")?;
    check(
        artifact
            .get("media_type")
            .and_then(Value::as_str)
            .map(|media| !media.is_empty())
            .unwrap_or(false),
        "artifact has no media_type",
    )?;
    // The demo parser source starts with `export function parseCsv`, whose
    // base64 starts with `ZXhwb3J0`.
    check(
        data.starts_with("ZXhwb3J0"),
        "artifact content does not look like the demo parser source",
    )?;

    // --- X1: create, start, steer, cancel, and watch with a cursor ---
    let task_id = format!("task-e2e-{}", std::process::id());
    let task = json!({
        "schema_version": 1,
        "task_id": task_id,
        "session_id": "session-e2e",
        "scope": { "owner_id": conn.owner_id, "project_id": conn.project_id },
        "revision": 0,
        "request": "E2E host test",
        "acceptance_criteria": ["ok"],
        "budget": {
            "max_tokens": 10000,
            "max_usd": 0,
            "max_duration_ms": 10000,
            "max_depth": 0,
            "max_concurrency": 1
        },
        "status": "pending",
        "specialist_revision": null,
        "artifacts": []
    });
    let created = client.create_task(&task)?;
    check(
        created.task_id == task_id && created.status == "pending" && created.revision == 0,
        format!(
            "created task has wrong shape: {} rev {} {}",
            created.task_id, created.revision, created.status
        ),
    )?;
    check(
        created.session_id == "session-e2e",
        "created task has the wrong session id",
    )?;

    let approvals = json!({ "read": true, "write": true, "execute": true });
    let started = client.start_task(&task_id, 0, &approvals, None)?;
    check(
        started.task_id == task_id && started.status == "running" && started.revision == 1,
        format!(
            "started task has wrong shape: {} rev {} {}",
            started.task_id, started.revision, started.status
        ),
    )?;

    client.steer_task(&task_id, "keep going")?;
    let after_steer = client.inspect_task(&task_id)?;
    check(
        after_steer.status == "running" && after_steer.revision == 2,
        format!(
            "steered task has wrong shape: rev {} {}",
            after_steer.revision, after_steer.status
        ),
    )?;
    let events_after_steer = client.events(&task_id, None)?;
    check(
        events_after_steer.len() >= 3,
        format!(
            "expected created, started and steered events, got {}",
            events_after_steer.len()
        ),
    )?;
    let event_types: Vec<&str> = events_after_steer
        .iter()
        .filter_map(|event| event.get("event_type").and_then(Value::as_str))
        .collect();
    check(
        event_types.first() == Some(&"task.created"),
        "first new event is not task.created",
    )?;
    check(
        event_types.last() == Some(&"task.updated"),
        "last new event is not task.updated",
    )?;
    let steer_cursor = events_after_steer
        .last()
        .and_then(|event| event.get("event_id"))
        .and_then(Value::as_str)
        .ok_or("steered task event without event_id")?
        .to_string();

    client.cancel_task(&task_id)?;
    let after_cancel = client.inspect_task(&task_id)?;
    check(
        after_cancel.status == "cancelled" && after_cancel.revision == 3,
        format!(
            "cancelled task has wrong shape: rev {} {}",
            after_cancel.revision, after_cancel.status
        ),
    )?;
    let resumed = client.events(&task_id, Some(&steer_cursor))?;
    check(
        resumed.len() == 1,
        format!(
            "expected exactly the cancel event after the resume cursor, got {}",
            resumed.len()
        ),
    )?;
    check(
        resumed[0].get("event_type").and_then(Value::as_str) == Some("task.updated"),
        "resumed event is not the cancel update",
    )?;
    let listed = client.list_tasks()?;
    check(
        listed
            .iter()
            .any(|t| t.task_id == task_id && t.status == "cancelled"),
        "list_tasks does not show the cancelled e2e task",
    )?;

    Ok(())
}

#[test]
fn desktop_bridge_round_trip_against_demo_host() {
    let root = repo_root();
    let temp = TempDir {
        path: std::env::temp_dir().join(format!("mars-host-e2e-{}", std::process::id())),
    };
    let _ = fs::remove_dir_all(&temp.path);
    fs::create_dir_all(&temp.path).expect("create temp dir");
    let conn_path = temp.path.join("connection.json");

    let mut child: Child = match Command::new("bun")
        .arg("packages/workbench/scripts/demo-host.ts")
        .arg("--connection")
        .arg(&conn_path)
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => panic!("bun is required for the host e2e test (could not start bun: {error})"),
    };
    let stdout_reader = {
        let stdout = child.stdout.take().expect("child stdout");
        std::thread::spawn(move || read_all(stdout))
    };
    let stderr_reader = {
        let stderr = child.stderr.take().expect("child stderr");
        std::thread::spawn(move || read_all(stderr))
    };

    // Wait for the demo host to write its connection file (or fail early).
    let started = Instant::now();
    let mut connection: Option<LocalConnection> = None;
    let mut early_exit: Option<String> = None;
    while started.elapsed() < Duration::from_secs(15) {
        if let Ok(conn) = hostbridge::read_connection_file(&conn_path) {
            connection = Some(conn);
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                early_exit = Some(format!("demo host exited early with {status}"));
                break;
            }
            Ok(None) => {}
            Err(error) => {
                early_exit = Some(format!("could not check demo host status: {error}"));
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    let result = match (&connection, &early_exit) {
        (_, Some(message)) => Err(message.clone()),
        (Some(conn), _) => run_checks(conn),
        (None, None) => Err("timed out waiting for the demo host connection file".to_string()),
    };

    // Stop the host the same way a user does (SIGTERM) so it removes its file.
    #[cfg(unix)]
    let _ = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }
    let stop_started = Instant::now();
    let mut exited_cleanly = false;
    while stop_started.elapsed() < Duration::from_secs(5) {
        match child.try_wait() {
            Ok(Some(_)) => {
                exited_cleanly = true;
                break;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => break,
        }
    }
    if !exited_cleanly {
        let _ = child.kill();
        let _ = child.wait();
    }
    let file_removed = wait_for_file(&conn_path, Duration::from_secs(5)) == false;
    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();

    if let Err(error) = result {
        panic!(
            "host e2e check failed: {error}\n--- demo host stdout ---\n{stdout}\n--- demo host stderr ---\n{stderr}"
        );
    }
    if let Some(conn) = &connection {
        assert!(
            !stdout.contains(&conn.token) && !stderr.contains(&conn.token),
            "demo host printed the access token in its output"
        );
    }
    assert!(
        file_removed,
        "connection file was not removed after the demo host stopped\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );
}
