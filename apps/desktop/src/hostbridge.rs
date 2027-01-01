//! Loopback RPC client for the local MARS workbench host (ROADMAP X0 and X1).
//!
//! The host (`@mars/workbench` `serveWorkbench`) listens only on `127.0.0.1` and
//! accepts only `POST /v1/rpc` with `Authorization: Bearer <token>`. This module
//! mirrors the connection-file rules shared by every local client
//! (`packages/contracts/src/connection-file.ts`) and the reference client
//! (`apps/vscode/src/rpc.ts`, `apps/vscode/src/client.ts`):
//!
//! - the token lives in `connection.json` (mode 0600) and is never printed,
//!   logged or echoed in an error message;
//! - the URL must be `http://` on a loopback host with no path, query or fragment;
//! - responses are bounded to 4 MiB and must be exactly one `result` key or one
//!   `error` key;
//! - every request except `workbench.describe` carries
//!   `context: { schema_version: 1, scope, request_id }`.
//!
//! X0 covers the connection file, `workbench.describe` and the read methods
//! (`tasks.list`, `tasks.inspect`, `tasks.events`, `tasks.artifact`, `tasks.diff`).
//! X1 covers the mutations (`tasks.create`, `tasks.start`, `tasks.steer`,
//! `tasks.cancel`). The event stream uses the caller's cursor (`after_event_id`):
//! pass the last `event_id` of the previous page to continue.

use std::fmt;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Value};

/// Upper bound for a `mars serve` `connection.json` (the real file is ~200 bytes).
pub const MAX_CONNECTION_FILE_BYTES: usize = 16 * 1024;
/// The host rejects request bodies above 512 KiB.
pub const MAX_REQUEST_BYTES: usize = 512 * 1024;
/// The host caps every response at 4 MiB.
pub const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
/// The only RPC schema version this client speaks.
pub const SUPPORTED_SCHEMA_VERSION: u32 = 1;
/// Default timeout for one RPC round trip.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);

const CONNECTION_SHAPE: &str = "Connection file must contain exactly schema_version 1, url, token and scope {owner_id, project_id}.";
const ERR_OPEN: &str = "Could not open the connection file.";
const ERR_READ: &str = "Could not read the connection file.";
const ERR_NOT_FILE: &str = "Connection file is not a regular file.";
const ERR_PERMS: &str = "Connection file is accessible to other users. Restrict it with chmod 600 and try again.";
const ERR_TOO_LARGE_FILE: &str = "Connection file is larger than 16 KiB.";
const ERR_NOT_UTF8: &str = "Connection file is not valid UTF-8.";
const ERR_NOT_JSON: &str = "Connection file is not valid JSON.";
const ERR_BAD_TOKEN: &str = "Connection file token has an invalid format.";
const ERR_BAD_URL: &str = "Connection file url is not a valid URL.";
const ERR_HTTP_ONLY: &str = "Connection file url must use http on a loopback address.";
const ERR_LOOPBACK: &str = "Connection file url must be a loopback address.";
const ERR_CREDS: &str = "Connection file url must not contain credentials, a query or a fragment.";
const ERR_PATH: &str = "Connection file url must be a root URL with no path.";

const MSG_UNREACHABLE: &str = "Cannot reach the local host. Check that the host is running.";
const MSG_TIMEOUT: &str = "The local host did not respond in time.";
const MSG_TOO_LARGE: &str = "The request or response is too large for the host.";
const MSG_UNAUTHORIZED: &str = "The host rejected the token. Check the connection file and try again.";
const MSG_FORBIDDEN: &str = "The host refused this request for this scope.";
const MSG_NOT_FOUND: &str = "The host could not find that item.";
const MSG_CONFLICT: &str = "The host reported a conflict. Refresh the Outpost and try again.";
const MSG_INVALID: &str = "The host rejected the request as invalid.";
const MSG_UNAVAILABLE: &str = "The host is unavailable right now.";
const MSG_SERVER: &str = "The host could not complete the request.";
const MSG_MALFORMED_ERROR: &str = "Host returned a malformed error.";
const MSG_MALFORMED_RESPONSE: &str = "Host returned a malformed response.";

// ---------------------------------------------------------------------------
// Token redaction
// ---------------------------------------------------------------------------

/// Replaces every occurrence of `token` with `[redacted]`. Short or empty
/// tokens are left alone so ordinary text is not mangled.
pub fn redact(text: &str, token: &str) -> String {
    if token.len() < 4 || text.is_empty() {
        return text.to_string();
    }
    text.replace(token, "[redacted]")
}

/// Replaces control characters with spaces and caps the length at 500 chars.
fn clean_text(text: &str) -> String {
    let clean: String = text
        .chars()
        .map(|ch| {
            let code = ch as u32;
            if (code < 0x20 && ch != '\n' && ch != '\t') || code == 0x7f { ' ' } else { ch }
        })
        .collect();
    if clean.chars().count() > 500 { clean.chars().take(500).collect() } else { clean }
}

// ---------------------------------------------------------------------------
// Connection file
// ---------------------------------------------------------------------------

/// The parsed contents of a `mars serve` `connection.json`.
///
/// `Debug` and `Display` redact the token so the value can be logged safely.
#[derive(Clone, PartialEq, Eq)]
pub struct LocalConnection {
    /// Normalized origin: `http://<loopback>[:port]`, no trailing slash.
    pub url: String,
    pub token: String,
    pub owner_id: String,
    pub project_id: String,
}

impl fmt::Debug for LocalConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalConnection")
            .field("url", &self.url)
            .field("token", &"[redacted]")
            .field("owner_id", &self.owner_id)
            .field("project_id", &self.project_id)
            .finish()
    }
}

impl fmt::Display for LocalConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} (owner {}, project {}, token [redacted])", self.url, self.owner_id, self.project_id)
    }
}

fn valid_token(token: &str) -> bool {
    let len = token.len();
    (32..=256).contains(&len) && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Loopback check for a URL host: `localhost`, bracketed `[::1]`, or a dotted
/// quad in `127.0.0.0/8`.
fn is_loopback_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    if h == "localhost" || h == "[::1]" {
        return true;
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() != 4 || parts[0] != "127" {
        return false;
    }
    parts.iter().all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().map(|n| n <= 255).unwrap_or(false))
}

/// Normalizes and validates an `http://` loopback origin (no path, query,
/// fragment or credentials). Returns `http://<host>[:port]` without a trailing slash.
fn normalize_origin(raw: &str) -> Result<String, String> {
    let is_http = raw.len() >= 7 && raw[..7].eq_ignore_ascii_case("http://");
    if !is_http {
        if raw.contains("://") {
            return Err(ERR_HTTP_ONLY.into());
        }
        return Err(ERR_BAD_URL.into());
    }
    let rest = &raw[7..];
    if rest.is_empty() {
        return Err(ERR_BAD_URL.into());
    }
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    let tail = &rest[auth_end..];
    if authority.is_empty() {
        return Err(ERR_BAD_URL.into());
    }
    if authority.contains('@') || raw.contains('?') || raw.contains('#') {
        return Err(ERR_CREDS.into());
    }
    if tail != "/" && !tail.is_empty() {
        return Err(ERR_PATH.into());
    }
    let (host, port): (&str, Option<&str>) = if authority.starts_with('[') {
        let Some(close) = authority.find(']') else {
            return Err(ERR_BAD_URL.into());
        };
        let h = &authority[..=close];
        let after = &authority[close + 1..];
        if after.is_empty() {
            (h, None)
        } else if let Some(p) = after.strip_prefix(':') {
            (h, Some(p))
        } else {
            return Err(ERR_BAD_URL.into());
        }
    } else {
        let colons = authority.matches(':').count();
        if colons > 1 {
            return Err(ERR_BAD_URL.into());
        }
        match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        }
    };
    if host.is_empty() || !host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'[' | b']' | b':')) {
        return Err(ERR_BAD_URL.into());
    }
    if !is_loopback_host(host) {
        return Err(ERR_LOOPBACK.into());
    }
    let host_l = host.to_ascii_lowercase();
    let port_n: Option<u32> = match port {
        None | Some("") => None,
        Some(p) => {
            if p.len() > 5 || !p.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ERR_BAD_URL.into());
            }
            let n: u32 = p.parse().map_err(|_| ERR_BAD_URL.to_string())?;
            if n == 0 || n > 65535 {
                return Err(ERR_BAD_URL.into());
            }
            Some(n)
        }
    };
    Ok(match port_n {
        Some(80) | None => format!("http://{host_l}"),
        Some(p) => format!("http://{host_l}:{p}"),
    })
}

/// Strictly parses a `mars serve` connection file. Error strings are fixed and
/// never echo file content, so the token cannot leak through them.
pub fn parse_connection_file(bytes: &[u8]) -> Result<LocalConnection, String> {
    if bytes.len() > MAX_CONNECTION_FILE_BYTES {
        return Err(ERR_TOO_LARGE_FILE.into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| ERR_NOT_UTF8.to_string())?;
    let raw: Value = serde_json::from_str(text).map_err(|_| ERR_NOT_JSON.to_string())?;
    let Some(obj) = raw.as_object() else {
        return Err(CONNECTION_SHAPE.into());
    };
    if obj.len() != 4 || !["schema_version", "url", "token", "scope"].iter().all(|k| obj.contains_key(*k)) {
        return Err(CONNECTION_SHAPE.into());
    }
    let Some(version) = obj.get("schema_version").and_then(Value::as_u64) else {
        return Err(CONNECTION_SHAPE.into());
    };
    if version != 1 {
        return Err(CONNECTION_SHAPE.into());
    }
    let Some(url_raw) = obj.get("url").and_then(Value::as_str) else {
        return Err(CONNECTION_SHAPE.into());
    };
    if url_raw.len() > 256 {
        return Err(CONNECTION_SHAPE.into());
    }
    let Some(token) = obj.get("token").and_then(Value::as_str) else {
        return Err(CONNECTION_SHAPE.into());
    };
    let Some(scope) = obj.get("scope").and_then(Value::as_object) else {
        return Err(CONNECTION_SHAPE.into());
    };
    if scope.len() != 2 || !scope.contains_key("owner_id") || !scope.contains_key("project_id") {
        return Err(CONNECTION_SHAPE.into());
    }
    let Some(owner_id) = scope.get("owner_id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return Err(CONNECTION_SHAPE.into());
    };
    let Some(project_id) = scope.get("project_id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return Err(CONNECTION_SHAPE.into());
    };
    if !valid_token(token) {
        return Err(ERR_BAD_TOKEN.into());
    }
    let url = normalize_origin(url_raw)?;
    Ok(LocalConnection { url, token: token.to_string(), owner_id: owner_id.to_string(), project_id: project_id.to_string() })
}

fn check_mode(meta: &fs::Metadata) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(ERR_PERMS.into());
        }
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
    }
    Ok(())
}

/// Reads a connection file: rejects symlinks, non-regular files, files readable
/// or writable by group/others (Unix mode must be 0600/0400-style) and files
/// above 16 KiB before parsing.
pub fn read_connection_file(path: &Path) -> Result<LocalConnection, String> {
    let link = fs::symlink_metadata(path).map_err(|_| ERR_OPEN.to_string())?;
    if link.file_type().is_symlink() {
        return Err(ERR_OPEN.into());
    }
    if !link.file_type().is_file() {
        return Err(ERR_NOT_FILE.into());
    }
    check_mode(&link)?;
    if link.len() > MAX_CONNECTION_FILE_BYTES as u64 {
        return Err(ERR_TOO_LARGE_FILE.into());
    }
    let mut file = fs::File::open(path).map_err(|_| ERR_OPEN.to_string())?;
    let meta = file.metadata().map_err(|_| ERR_READ.to_string())?;
    if !meta.is_file() {
        return Err(ERR_NOT_FILE.into());
    }
    check_mode(&meta)?;
    if meta.len() > MAX_CONNECTION_FILE_BYTES as u64 {
        return Err(ERR_TOO_LARGE_FILE.into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.by_ref()
        .take((MAX_CONNECTION_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| ERR_READ.to_string())?;
    if bytes.len() > MAX_CONNECTION_FILE_BYTES {
        return Err(ERR_TOO_LARGE_FILE.into());
    }
    parse_connection_file(&bytes)
}

fn connection_path_from(get: impl Fn(&str) -> Option<String>, home: Option<String>) -> PathBuf {
    if let Some(p) = get("MARS_HOST_CONNECTION").filter(|s| !s.trim().is_empty()) {
        return PathBuf::from(p);
    }
    let base = home.filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    base.join(".mars").join("connection.json")
}

/// `MARS_HOST_CONNECTION` if set, else `~/.mars/connection.json`.
pub fn default_connection_path() -> PathBuf {
    connection_path_from(|k| std::env::var(k).ok(), std::env::var("HOME").ok())
}

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

/// The validated `workbench.describe` result.
#[derive(Debug, Clone, PartialEq)]
pub struct HostDescribe {
    /// Protocol schema version. The frozen describe shape omits the field; when
    /// it is present it must be 1, otherwise this is 1.
    pub schema_version: u32,
    pub scope_owner_id: String,
    pub scope_project_id: String,
    pub workspace_label: String,
    pub capabilities: Value,
    /// The full result as received, for optional fields (`checks`, `providers`, ...).
    pub raw: Value,
}

/// One task (Outpost) from `tasks.list` or `tasks.inspect`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct HostTask {
    #[serde(default)]
    pub schema_version: u32,
    pub task_id: String,
    pub session_id: String,
    pub revision: u64,
    pub request: String,
    pub status: String,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub artifacts: Vec<Value>,
}

impl HostTask {
    /// First non-empty line of the request, trimmed, at most 64 characters.
    pub fn title(&self) -> String {
        let line = self.request.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
        if line.chars().count() > 64 {
            let mut out: String = line.chars().take(63).collect();
            out.push('…');
            out
        } else {
            line.to_string()
        }
    }
}

fn unsupported(version: impl fmt::Display) -> String {
    format!("Host schema version {version} is not supported (expected 1).")
}

fn same_scope(scope: &Value, owner: &str, project: &str) -> bool {
    let Some(obj) = scope.as_object() else {
        return false;
    };
    if let Some(ws) = obj.get("workspace_id") {
        if !ws.as_str().map(|s| !s.is_empty()).unwrap_or(false) {
            return false;
        }
    }
    obj.get("owner_id").and_then(Value::as_str) == Some(owner) && obj.get("project_id").and_then(Value::as_str) == Some(project)
}

const TASK_STATUSES: [&str; 6] = ["pending", "running", "paused", "completed", "cancelled", "failed"];

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/// Typed loopback RPC client. Cheap to clone; clones share the cached
/// description and the request-id counter.
#[derive(Clone)]
pub struct HostClient {
    conn: LocalConnection,
    agent: ureq::Agent,
    described: Arc<Mutex<Option<HostDescribe>>>,
    counter: Arc<AtomicU64>,
    prefix: Arc<String>,
}

impl fmt::Debug for HostClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HostClient").field("connection", &self.conn).finish()
    }
}

impl HostClient {
    pub fn new(conn: &LocalConnection) -> Result<Self, String> {
        Self::new_with_timeout(conn, DEFAULT_TIMEOUT)
    }

    pub fn new_with_timeout(conn: &LocalConnection, timeout: Duration) -> Result<Self, String> {
        let origin = normalize_origin(&conn.url).map_err(|e| e.replace("Connection file ", "Connection "))?;
        if !valid_token(&conn.token) {
            return Err("Connection token has an invalid format.".into());
        }
        if conn.owner_id.is_empty() || conn.project_id.is_empty() {
            return Err("Connection scope is incomplete.".into());
        }
        let clean = LocalConnection { url: origin, token: conn.token.clone(), owner_id: conn.owner_id.clone(), project_id: conn.project_id.clone() };
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .max_redirects(0)
            .http_status_as_error(false)
            .proxy(None)
            .user_agent("MARS-Desktop")
            .build()
            .new_agent();
        let prefix = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
        Ok(Self { conn: clean, agent, described: Arc::new(Mutex::new(None)), counter: Arc::new(AtomicU64::new(1)), prefix: Arc::new(format!("req-{prefix}")) })
    }

    /// The connection in use (token redacted by its `Debug`/`Display`).
    pub fn connection(&self) -> &LocalConnection {
        &self.conn
    }

    fn scrub(&self, text: &str) -> String {
        redact(&clean_text(text), &self.conn.token)
    }

    fn next_request_id(&self) -> String {
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        format!("{}-{n}", self.prefix)
    }

    fn cached_scope(&self) -> Option<Value> {
        let guard = self.described.lock().ok()?;
        guard.as_ref().and_then(|d| d.raw.get("scope")).cloned()
    }

    fn scope_value(&self) -> Result<Value, String> {
        if let Some(scope) = self.cached_scope() {
            return Ok(scope);
        }
        let d = self.describe()?;
        d.raw.get("scope").cloned().ok_or_else(|| MSG_MALFORMED_RESPONSE.to_string())
    }

    /// Sends one RPC and returns the raw `result`. All failures are fixed,
    /// token-free messages.
    fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = if method == "workbench.describe" {
            json!({ "method": method, "params": params })
        } else {
            let scope = self.scope_value()?;
            let context = json!({
                "schema_version": SUPPORTED_SCHEMA_VERSION,
                "scope": scope,
                "request_id": self.next_request_id(),
            });
            json!({ "method": method, "context": context, "params": params })
        };
        let body_text = serde_json::to_string(&body).map_err(|_| "Could not encode the host request.".to_string())?;
        if body_text.len() > MAX_REQUEST_BYTES {
            return Err(self.scrub(MSG_TOO_LARGE));
        }
        let url = format!("{}/v1/rpc", self.conn.url);
        let auth = format!("Bearer {}", self.conn.token);
        let sent = self
            .agent
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .header("Authorization", &auth)
            .send(body_text.as_str());
        let mut resp = match sent {
            Ok(r) => r,
            Err(ureq::Error::Timeout(_)) => return Err(self.scrub(MSG_TIMEOUT)),
            Err(_) => return Err(self.scrub(MSG_UNREACHABLE)),
        };
        let status = resp.status().as_u16();
        let is_json = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_ascii_lowercase().starts_with("application/json"))
            .unwrap_or(false);
        let read = resp.body_mut().with_config().limit(MAX_RESPONSE_BYTES as u64).read_to_string();
        let text = match read {
            Ok(t) => t,
            Err(ureq::Error::BodyExceedsLimit(_)) => return Err(self.scrub(MSG_TOO_LARGE)),
            Err(_) => {
                return Err(self.scrub(&if status >= 500 {
                    format!("Host returned an error (HTTP {status}).")
                } else {
                    format!("Host returned an unreadable response (HTTP {status}).")
                }));
            }
        };
        self.parse_response(status, is_json, &text)
    }

    fn parse_response(&self, status: u16, is_json: bool, text: &str) -> Result<Value, String> {
        let parsed: Option<Value> = if is_json { serde_json::from_str::<Value>(text).ok().filter(|v| v.is_object()) } else { None };
        let status_kind = matches!(status, 401 | 403 | 404 | 409 | 413);
        let Some(obj) = parsed else {
            if status_kind {
                return Err(self.scrub(message_for("", status)));
            }
            return Err(self.scrub(&if status >= 500 {
                format!("Host returned an error (HTTP {status}).")
            } else {
                format!("Host returned an unreadable response (HTTP {status}).")
            }));
        };
        let map = obj.as_object().expect("object checked above");
        if map.len() == 1 && map.contains_key("error") {
            let malformed = || self.scrub(MSG_MALFORMED_ERROR);
            let Some(err) = map.get("error").and_then(Value::as_object) else {
                return Err(malformed());
            };
            let Some(code) = err.get("code").and_then(Value::as_str).filter(|s| !s.is_empty() && s.len() <= 64) else {
                return Err(malformed());
            };
            let Some(message) = err.get("message").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                return Err(malformed());
            };
            let _ = message; // Server text is data only; the client shows its own fixed text.
            return Err(self.scrub(message_for(code, status)));
        }
        if status_kind {
            return Err(self.scrub(message_for("", status)));
        }
        if !(200..300).contains(&status) {
            return Err(self.scrub(&if status >= 500 {
                format!("Host returned an error (HTTP {status}).")
            } else {
                MSG_MALFORMED_RESPONSE.to_string()
            }));
        }
        if map.len() == 1 {
            if let Some(result) = map.get("result") {
                return Ok(result.clone());
            }
        }
        Err(self.scrub(MSG_MALFORMED_RESPONSE))
    }

    /// `workbench.describe`. Validates the scope, capabilities and schema version.
    pub fn describe(&self) -> Result<HostDescribe, String> {
        let value = self.rpc("workbench.describe", json!({}))?;
        let described = self.parse_describe(&value)?;
        if let Ok(mut guard) = self.described.lock() {
            *guard = Some(described.clone());
        }
        Ok(described)
    }

    fn parse_describe(&self, value: &Value) -> Result<HostDescribe, String> {
        let malformed = || MSG_MALFORMED_RESPONSE.to_string();
        let obj = value.as_object().ok_or_else(malformed)?;
        // The frozen describe shape has no schema_version; if a host adds it, it must be 1.
        let schema_version = match obj.get("schema_version") {
            None => SUPPORTED_SCHEMA_VERSION,
            Some(v) => match v.as_u64() {
                Some(1) => 1,
                Some(n) => return Err(unsupported(n)),
                None => return Err(malformed()),
            },
        };
        let scope = obj.get("scope").and_then(Value::as_object).ok_or_else(malformed)?;
        if !same_scope(&Value::Object(scope.clone()), &self.conn.owner_id, &self.conn.project_id) {
            return Err("Host description is for a different scope.".into());
        }
        let scope_owner_id = scope.get("owner_id").and_then(Value::as_str).unwrap_or("").to_string();
        let scope_project_id = scope.get("project_id").and_then(Value::as_str).unwrap_or("").to_string();
        let workspace_label = obj.get("workspaceLabel").and_then(Value::as_str).filter(|s| !s.is_empty() && s.chars().count() <= 200).ok_or_else(malformed)?.to_string();
        let caps = obj.get("capabilities").and_then(Value::as_object).ok_or_else(malformed)?;
        if !caps.get("execute").map(Value::is_boolean).unwrap_or(false) || !caps.get("checkpoint").map(Value::is_boolean).unwrap_or(false) {
            return Err(malformed());
        }
        Ok(HostDescribe {
            schema_version,
            scope_owner_id,
            scope_project_id,
            workspace_label,
            capabilities: Value::Object(caps.clone()),
            raw: value.clone(),
        })
    }

    fn parse_task(&self, value: &Value, expect_id: Option<&str>, expect_session: Option<&str>) -> Result<HostTask, String> {
        let malformed = || "Host returned a malformed task.".to_string();
        let obj = value.as_object().ok_or_else(malformed)?;
        match obj.get("schema_version") {
            None => return Err(malformed()),
            Some(v) => match v.as_u64() {
                Some(1) => {}
                Some(n) => return Err(unsupported(n)),
                None => return Err(malformed()),
            },
        }
        if !same_scope(obj.get("scope").unwrap_or(&Value::Null), &self.conn.owner_id, &self.conn.project_id) {
            return Err("Host returned a task for a different scope.".into());
        }
        let status = obj.get("status").and_then(Value::as_str).ok_or_else(malformed)?;
        if !TASK_STATUSES.contains(&status) {
            return Err(malformed());
        }
        let task: HostTask = serde_json::from_value(value.clone()).map_err(|_| malformed())?;
        if task.task_id.trim().is_empty() || task.session_id.trim().is_empty() || task.request.is_empty() {
            return Err(malformed());
        }
        if let Some(id) = expect_id {
            if task.task_id != id {
                return Err("Host returned a task with a different id.".into());
            }
        }
        if let Some(sid) = expect_session {
            if task.session_id != sid {
                return Err("Host returned a task with a different session.".into());
            }
        }
        Ok(task)
    }

    /// `tasks.list`: every task in the connection's scope.
    pub fn list_tasks(&self) -> Result<Vec<HostTask>, String> {
        let value = self.rpc("tasks.list", json!({}))?;
        let arr = value.as_array().ok_or_else(|| "Host returned a malformed task list.".to_string())?;
        let mut out = Vec::with_capacity(arr.len());
        let mut seen = std::collections::HashSet::new();
        for item in arr {
            let task = self.parse_task(item, None, None)?;
            if !seen.insert(task.task_id.clone()) {
                return Err("Host returned a malformed task list.".into());
            }
            out.push(task);
        }
        Ok(out)
    }

    /// `tasks.inspect`: one task and its host-side projections (raw JSON in `raw`).
    pub fn inspect_task(&self, task_id: &str) -> Result<HostTask, String> {
        check_id(task_id)?;
        let value = self.rpc("tasks.inspect", json!({ "task_id": task_id }))?;
        self.parse_task(&value, Some(task_id), None)
    }

    /// `tasks.events`: earliest events after `after_event_id` (or from the
    /// start), in order. Continue from the last `event_id` until the page is empty.
    pub fn events(&self, task_id: &str, after_event_id: Option<&str>) -> Result<Vec<Value>, String> {
        check_id(task_id)?;
        let mut params = serde_json::Map::new();
        params.insert("task_id".into(), json!(task_id));
        if let Some(cursor) = after_event_id {
            check_id(cursor)?;
            params.insert("after_event_id".into(), json!(cursor));
        }
        let value = self.rpc("tasks.events", Value::Object(params))?;
        let malformed = || "Host returned a malformed event batch.".to_string();
        let arr = value.as_array().ok_or_else(malformed)?;
        let mut seen = std::collections::HashSet::new();
        for ev in arr {
            let obj = ev.as_object().ok_or_else(malformed)?;
            match obj.get("schema_version").and_then(Value::as_u64) {
                Some(1) => {}
                Some(n) => return Err(unsupported(n)),
                None => return Err(malformed()),
            }
            let eid = obj.get("event_id").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(malformed)?;
            if Some(eid) == after_event_id || !seen.insert(eid.to_string()) {
                return Err(malformed());
            }
            if obj.get("task_id").and_then(Value::as_str) != Some(task_id) {
                return Err(malformed());
            }
            if !same_scope(obj.get("scope").unwrap_or(&Value::Null), &self.conn.owner_id, &self.conn.project_id) {
                return Err(malformed());
            }
        }
        Ok(arr.clone())
    }

    /// `tasks.artifact`: artifact metadata and base64 content for one ref from `tasks.inspect`.
    pub fn artifact(&self, task_id: &str, artifact_ref: &Value) -> Result<Value, String> {
        check_id(task_id)?;
        if !artifact_ref.is_object() {
            return Err("An artifact reference must be an object from the task record.".into());
        }
        let value = self.rpc("tasks.artifact", json!({ "task_id": task_id, "artifact": artifact_ref }))?;
        let malformed = || "Host returned a malformed artifact.".to_string();
        let obj = value.as_object().ok_or_else(malformed)?;
        if !obj.get("data_base64").map(Value::is_string).unwrap_or(false) || !obj.get("media_type").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(false) {
            return Err(malformed());
        }
        Ok(value)
    }

    /// `tasks.diff`: the current candidate diff for one task.
    pub fn diff(&self, task_id: &str) -> Result<Value, String> {
        check_id(task_id)?;
        let value = self.rpc("tasks.diff", json!({ "task_id": task_id }))?;
        let malformed = || "Host returned a malformed diff.".to_string();
        let obj = value.as_object().ok_or_else(malformed)?;
        let files = obj.get("files").and_then(Value::as_array).ok_or_else(malformed)?;
        let mut paths = std::collections::HashSet::new();
        for f in files {
            let fo = f.as_object().ok_or_else(malformed)?;
            let path = fo.get("path").and_then(Value::as_str).filter(|s| !s.is_empty() && s.len() <= 4096).ok_or_else(malformed)?;
            let status = fo.get("status").and_then(Value::as_str).ok_or_else(malformed)?;
            if !matches!(status, "added" | "modified" | "deleted") || !fo.get("patch").map(Value::is_string).unwrap_or(false) {
                return Err(malformed());
            }
            if !paths.insert(path.to_string()) {
                return Err(malformed());
            }
        }
        Ok(value)
    }

    /// `tasks.create`: stores a fresh pending task (revision 0) and returns it.
    pub fn create_task(&self, task: &Value) -> Result<HostTask, String> {
        if !task.is_object() {
            return Err("Task must be an object.".into());
        }
        let Some(task_id) = task.get("task_id").and_then(Value::as_str) else {
            return Err("Task must include a task_id.".into());
        };
        let Some(session_id) = task.get("session_id").and_then(Value::as_str) else {
            return Err("Task must include a session_id.".into());
        };
        let value = self.rpc("tasks.create", json!({ "task": task }))?;
        self.parse_task(&value, Some(task_id), Some(session_id))
    }

    /// `tasks.start`: starts a pending task with explicit Read/Write/Execute approvals.
    pub fn start_task(&self, task_id: &str, revision: u64, approvals: &Value, model: Option<&str>) -> Result<HostTask, String> {
        check_id(task_id)?;
        let Some(appr) = approvals.as_object() else {
            return Err("Approvals must be an object with read, write and execute booleans.".into());
        };
        for key in ["read", "write", "execute"] {
            if !appr.get(key).map(Value::is_boolean).unwrap_or(false) {
                return Err("Approvals must be an object with read, write and execute booleans.".into());
            }
        }
        let mut params = serde_json::Map::new();
        params.insert("task_id".into(), json!(task_id));
        params.insert("expected_revision".into(), json!(revision));
        params.insert("approvals".into(), approvals.clone());
        if let Some(m) = model {
            check_id(m)?;
            params.insert("model_id".into(), json!(m));
        }
        let value = self.rpc("tasks.start", Value::Object(params))?;
        self.parse_task(&value, Some(task_id), None)
    }

    /// `tasks.steer`: adds an instruction to a running task.
    pub fn steer_task(&self, task_id: &str, instruction: &str) -> Result<(), String> {
        check_id(task_id)?;
        let len = instruction.chars().count();
        if instruction.trim().is_empty() || len > 16_384 {
            return Err("Instruction must be 1 to 16384 characters.".into());
        }
        let value = self.rpc("tasks.steer", json!({ "task_id": task_id, "instruction": instruction }))?;
        expect_null(value)
    }

    /// `tasks.cancel`: asks the host to cancel a task.
    pub fn cancel_task(&self, task_id: &str) -> Result<(), String> {
        check_id(task_id)?;
        let value = self.rpc("tasks.cancel", json!({ "task_id": task_id }))?;
        expect_null(value)
    }
}

fn check_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.chars().count() > 256 {
        return Err("An id must be 1 to 256 characters.".into());
    }
    Ok(())
}

fn expect_null(value: Value) -> Result<(), String> {
    if value.is_null() {
        Ok(())
    } else {
        Err(MSG_MALFORMED_RESPONSE.into())
    }
}

fn message_for(code: &str, status: u16) -> &'static str {
    match code {
        "conflict" | "revision_conflict" | "stale_revision" | "invalid_transition" | "workspace_modified" => MSG_CONFLICT,
        "unauthorized" | "unauthenticated" => MSG_UNAUTHORIZED,
        "forbidden" | "permission_denied" | "scope_denied" => MSG_FORBIDDEN,
        "not_found" => MSG_NOT_FOUND,
        "invalid_request" | "unknown_cursor" => MSG_INVALID,
        "too_large" => MSG_TOO_LARGE,
        "unavailable" => MSG_UNAVAILABLE,
        _ => match status {
            401 => MSG_UNAUTHORIZED,
            403 => MSG_FORBIDDEN,
            404 => MSG_NOT_FOUND,
            409 => MSG_CONFLICT,
            413 => MSG_TOO_LARGE,
            _ => MSG_SERVER,
        },
    }
}

// ---------------------------------------------------------------------------
// Tests: a real loopback fake server speaks HTTP/1.1 to the real client.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
    use std::thread::{self, JoinHandle};

    const TOKEN: &str = "test_workbench_token_not_a_real_secret_123456";
    const OTHER_TOKEN: &str = "another_test_token_abcdefghijklmnopqrstuvwxyz012345";

    fn conn_json(url: &str, token: &str) -> String {
        format!(r#"{{"schema_version":1,"url":"{url}","token":"{token}","scope":{{"owner_id":"owner","project_id":"project"}}}}"#)
    }

    #[derive(Clone, Debug)]
    struct Recorded {
        method: String,
        path: String,
        headers: HashMap<String, String>,
        body: String,
    }

    impl Recorded {
        fn json(&self) -> Value {
            serde_json::from_str(&self.body).expect("request body is JSON")
        }
        fn header(&self, name: &str) -> Option<&str> {
            self.headers.get(&name.to_ascii_lowercase()).map(String::as_str)
        }
    }

    #[derive(Clone)]
    struct Reply {
        status: u16,
        content_type: String,
        body: String,
    }

    impl Reply {
        fn ok(result: Value) -> Self {
            Self { status: 200, content_type: "application/json; charset=utf-8".into(), body: json!({ "result": result }).to_string() }
        }
        fn raw(status: u16, content_type: &str, body: impl Into<String>) -> Self {
            Self { status, content_type: content_type.into(), body: body.into() }
        }
        fn error(status: u16, code: &str) -> Self {
            Self::raw(status, "application/json", json!({ "error": { "code": code, "message": "fixed host message" } }).to_string())
        }
    }

    type Handler = Arc<dyn Fn(&Recorded) -> Reply + Send + Sync>;

    struct FakeServer {
        addr: SocketAddr,
        requests: Arc<Mutex<Vec<Recorded>>>,
        stop: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl FakeServer {
        fn start(handler: impl Fn(&Recorded) -> Reply + Send + Sync + 'static) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
            let addr = listener.local_addr().expect("local addr");
            listener.set_nonblocking(true).expect("nonblocking");
            let requests = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let reqs = requests.clone();
            let stop_t = stop.clone();
            let handler: Handler = Arc::new(handler);
            let handle = thread::spawn(move || {
                while !stop_t.load(AtomicOrdering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let reqs = reqs.clone();
                            let handler = handler.clone();
                            thread::spawn(move || handle_conn(stream, reqs, handler));
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(3)),
                        Err(_) => break,
                    }
                }
            });
            Self { addr, requests, stop, handle: Some(handle) }
        }
        fn url(&self) -> String {
            format!("http://{}", self.addr)
        }
        fn conn(&self, token: &str) -> LocalConnection {
            parse_conn(&self.url(), token).expect("valid connection file")
        }
        fn client(&self) -> HostClient {
            HostClient::new(&self.conn(TOKEN)).expect("client")
        }
        fn requests(&self) -> Vec<Recorded> {
            self.requests.lock().unwrap().clone()
        }
    }

    impl Drop for FakeServer {
        fn drop(&mut self) {
            self.stop.store(true, AtomicOrdering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn find_headers_end(buf: &[u8]) -> Option<usize> {
        buf.windows(4).position(|w| w == b"\r\n\r\n")
    }

    fn handle_conn(mut stream: TcpStream, reqs: Arc<Mutex<Vec<Recorded>>>, handler: Handler) {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            match stream.read(&mut tmp) {
                Ok(0) => break None,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(i) = find_headers_end(&buf) {
                        break Some(i);
                    }
                    if buf.len() > 64 * 1024 {
                        break None;
                    }
                }
                Err(_) => break None,
            }
        };
        let Some(end) = header_end else { return };
        let head = String::from_utf8_lossy(&buf[..end]).to_string();
        let mut lines = head.split("\r\n");
        let request_line = lines.next().unwrap_or("");
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let content_len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
        let mut body_bytes = buf[end + 4..].to_vec();
        while body_bytes.len() < content_len {
            match stream.read(&mut tmp) {
                Ok(0) => break,
                Ok(n) => body_bytes.extend_from_slice(&tmp[..n]),
                Err(_) => break,
            }
        }
        body_bytes.truncate(content_len);
        let rec = Recorded { method, path, headers, body: String::from_utf8_lossy(&body_bytes).to_string() };
        reqs.lock().unwrap().push(rec.clone());
        let reply = handler(&rec);
        let reason = match reply.status {
            200 => "OK",
            302 => "Found",
            400 => "Bad Request",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            409 => "Conflict",
            413 => "Payload Too Large",
            500 => "Internal Server Error",
            _ => "Status",
        };
        let head = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            reply.status,
            reason,
            reply.content_type,
            reply.body.len()
        );
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(reply.body.as_bytes());
        let _ = stream.flush();
    }

    fn describe_result() -> Value {
        json!({
            "scope": { "owner_id": "owner", "project_id": "project", "workspace_id": "ws-1" },
            "workspaceLabel": "fixture",
            "capabilities": { "execute": false, "checkpoint": true }
        })
    }

    fn task_json(id: &str, status: &str, request: &str, revision: u64) -> Value {
        json!({
            "schema_version": 1,
            "task_id": id,
            "session_id": format!("session-{id}"),
            "scope": { "owner_id": "owner", "project_id": "project", "workspace_id": "ws-1" },
            "revision": revision,
            "request": request,
            "acceptance_criteria": ["Tests pass"],
            "budget": { "max_tokens": 1000, "max_usd": 0.0, "max_duration_ms": 1000, "max_depth": 0, "max_concurrency": 1 },
            "status": status,
            "specialist_revision": null,
            "artifacts": []
        })
    }

    fn event_json(id: &str, task_id: &str) -> Value {
        json!({
            "schema_version": 1,
            "event_id": id,
            "scope": { "owner_id": "owner", "project_id": "project", "workspace_id": "ws-1" },
            "session_id": format!("session-{task_id}"),
            "task_id": task_id,
            "occurred_at": "2026-11-01T12:00:00.000Z",
            "event_type": "execution.observed",
            "parent_event_id": null,
            "run_id": "run-1",
            "producer": "fixture",
            "versions": [{ "component": "fixture", "revision": "1" }],
            "payload": {},
            "source_event_ids": [],
            "access": "private"
        })
    }

    fn standard_handler(req: &Recorded) -> Reply {
        let body = req.json();
        let method = body.get("method").and_then(Value::as_str).unwrap_or("");
        let params = body.get("params").cloned().unwrap_or(Value::Null);
        match method {
            "workbench.describe" => Reply::ok(describe_result()),
            "tasks.list" => Reply::ok(json!([
                task_json("task-1", "pending", "Fix the CSV parser\nMore detail here", 0),
                task_json("task-2", "running", "Write the release notes", 2),
            ])),
            "tasks.inspect" => match params.get("task_id").and_then(Value::as_str) {
                Some("task-1") => {
                    let mut t = task_json("task-1", "pending", "Fix the CSV parser", 0);
                    t["usage_totals"] = json!({ "input_tokens": 10, "output_tokens": 5, "cost_usd": 0.0 });
                    Reply::ok(t)
                }
                _ => Reply::error(404, "not_found"),
            },
            "tasks.events" => {
                let tid = params.get("task_id").and_then(Value::as_str).unwrap_or("");
                match params.get("after_event_id").and_then(Value::as_str) {
                    None => Reply::ok(json!([event_json("ev-1", tid), event_json("ev-2", tid)])),
                    Some("ev-1") => Reply::ok(json!([event_json("ev-2", tid)])),
                    Some("ev-2") => Reply::ok(json!([])),
                    Some(_) => Reply::error(400, "unknown_cursor"),
                }
            }
            "tasks.artifact" => Reply::ok(json!({ "data_base64": "aGVsbG8=", "media_type": "text/plain" })),
            "tasks.diff" => Reply::ok(json!({
                "files": [{ "path": "src/a.ts", "status": "modified", "patch": "@@ -1 +1 @@" }],
                "digest": "a".repeat(64)
            })),
            "tasks.create" => {
                let mut task = params.get("task").cloned().unwrap_or(Value::Null);
                task["status"] = json!("pending");
                task["revision"] = json!(0);
                Reply::ok(task)
            }
            "tasks.start" => {
                let id = params.get("task_id").and_then(Value::as_str).unwrap_or("task-1");
                Reply::ok(task_json(id, "running", "Fix the CSV parser", 1))
            }
            "tasks.steer" | "tasks.cancel" => Reply::ok(Value::Null),
            _ => Reply::error(404, "not_found"),
        }
    }

    /// Like `FakeServer::start`, but always answers the describe probe normally
    /// so the test can exercise malformed results of the method it calls.
    fn custom(handler: impl Fn(&Recorded) -> Reply + Send + Sync + 'static) -> FakeServer {
        FakeServer::start(move |req| {
            if req.json()["method"] == "workbench.describe" {
                Reply::ok(describe_result())
            } else {
                handler(req)
            }
        })
    }

    fn new_task_value() -> Value {
        task_json("task-9", "pending", "Summarize the release", 0)
    }

    fn valid_approvals() -> Value {
        json!({ "read": true, "write": false, "execute": false })
    }

    // ---- connection file parsing ------------------------------------------

    fn parse_conn(url: &str, token: &str) -> Result<LocalConnection, String> {
        parse_connection_file(conn_json(url, token).as_bytes())
    }

    #[test]
    fn parses_exact_shape_and_normalizes_origin() {
        let c = parse_conn("http://127.0.0.1:7331", TOKEN).unwrap();
        assert_eq!(c.url, "http://127.0.0.1:7331");
        assert_eq!(c.owner_id, "owner");
        assert_eq!(c.project_id, "project");
        let c = parse_connection_file(conn_json("HTTP://LOCALHOST:7331/", TOKEN).as_bytes()).unwrap();
        assert_eq!(c.url, "http://localhost:7331");
        let c = parse_connection_file(conn_json("http://[::1]:8080", TOKEN).as_bytes()).unwrap();
        assert_eq!(c.url, "http://[::1]:8080");
        let c = parse_connection_file(conn_json("http://127.8.9.10", TOKEN).as_bytes()).unwrap();
        assert_eq!(c.url, "http://127.8.9.10");
        // Default port 80 and empty port normalize away.
        let c = parse_connection_file(conn_json("http://127.0.0.1:80/", TOKEN).as_bytes()).unwrap();
        assert_eq!(c.url, "http://127.0.0.1");
        let c = parse_connection_file(conn_json("http://127.0.0.1:/", TOKEN).as_bytes()).unwrap();
        assert_eq!(c.url, "http://127.0.0.1");
    }

    #[test]
    fn connection_file_rejects_bad_shapes_without_echoing_content() {
        let shape = "Connection file must contain exactly schema_version 1, url, token and scope {owner_id, project_id}.";
        assert_eq!(parse_connection_file(b"{not json").unwrap_err(), "Connection file is not valid JSON.");
        assert_eq!(parse_connection_file(&[0xff, 0xfe]).unwrap_err(), "Connection file is not valid UTF-8.");
        let oversized = vec![b' '; MAX_CONNECTION_FILE_BYTES + 1];
        assert_eq!(parse_connection_file(&oversized).unwrap_err(), "Connection file is larger than 16 KiB.");
        let missing_token = format!(r#"{{"schema_version":1,"url":"http://127.0.0.1:7331","scope":{{"owner_id":"owner","project_id":"project"}}}}"#);
        assert_eq!(parse_connection_file(missing_token.as_bytes()).unwrap_err(), shape);
        let extra = format!(r#"{{"schema_version":1,"url":"http://127.0.0.1:7331","token":"{TOKEN}","scope":{{"owner_id":"owner","project_id":"project"}},"extra":1}}"#);
        assert_eq!(parse_connection_file(extra.as_bytes()).unwrap_err(), shape);
        let v2 = format!(r#"{{"schema_version":2,"url":"http://127.0.0.1:7331","token":"{TOKEN}","scope":{{"owner_id":"owner","project_id":"project"}}}}"#);
        assert_eq!(parse_connection_file(v2.as_bytes()).unwrap_err(), shape);
        let empty_owner = format!(r#"{{"schema_version":1,"url":"http://127.0.0.1:7331","token":"{TOKEN}","scope":{{"owner_id":"","project_id":"project"}}}}"#);
        assert_eq!(parse_connection_file(empty_owner.as_bytes()).unwrap_err(), shape);
        let scope_extra = format!(r#"{{"schema_version":1,"url":"http://127.0.0.1:7331","token":"{TOKEN}","scope":{{"owner_id":"owner","project_id":"project","workspace_id":"w"}}}}"#);
        assert_eq!(parse_connection_file(scope_extra.as_bytes()).unwrap_err(), shape);
        let long_url = format!(r#"{{"schema_version":1,"url":"http://127.0.0.1:7331/{}","token":"{TOKEN}","scope":{{"owner_id":"owner","project_id":"project"}}}}"#, "a".repeat(300));
        assert_eq!(parse_connection_file(long_url.as_bytes()).unwrap_err(), shape);
        // Errors never contain the token bytes.
        for bad in [v2.as_str(), empty_owner.as_str(), extra.as_str()] {
            let err = parse_connection_file(bad.as_bytes()).unwrap_err();
            assert!(!err.contains(TOKEN));
        }
    }

    #[test]
    fn connection_file_rejects_bad_tokens_and_urls() {
        let shape_url = "http://127.0.0.1:7331";
        assert_eq!(parse_conn(shape_url, "short").unwrap_err(), "Connection file token has an invalid format.");
        let bad_char = format!(r#"{{"schema_version":1,"url":"{shape_url}","token":"{}","scope":{{"owner_id":"owner","project_id":"project"}}}}"#, "a".repeat(31) + "!");
        assert_eq!(parse_connection_file(bad_char.as_bytes()).unwrap_err(), "Connection file token has an invalid format.");
        let too_long = format!(r#"{{"schema_version":1,"url":"{shape_url}","token":"{}","scope":{{"owner_id":"owner","project_id":"project"}}}}"#, "a".repeat(257));
        assert_eq!(parse_connection_file(too_long.as_bytes()).unwrap_err(), "Connection file token has an invalid format.");
        assert_eq!(parse_conn("https://127.0.0.1:7331", TOKEN).unwrap_err(), "Connection file url must use http on a loopback address.");
        assert_eq!(parse_conn("ftp://127.0.0.1:7331", TOKEN).unwrap_err(), "Connection file url must use http on a loopback address.");
        assert_eq!(parse_conn("http://example.com:7331", TOKEN).unwrap_err(), "Connection file url must be a loopback address.");
        assert_eq!(parse_conn("http://localhost.evil.com:7331", TOKEN).unwrap_err(), "Connection file url must be a loopback address.");
        assert_eq!(parse_conn("http://128.0.0.1:7331", TOKEN).unwrap_err(), "Connection file url must be a loopback address.");
        assert_eq!(parse_conn("http://127.0.0.256:7331", TOKEN).unwrap_err(), "Connection file url must be a loopback address.");
        assert_eq!(parse_conn("http://user:pass@127.0.0.1:7331", TOKEN).unwrap_err(), "Connection file url must not contain credentials, a query or a fragment.");
        assert_eq!(parse_conn("http://127.0.0.1:7331/?x=1", TOKEN).unwrap_err(), "Connection file url must not contain credentials, a query or a fragment.");
        assert_eq!(parse_conn("http://127.0.0.1:7331/#frag", TOKEN).unwrap_err(), "Connection file url must not contain credentials, a query or a fragment.");
        assert_eq!(parse_conn("http://127.0.0.1:7331/v1/rpc", TOKEN).unwrap_err(), "Connection file url must be a root URL with no path.");
        assert_eq!(parse_conn("not a url", TOKEN).unwrap_err(), "Connection file url is not a valid URL.");
        assert_eq!(parse_conn("http://127.0.0.1:99999", TOKEN).unwrap_err(), "Connection file url is not a valid URL.");
        assert_eq!(parse_conn("http://127.0.0.1:0", TOKEN).unwrap_err(), "Connection file url is not a valid URL.");
    }

    // ---- reading files -----------------------------------------------------

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mars-hostbridge-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_mode(path: &Path, body: &[u8], mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, body).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn reads_private_connection_file_and_rejects_loose_modes() {
        let dir = temp_dir("read");
        let body = conn_json("http://127.0.0.1:7331", TOKEN);
        let good = dir.join("good.json");
        let loose = dir.join("loose.json");
        let big = dir.join("big.json");
        #[cfg(unix)]
        {
            write_mode(&good, body.as_bytes(), 0o600);
            write_mode(&loose, body.as_bytes(), 0o644);
            let mut bytes = body.clone().into_bytes();
            bytes.resize(MAX_CONNECTION_FILE_BYTES + 10, b' ');
            write_mode(&big, &bytes, 0o600);
        }
        #[cfg(not(unix))]
        {
            fs::write(&good, body.as_bytes()).unwrap();
            let mut bytes = body.clone().into_bytes();
            bytes.resize(MAX_CONNECTION_FILE_BYTES + 10, b' ');
            fs::write(&big, &bytes).unwrap();
        }
        let c = read_connection_file(&good).unwrap();
        assert_eq!(c.url, "http://127.0.0.1:7331");
        #[cfg(unix)]
        {
            let err = read_connection_file(&loose).unwrap_err();
            assert!(err.contains("chmod 600"), "{err}");
            assert!(!err.contains(TOKEN));
        }
        assert_eq!(read_connection_file(&big).unwrap_err(), "Connection file is larger than 16 KiB.");
        assert_eq!(read_connection_file(&dir).unwrap_err(), "Connection file is not a regular file.");
        assert_eq!(read_connection_file(&dir.join("missing.json")).unwrap_err(), "Could not open the connection file.");
        #[cfg(unix)]
        {
            let link = dir.join("link.json");
            std::os::unix::fs::symlink(&good, &link).unwrap();
            assert_eq!(read_connection_file(&link).unwrap_err(), "Could not open the connection file.");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_connection_path_prefers_env_then_home() {
        let p = connection_path_from(|k| (k == "MARS_HOST_CONNECTION").then(|| "/tmp/custom.json".to_string()), Some("/home/u".into()));
        assert_eq!(p, PathBuf::from("/tmp/custom.json"));
        let p = connection_path_from(|_| None, Some("/home/u".into()));
        assert_eq!(p, PathBuf::from("/home/u/.mars/connection.json"));
        let p = connection_path_from(|_| Some("  ".into()), None);
        assert_eq!(p, PathBuf::from("./.mars/connection.json"));
        // The public helper returns an absolute or home-based path.
        assert!(default_connection_path().to_string_lossy().ends_with("connection.json"));
    }

    // ---- redaction ---------------------------------------------------------

    #[test]
    fn debug_display_and_redaction_never_show_the_token() {
        let conn = parse_conn("http://127.0.0.1:7331", TOKEN).unwrap();
        let dbg = format!("{conn:?}");
        let disp = format!("{conn}");
        assert!(!dbg.contains(TOKEN), "{dbg}");
        assert!(!disp.contains(TOKEN), "{disp}");
        assert!(dbg.contains("[redacted]"));
        assert!(disp.contains("[redacted]"));
        assert_eq!(redact(&format!("before {TOKEN} after"), TOKEN), "before [redacted] after");
        assert_eq!(redact("nothing here", "x"), "nothing here");
        let many = format!("{TOKEN} and {TOKEN} again");
        assert_eq!(redact(&many, TOKEN), "[redacted] and [redacted] again");
    }

    // ---- read methods (X0) --------------------------------------------------

    #[test]
    fn describe_validates_scope_and_versions() {
        let server = FakeServer::start(standard_handler);
        let client = server.client();
        let d = client.describe().unwrap();
        assert_eq!(d.schema_version, 1);
        assert_eq!(d.scope_owner_id, "owner");
        assert_eq!(d.scope_project_id, "project");
        assert_eq!(d.workspace_label, "fixture");
        assert_eq!(d.capabilities["execute"], json!(false));
        assert_eq!(d.capabilities["checkpoint"], json!(true));
        let reqs = server.requests();
        assert_eq!(reqs.len(), 1);
        let body = reqs[0].json();
        assert_eq!(body["method"], "workbench.describe");
        assert_eq!(body["params"], json!({}));
        assert!(body.get("context").is_none(), "describe carries no context");
        assert_eq!(reqs[0].method, "POST");
        assert_eq!(reqs[0].path, "/v1/rpc");
        assert_eq!(reqs[0].header("authorization"), Some(format!("Bearer {TOKEN}").as_str()));
        assert!(reqs[0].header("content-type").unwrap().starts_with("application/json"));
        assert!(reqs[0].header("origin").is_none(), "no Origin header is sent");
    }

    #[test]
    fn describe_rejects_unsupported_versions_and_wrong_scope() {
        let mut v2 = describe_result();
        v2["schema_version"] = json!(2);
        let server = FakeServer::start(move |_| Reply::ok(v2.clone()));
        let client = server.client();
        assert_eq!(client.describe().unwrap_err(), "Host schema version 2 is not supported (expected 1).");

        let mut wrong = describe_result();
        wrong["scope"]["project_id"] = json!("other-project");
        let server = FakeServer::start(move |_| Reply::ok(wrong.clone()));
        let client = server.client();
        assert_eq!(client.describe().unwrap_err(), "Host description is for a different scope.");

        let mut bad_caps = describe_result();
        bad_caps["capabilities"]["execute"] = json!("yes");
        let server = FakeServer::start(move |_| Reply::ok(bad_caps.clone()));
        let client = server.client();
        assert_eq!(client.describe().unwrap_err(), MSG_MALFORMED_RESPONSE);
    }

    #[test]
    fn list_tasks_returns_validated_tasks_with_titles() {
        let server = FakeServer::start(standard_handler);
        let client = server.client();
        let tasks = client.list_tasks().unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].task_id, "task-1");
        assert_eq!(tasks[0].status, "pending");
        assert_eq!(tasks[0].title(), "Fix the CSV parser");
        assert_eq!(tasks[1].title(), "Write the release notes");
        let reqs = server.requests();
        // The first call is a describe probe that supplies the context scope.
        assert_eq!(reqs.len(), 2);
        assert_eq!(reqs[0].json()["method"], "workbench.describe");
        let body = reqs[1].json();
        assert_eq!(body["method"], "tasks.list");
        assert_eq!(body["params"], json!({}));
        assert_eq!(body["context"]["schema_version"], 1);
        assert_eq!(body["context"]["scope"], json!({ "owner_id": "owner", "project_id": "project", "workspace_id": "ws-1" }));
        let rid = body["context"]["request_id"].as_str().unwrap();
        assert!(!rid.is_empty() && rid.len() <= 256);
        // Token appears only in the Authorization header, never in the body.
        assert!(!reqs[1].body.contains(TOKEN));
    }

    #[test]
    fn list_tasks_rejects_malformed_or_foreign_tasks() {
        let mut foreign = task_json("task-1", "pending", "x", 0);
        foreign["scope"]["owner_id"] = json!("someone-else");
        let server = custom(move |_| Reply::ok(json!([foreign.clone()])));
        let client = server.client();
        assert_eq!(client.list_tasks().unwrap_err(), "Host returned a task for a different scope.");

        let mut v2 = task_json("task-1", "pending", "x", 0);
        v2["schema_version"] = json!(2);
        let server = custom(move |_| Reply::ok(json!([v2.clone()])));
        let client = server.client();
        assert_eq!(client.list_tasks().unwrap_err(), "Host schema version 2 is not supported (expected 1).");

        let bad_status = task_json("task-1", "exploded", "x", 0);
        let server = custom(move |_| Reply::ok(json!([bad_status.clone()])));
        let client = server.client();
        assert_eq!(client.list_tasks().unwrap_err(), "Host returned a malformed task.");

        let dup = json!([task_json("task-1", "pending", "a", 0), task_json("task-1", "pending", "b", 0)]);
        let server = custom(move |_| Reply::ok(dup.clone()));
        let client = server.client();
        assert_eq!(client.list_tasks().unwrap_err(), "Host returned a malformed task list.");
    }

    #[test]
    fn inspect_task_round_trip_and_not_found() {
        let server = FakeServer::start(standard_handler);
        let client = server.client();
        let task = client.inspect_task("task-1").unwrap();
        assert_eq!(task.task_id, "task-1");
        let err = client.inspect_task("task-404").unwrap_err();
        assert_eq!(err, MSG_NOT_FOUND);
        let reqs = server.requests();
        let inspect = reqs.iter().filter(|r| r.json()["method"] == "tasks.inspect").collect::<Vec<_>>();
        assert_eq!(inspect.len(), 2);
        assert_eq!(inspect[0].json()["params"], json!({ "task_id": "task-1" }));
        assert!(client.inspect_task("").is_err());
    }

    #[test]
    fn events_use_a_cursor_and_validate_the_batch() {
        let server = FakeServer::start(standard_handler);
        let client = server.client();
        let page1 = client.events("task-1", None).unwrap();
        let ids1: Vec<&str> = page1.iter().map(|e| e["event_id"].as_str().unwrap()).collect();
        assert_eq!(ids1, vec!["ev-1", "ev-2"]);
        let page2 = client.events("task-1", Some("ev-1")).unwrap();
        assert_eq!(page2.len(), 1);
        assert_eq!(page2[0]["event_id"], "ev-2");
        let page3 = client.events("task-1", Some("ev-2")).unwrap();
        assert!(page3.is_empty());
        assert_eq!(client.events("task-1", Some("ev-9")).unwrap_err(), MSG_INVALID);
        let reqs = server.requests();
        let events: Vec<Value> = reqs.iter().filter(|r| r.json()["method"] == "tasks.events").map(|r| r.json()["params"].clone()).collect();
        assert_eq!(events[0], json!({ "task_id": "task-1" }));
        assert_eq!(events[1], json!({ "task_id": "task-1", "after_event_id": "ev-1" }));
        assert_eq!(events[2], json!({ "task_id": "task-1", "after_event_id": "ev-2" }));
    }

    #[test]
    fn events_reject_duplicates_wrong_task_and_future_versions() {
        let make = |events: Value| custom(move |_| Reply::ok(events.clone()));
        let server = make(json!([event_json("ev-1", "task-1"), event_json("ev-1", "task-1")]));
        assert_eq!(server.client().events("task-1", None).unwrap_err(), "Host returned a malformed event batch.");
        let server = make(json!([event_json("ev-1", "task-OTHER")]));
        assert_eq!(server.client().events("task-1", None).unwrap_err(), "Host returned a malformed event batch.");
        let mut future = event_json("ev-1", "task-1");
        future["schema_version"] = json!(3);
        let server = make(json!([future]));
        assert_eq!(server.client().events("task-1", None).unwrap_err(), "Host schema version 3 is not supported (expected 1).");
        let mut foreign = event_json("ev-1", "task-1");
        foreign["scope"]["project_id"] = json!("other");
        let server = make(json!([foreign]));
        assert_eq!(server.client().events("task-1", None).unwrap_err(), "Host returned a malformed event batch.");
    }

    #[test]
    fn artifact_and_diff_round_trip() {
        let server = FakeServer::start(standard_handler);
        let client = server.client();
        let art_ref = json!({ "artifact_id": "artifact-1", "sha256": "b".repeat(64), "media_type": "text/plain", "byte_length": 5 });
        let art = client.artifact("task-1", &art_ref).unwrap();
        assert_eq!(art["data_base64"], "aGVsbG8=");
        assert_eq!(art["media_type"], "text/plain");
        assert!(client.artifact("task-1", &json!("not-an-object")).is_err());
        let diff = client.diff("task-1").unwrap();
        assert_eq!(diff["files"][0]["path"], "src/a.ts");
        assert_eq!(diff["files"][0]["status"], "modified");
        let reqs = server.requests();
        let art_params = reqs.iter().find(|r| r.json()["method"] == "tasks.artifact").unwrap().json()["params"].clone();
        assert_eq!(art_params, json!({ "task_id": "task-1", "artifact": art_ref }));
        let diff_params = reqs.iter().find(|r| r.json()["method"] == "tasks.diff").unwrap().json()["params"].clone();
        assert_eq!(diff_params, json!({ "task_id": "task-1" }));
    }

    #[test]
    fn artifact_and_diff_reject_malformed_results() {
        let server = custom(|_| Reply::ok(json!({ "data_base64": 3, "media_type": "text/plain" })));
        assert_eq!(server.client().artifact("task-1", &json!({ "artifact_id": "a" })).unwrap_err(), "Host returned a malformed artifact.");
        let server = FakeServer::start(|_| Reply::ok(json!({ "result": [] })));
        assert!(server.client().describe().is_err());
        let server = custom(|_| Reply::ok(json!({ "files": [{ "path": "a", "status": "renamed", "patch": "" }] })));
        assert_eq!(server.client().diff("task-1").unwrap_err(), "Host returned a malformed diff.");
        let server = custom(|_| Reply::ok(json!({ "files": [
            { "path": "a", "status": "added", "patch": "" },
            { "path": "a", "status": "deleted", "patch": "" }
        ] })));
        assert_eq!(server.client().diff("task-1").unwrap_err(), "Host returned a malformed diff.");
    }

    // ---- mutations (X1) ----------------------------------------------------

    #[test]
    fn create_start_steer_cancel_round_trip_with_exact_params() {
        let server = FakeServer::start(standard_handler);
        let client = server.client();
        let task = new_task_value();
        let created = client.create_task(&task).unwrap();
        assert_eq!(created.task_id, "task-9");
        assert_eq!(created.session_id, "session-task-9");
        assert_eq!(created.status, "pending");
        assert_eq!(created.revision, 0);

        let started = client.start_task("task-9", 0, &valid_approvals(), Some("mars-ember")).unwrap();
        assert_eq!(started.status, "running");
        assert_eq!(started.revision, 1);
        let started_no_model = client.start_task("task-9", 1, &valid_approvals(), None).unwrap();
        assert_eq!(started_no_model.task_id, "task-9");

        client.steer_task("task-9", "Keep the public signature").unwrap();
        client.cancel_task("task-9").unwrap();

        let reqs = server.requests();
        let bodies: Vec<Value> = reqs.iter().skip(1).map(Recorded::json).collect();
        assert_eq!(bodies[0]["method"], "tasks.create");
        assert_eq!(bodies[0]["params"], json!({ "task": task }));
        assert_eq!(bodies[1]["method"], "tasks.start");
        assert_eq!(bodies[1]["params"], json!({ "task_id": "task-9", "expected_revision": 0, "approvals": valid_approvals(), "model_id": "mars-ember" }));
        assert_eq!(bodies[2]["method"], "tasks.start");
        assert_eq!(bodies[2]["params"], json!({ "task_id": "task-9", "expected_revision": 1, "approvals": valid_approvals() }));
        assert!(bodies[2]["params"].get("model_id").is_none(), "model_id is omitted when not given");
        assert_eq!(bodies[3]["method"], "tasks.steer");
        assert_eq!(bodies[3]["params"], json!({ "task_id": "task-9", "instruction": "Keep the public signature" }));
        assert_eq!(bodies[4]["method"], "tasks.cancel");
        assert_eq!(bodies[4]["params"], json!({ "task_id": "task-9" }));
        // Every non-describe request carries a unique request_id and the described scope.
        let mut ids = HashSet::new();
        for b in &bodies {
            assert_eq!(b["context"]["schema_version"], 1);
            assert_eq!(b["context"]["scope"]["owner_id"], "owner");
            let rid = b["context"]["request_id"].as_str().unwrap();
            assert!(ids.insert(rid.to_string()), "request ids are unique");
        }
        assert!(server.requests().iter().all(|r| r.json()["method"] == "workbench.describe" || r.json().get("context").is_some()));
    }

    #[test]
    fn mutations_validate_local_inputs_before_sending() {
        let server = FakeServer::start(standard_handler);
        let client = server.client();
        assert_eq!(client.create_task(&json!("nope")).unwrap_err(), "Task must be an object.");
        assert_eq!(client.create_task(&json!({ "request": "no id" })).unwrap_err(), "Task must include a task_id.");
        assert_eq!(client.start_task("t", 0, &json!({ "read": true }), None).unwrap_err(), "Approvals must be an object with read, write and execute booleans.");
        assert_eq!(client.start_task("t", 0, &json!({ "read": true, "write": "yes", "execute": false }), None).unwrap_err(), "Approvals must be an object with read, write and execute booleans.");
        assert!(client.steer_task("t", "   ").is_err());
        let too_long = "x".repeat(16_385);
        assert_eq!(client.steer_task("t", &too_long).unwrap_err(), "Instruction must be 1 to 16384 characters.");
        assert!(client.cancel_task("").is_err());
        // None of the rejected calls reached the server.
        assert!(server.requests().is_empty());
    }

    #[test]
    fn start_conflict_is_mapped_to_a_clear_message() {
        let server = FakeServer::start(|req| {
            if req.json()["method"] == "tasks.start" {
                Reply::error(409, "conflict")
            } else {
                standard_handler(req)
            }
        });
        let client = server.client();
        let err = client.start_task("task-1", 0, &valid_approvals(), None).unwrap_err();
        assert_eq!(err, MSG_CONFLICT);
    }

    // ---- error handling, limits and safety ---------------------------------

    #[test]
    fn unauthorized_and_forbidden_are_clear_and_token_free() {
        let server = FakeServer::start(|_| Reply::error(401, "unauthorized"));
        let client = server.client();
        let err = client.describe().unwrap_err();
        assert_eq!(err, MSG_UNAUTHORIZED);
        assert!(!err.contains(TOKEN));
        let server = FakeServer::start(|_| Reply::raw(403, "application/json", json!({ "error": { "code": "forbidden", "message": format!("bad scope for {TOKEN}") } }).to_string()));
        let err = server.client().list_tasks().unwrap_err();
        assert_eq!(err, MSG_FORBIDDEN);
        assert!(!err.contains(TOKEN));
        // A non-JSON 401 body still maps by status.
        let server = FakeServer::start(|_| Reply::raw(401, "text/plain", format!("denied {TOKEN}")));
        let err = server.client().describe().unwrap_err();
        assert_eq!(err, MSG_UNAUTHORIZED);
        assert!(!err.contains(TOKEN));
    }

    #[test]
    fn oversized_responses_and_bad_envelopes_fail_closed() {
        // A body over 4 MiB is rejected before it can be buffered whole.
        let huge = format!(r#"{{"result":"{}"}}"#, "a".repeat(MAX_RESPONSE_BYTES + 64));
        let server = FakeServer::start(move |_| Reply::raw(200, "application/json", huge.clone()));
        let client = server.client();
        let err = client.describe().unwrap_err();
        assert!(err.contains("too large"), "{err}");

        // 413 with an error envelope maps to the same fixed message.
        let server = FakeServer::start(|_| Reply::error(413, "too_large"));
        assert!(server.client().describe().unwrap_err().contains("too large"));

        // Extra key beside result.
        let server = FakeServer::start(|_| Reply::raw(200, "application/json", json!({ "result": describe_result(), "extra": 1 }).to_string()));
        assert_eq!(server.client().describe().unwrap_err(), MSG_MALFORMED_RESPONSE);

        // Wrong content type.
        let server = FakeServer::start(|_| Reply::raw(200, "text/html", json!({ "result": describe_result() }).to_string()));
        assert!(server.client().describe().unwrap_err().contains("unreadable response"));

        // Malformed error envelope.
        let server = FakeServer::start(|_| Reply::raw(409, "application/json", json!({ "error": { "code": 5 } }).to_string()));
        assert_eq!(server.client().describe().unwrap_err(), MSG_MALFORMED_ERROR);

        // Error plus result keys is malformed.
        let server = FakeServer::start(|_| Reply::raw(200, "application/json", json!({ "error": { "code": "x", "message": "y" }, "result": 1 }).to_string()));
        assert_eq!(server.client().describe().unwrap_err(), MSG_MALFORMED_RESPONSE);

        // A server error never leaks server text.
        let server = FakeServer::start(|_| Reply::raw(500, "application/json", json!({ "error": { "code": "internal_error", "message": format!("stack trace {TOKEN}") } }).to_string()));
        let err = server.client().describe().unwrap_err();
        assert_eq!(err, MSG_SERVER);
        assert!(!err.contains(TOKEN));
    }

    #[test]
    fn redirects_are_not_followed_and_unreachable_hosts_are_reported() {
        let server = FakeServer::start(|_| Reply::raw(302, "text/plain", "moved"));
        let client = server.client();
        let err = client.describe().unwrap_err();
        assert!(err.contains("unreadable response") || err == MSG_MALFORMED_RESPONSE, "{err}");
        assert_eq!(server.requests().len(), 1, "client never follows a redirect");

        // Nothing listens on this port after the listener is dropped.
        let dead = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = l.local_addr().unwrap();
            drop(l);
            addr
        };
        let conn = parse_conn(&format!("http://{dead}"), TOKEN).unwrap();
        let client = HostClient::new(&conn).unwrap();
        let err = client.describe().unwrap_err();
        assert_eq!(err, MSG_UNREACHABLE);
    }

    #[test]
    fn a_slow_host_times_out_with_a_clear_message() {
        let server = FakeServer::start(|_| {
            thread::sleep(Duration::from_millis(700));
            Reply::ok(describe_result())
        });
        let client = HostClient::new_with_timeout(&server.conn(TOKEN), Duration::from_millis(150)).unwrap();
        let err = client.describe().unwrap_err();
        assert_eq!(err, MSG_TIMEOUT);
    }

    #[test]
    fn client_constructor_rejects_bad_connection_values() {
        let mut bad = parse_conn("http://127.0.0.1:7331", TOKEN).unwrap();
        bad.url = "http://example.com".into();
        assert_eq!(HostClient::new(&bad).unwrap_err(), "Connection url must be a loopback address.");
        let mut bad = parse_conn("http://127.0.0.1:7331", TOKEN).unwrap();
        bad.token = "short".into();
        assert_eq!(HostClient::new(&bad).unwrap_err(), "Connection token has an invalid format.");
        let mut bad = parse_conn("http://127.0.0.1:7331", TOKEN).unwrap();
        bad.owner_id = String::new();
        assert_eq!(HostClient::new(&bad).unwrap_err(), "Connection scope is incomplete.");
    }

    #[test]
    fn token_from_one_connection_is_not_sent_by_another_client() {
        let server = FakeServer::start(standard_handler);
        let other = HostClient::new(&server.conn(OTHER_TOKEN)).unwrap();
        other.describe().unwrap();
        let reqs = server.requests();
        assert_eq!(reqs[0].header("authorization"), Some(format!("Bearer {OTHER_TOKEN}").as_str()));
        assert!(!reqs[0].headers.values().any(|v| v.contains(TOKEN) && !v.contains(OTHER_TOKEN)));
    }
}
