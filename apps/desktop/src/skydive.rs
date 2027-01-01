//! MARS Skydive: live computer-use session core.
//!
//! Skydive is the working name for MARS's live computer-use mode: you talk or
//! type, the agent sees the screen as a live stream of frames, clicks, types,
//! scrolls and switches apps, and draws short-lived notes on top of the screen.
//! You can interrupt it at any time, and two Escape presses stop it.
//!
//! This module is the pure, testable session engine. It holds no real screen
//! capture or OS input yet; those drivers sit behind this API in a later
//! phase. The engine enforces the rules that must never depend on the driver:
//!
//! - Permission is per session, explicit, and never persisted.
//! - Frames live only in a one-slot latest-frame mailbox in memory. Frames are
//!   never written to disk and never copied into the audit log.
//! - Anything that is not read-only (send, share, pay, delete, install, run a
//!   command, change an account) waits for an explicit user confirmation.
//! - Password fields and blocked apps stop input.
//! - Typed text never appears in the audit log, recent-action list or status
//!   line; only its length is recorded.
//! - Action rate and session length are capped. The user can take control at
//!   any time.

use std::collections::VecDeque;
use std::fmt;

use serde::ser::SerializeStruct;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Default session cap: 30 minutes.
pub const DEFAULT_MAX_SESSION_MS: u64 = 30 * 60 * 1000;
/// Default action cap in any sliding 60-second window.
pub const DEFAULT_MAX_ACTIONS_PER_MIN: u32 = 240;
/// Default largest accepted frame: 8 MiB.
pub const DEFAULT_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
/// Default longest text accepted in one Type action.
pub const DEFAULT_MAX_TYPED_CHARS: usize = 4000;
/// Default largest number of notes on screen at once.
pub const DEFAULT_MAX_OVERLAYS: usize = 8;
/// A confirmation request expires after two minutes.
pub const CONFIRMATION_TTL_MS: u64 = 120_000;
/// Two Escape presses within this gap stop the session.
pub const ESCAPE_DOUBLE_MS: u64 = 600;
/// Longer waits are split into smaller steps.
pub const MAX_WAIT_MS: u64 = 5_000;
/// Shortest and longest lifetime for an on-screen note.
pub const MIN_OVERLAY_TTL_MS: u64 = 500;
pub const MAX_OVERLAY_TTL_MS: u64 = 10_000;
/// Bounds for text fields and logs.
pub const MAX_SUMMARY_CHARS: usize = 120;
pub const MAX_OVERLAY_TEXT_CHARS: usize = 120;
pub const MAX_AUDIT_ENTRIES: usize = 500;
pub const MAX_RECENT_ACTIONS: usize = 20;
/// Largest number of approved actions waiting for the OS driver.
pub const MAX_QUEUED_ACTIONS: usize = 16;

/// Screen coordinates are normalized to a 0..1000 model space and mapped to
/// pixels by the driver. A small tolerance keeps edge clicks usable.
const COORD_MIN: f64 = -2.0;
const COORD_MAX: f64 = 1002.0;
const MAX_SCROLL: f64 = 10_000.0;

/// Collapse control characters and whitespace into single spaces and bound the
/// result to `max_chars` Unicode scalar values. This is the single text
/// cleaning rule for labels, summaries, overlay text and audit details.
pub fn sanitize_plain(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    for ch in input.chars() {
        let clean = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if clean == ' ' {
            if out.is_empty() || out.ends_with(' ') {
                continue;
            }
        }
        if count >= max_chars {
            break;
        }
        out.push(clean);
        count += 1;
    }
    out.trim_end().to_string()
}

fn sanitize_app_id(input: &str) -> String {
    let clean: String = input
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .take(64)
        .collect();
    if clean.is_empty() {
        "unknown".to_string()
    } else {
        clean
    }
}

fn is_safe_app_id(input: &str) -> bool {
    !input.is_empty()
        && input.len() <= 64
        && input
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn is_overlay_id(input: &str) -> bool {
    let mut chars = input.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    input.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '-'))
}

/// Explicit per-session permission. Every flag defaults to false, and the
/// engine never writes consent to disk or reuses it for the next session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SkydiveConsent {
    pub screen: bool,
    pub input: bool,
    pub audio: bool,
    pub granted_at_ms: u64,
}

/// Lifecycle state of one Skydive session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SkydiveStatus {
    /// No session has started.
    Off,
    /// The session is active and waiting for the next instruction.
    Listening,
    /// The session is active and running read-only actions.
    Acting,
    /// An action with a non-read-only effect waits for the user's answer.
    WaitingForYou,
    /// The user took control; all actions are blocked until resume.
    Paused,
    /// The session ended; screen and input access are gone.
    Stopped,
}

impl SkydiveStatus {
    /// True for states in which a live session is running.
    pub fn is_active(self) -> bool {
        matches!(
            self,
            SkydiveStatus::Listening | SkydiveStatus::Acting | SkydiveStatus::WaitingForYou
        )
    }
}

impl fmt::Display for SkydiveStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            SkydiveStatus::Off => "Off",
            SkydiveStatus::Listening => "Listening",
            SkydiveStatus::Acting => "Acting",
            SkydiveStatus::WaitingForYou => "Waiting for you",
            SkydiveStatus::Paused => "Paused",
            SkydiveStatus::Stopped => "Stopped",
        };
        f.write_str(text)
    }
}

/// Limits for a Skydive session. The defaults are safe for normal use.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SkydivePolicy {
    pub allow_screen: bool,
    pub allow_input: bool,
    pub allow_audio: bool,
    pub allow_overlay: bool,
    pub max_session_ms: u64,
    pub max_actions_per_min: u32,
    pub max_frame_bytes: usize,
    pub max_typed_chars: usize,
    pub max_overlays: usize,
}

impl Default for SkydivePolicy {
    fn default() -> Self {
        SkydivePolicy {
            allow_screen: true,
            allow_input: true,
            allow_audio: false,
            allow_overlay: true,
            max_session_ms: DEFAULT_MAX_SESSION_MS,
            max_actions_per_min: DEFAULT_MAX_ACTIONS_PER_MIN,
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            max_typed_chars: DEFAULT_MAX_TYPED_CHARS,
            max_overlays: DEFAULT_MAX_OVERLAYS,
        }
    }
}

/// Metadata for one captured screen frame. Frame pixels are never part of
/// metadata and never enter the audit log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameMeta {
    pub frame_id: u64,
    pub width: u32,
    pub height: u32,
    pub captured_at_ms: u64,
}

/// One-slot, latest-frame-wins mailbox. A new frame replaces the old one and
/// counts as dropped. Bytes stay in memory only; `Debug` and serde show only
/// counters, never pixels.
#[derive(Clone)]
pub struct FrameMailbox {
    latest: Option<(FrameMeta, Vec<u8>)>,
    dropped: u64,
    max_bytes: usize,
}

impl fmt::Debug for FrameMailbox {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FrameMailbox")
            .field("has_frame", &self.latest.is_some())
            .field("frame_bytes", &self.frame_bytes_len())
            .field("dropped", &self.dropped)
            .field("max_bytes", &self.max_bytes)
            .finish()
    }
}

impl Serialize for FrameMailbox {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("FrameMailbox", 3)?;
        state.serialize_field("dropped", &self.dropped)?;
        state.serialize_field("max_bytes", &self.max_bytes)?;
        state.serialize_field("has_frame", &self.latest.is_some())?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for FrameMailbox {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Saved {
            dropped: u64,
            max_bytes: usize,
            #[serde(default)]
            #[allow(dead_code)]
            has_frame: bool,
        }
        let saved = Saved::deserialize(deserializer)?;
        Ok(FrameMailbox {
            latest: None,
            dropped: saved.dropped,
            max_bytes: saved.max_bytes,
        })
    }
}

impl FrameMailbox {
    pub fn new(max_bytes: usize) -> Self {
        FrameMailbox {
            latest: None,
            dropped: 0,
            max_bytes,
        }
    }

    /// Store a frame as the latest one. Returns the total dropped count.
    /// Oversized, empty and zero-pixel frames are rejected without replacing
    /// the current frame.
    pub fn ingest(&mut self, meta: FrameMeta, bytes: Vec<u8>) -> Result<u64, String> {
        if meta.width == 0 || meta.height == 0 {
            return Err("Frame has no pixels.".to_string());
        }
        if bytes.is_empty() {
            return Err("Frame is empty.".to_string());
        }
        if bytes.len() > self.max_bytes {
            return Err("Frame is too large.".to_string());
        }
        if self.latest.is_some() {
            self.dropped = self.dropped.saturating_add(1);
        }
        self.latest = Some((meta, bytes));
        Ok(self.dropped)
    }

    pub fn latest(&self) -> Option<(&FrameMeta, &[u8])> {
        self.latest.as_ref().map(|(meta, bytes)| (meta, bytes.as_slice()))
    }

    pub fn take(&mut self) -> Option<(FrameMeta, Vec<u8>)> {
        self.latest.take()
    }

    /// Drop the current frame bytes. The dropped counter stays for statistics.
    pub fn clear(&mut self) {
        self.latest = None;
    }

    /// Drop the current frame and reset the dropped counter (new session).
    pub fn reset(&mut self) {
        self.latest = None;
        self.dropped = 0;
    }

    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    pub fn frame_bytes_len(&self) -> usize {
        self.latest.as_ref().map(|(_, bytes)| bytes.len()).unwrap_or(0)
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }
}

/// What the focused app shows right now, as reported by the driver. The host
/// sets this from its own allow-list and field detection, never from the
/// model's claims.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenContext {
    pub app_id: String,
    pub app_name: String,
    /// True when the focused field is a password, key or other secret field.
    pub secure_input: bool,
    /// True for apps where input must never be synthesized (password managers,
    /// banking, system security panes).
    pub blocked_app: bool,
}

impl Default for ScreenContext {
    fn default() -> Self {
        ScreenContext {
            app_id: String::new(),
            app_name: String::new(),
            secure_input: false,
            blocked_app: false,
        }
    }
}

/// The declared effect of an action. Only `ReadOnly` runs without asking the
/// user first; every other effect needs an explicit confirmation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    ReadOnly,
    SendMessage,
    Share,
    Pay,
    Delete,
    Install,
    RunCommand,
    ChangeAccount,
}

impl Effect {
    pub fn label(self) -> &'static str {
        match self {
            Effect::ReadOnly => "read only",
            Effect::SendMessage => "send a message",
            Effect::Share => "share something",
            Effect::Pay => "pay",
            Effect::Delete => "delete something",
            Effect::Install => "install something",
            Effect::RunCommand => "run a command",
            Effect::ChangeAccount => "change an account",
        }
    }
}

/// A point in normalized 0..1000 screen space.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// Mouse button for click actions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

/// One input action the model wants Skydive to perform.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    MoveTo { x: f64, y: f64 },
    Click { x: f64, y: f64, button: MouseButton },
    DoubleClick { x: f64, y: f64 },
    Drag { from: Point, to: Point },
    Scroll { x: f64, y: f64, dx: f64, dy: f64 },
    Type { text: String },
    Key { key: String, modifiers: Vec<String> },
    FocusApp { app_id: String },
    Wait { ms: u64 },
}

/// An action plus what it is meant to do and a short plain summary for the UI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionRequest {
    pub action: Action,
    pub effect: Effect,
    pub summary: String,
}

/// The result of submitting an action request.
#[derive(Debug, Clone, PartialEq)]
pub enum ActionOutcome {
    /// The action is read-only and was queued for the driver.
    Queued { summary: String },
    /// The action has a side effect; nothing runs until the user answers.
    NeedsConfirmation { confirmation: PendingConfirmation },
    /// The action did not run; the reason is safe to show and to return to the
    /// model as a tool error.
    Rejected { reason: String },
}

/// Shape of an on-screen overlay note.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayKind {
    Ring,
    Arrow,
    Box,
    Label,
}

/// A short-lived annotation drawn on top of the screen in normalized space.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverlayAnnotation {
    pub id: String,
    pub kind: OverlayKind,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub text: Option<String>,
    pub ttl_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct ActiveOverlay {
    annotation: OverlayAnnotation,
    expires_at_ms: u64,
}

/// A pending confirmation shown to the user. Only the local user can answer
/// it; the model has no path to approve its own action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingConfirmation {
    pub id: String,
    pub request_summary: String,
    pub effect: Effect,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
}

/// Outcome class of an audit entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuditOutcome {
    Allowed,
    Denied,
    Info,
}

impl AuditOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            AuditOutcome::Allowed => "allowed",
            AuditOutcome::Denied => "denied",
            AuditOutcome::Info => "info",
        }
    }
}

/// One line in the session audit log. Detail never holds typed text, frame
/// bytes or secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditEntry {
    pub at_ms: u64,
    pub kind: String,
    pub detail: String,
    pub outcome: AuditOutcome,
}

/// Per-session counters shown by the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SkydiveCounters {
    pub actions_queued: u64,
    pub actions_rejected: u64,
    pub confirmations_approved: u64,
    pub confirmations_declined: u64,
}

fn validate_point(x: f64, y: f64) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("Point is not a finite number.".to_string());
    }
    if !(COORD_MIN..=COORD_MAX).contains(&x) || !(COORD_MIN..=COORD_MAX).contains(&y) {
        return Err("Point is outside the screen.".to_string());
    }
    Ok(())
}

fn validate_action(action: &Action, policy: &SkydivePolicy) -> Result<(), String> {
    match action {
        Action::MoveTo { x, y }
        | Action::Click { x, y, .. }
        | Action::DoubleClick { x, y } => validate_point(*x, *y),
        Action::Drag { from, to } => {
            validate_point(from.x, from.y)?;
            validate_point(to.x, to.y)
        }
        Action::Scroll { x, y, dx, dy } => {
            validate_point(*x, *y)?;
            if !dx.is_finite() || !dy.is_finite() {
                return Err("Point is not a finite number.".to_string());
            }
            if dx.abs() > MAX_SCROLL || dy.abs() > MAX_SCROLL {
                return Err("Scroll amount is too large.".to_string());
            }
            Ok(())
        }
        Action::Type { text } => {
            let len = text.chars().count();
            if len == 0 {
                return Err("Text to type is empty.".to_string());
            }
            if len > policy.max_typed_chars {
                return Err("Text to type is too long.".to_string());
            }
            Ok(())
        }
        Action::Key { key, modifiers } => {
            let clean = key.trim();
            if clean.is_empty() || clean.chars().count() > 32 || clean.chars().any(|c| c.is_control()) {
                return Err("Key name is invalid.".to_string());
            }
            let mut seen: Vec<&str> = Vec::new();
            for m in modifiers {
                if !matches!(m.as_str(), "cmd" | "ctrl" | "alt" | "shift" | "fn") {
                    return Err("Unknown key modifier.".to_string());
                }
                if seen.contains(&m.as_str()) {
                    return Err("Unknown key modifier.".to_string());
                }
                seen.push(m.as_str());
            }
            Ok(())
        }
        Action::FocusApp { app_id } => {
            if !is_safe_app_id(app_id) {
                return Err("App name is invalid.".to_string());
            }
            Ok(())
        }
        Action::Wait { ms } => {
            if *ms > MAX_WAIT_MS {
                return Err("Wait is too long.".to_string());
            }
            Ok(())
        }
    }
}

fn is_input_action(action: &Action) -> bool {
    matches!(
        action,
        Action::MoveTo { .. }
            | Action::Click { .. }
            | Action::DoubleClick { .. }
            | Action::Drag { .. }
            | Action::Scroll { .. }
            | Action::Type { .. }
            | Action::Key { .. }
    )
}

fn action_kind(action: &Action) -> &'static str {
    match action {
        Action::MoveTo { .. } => "move",
        Action::Click { .. } => "click",
        Action::DoubleClick { .. } => "double click",
        Action::Drag { .. } => "drag",
        Action::Scroll { .. } => "scroll",
        Action::Type { .. } => "type",
        Action::Key { .. } => "key",
        Action::FocusApp { .. } => "focus app",
        Action::Wait { .. } => "wait",
    }
}

/// Plain summary shown in the UI and written to the audit log. Text actions
/// never expose their text: only the character count is used.
fn display_summary(request: &ActionRequest) -> String {
    if let Action::Type { text } = &request.action {
        return format!("typed {} chars", text.chars().count());
    }
    let clean = sanitize_plain(&request.summary, MAX_SUMMARY_CHARS);
    if clean.is_empty() {
        format!("action: {}", action_kind(&request.action))
    } else {
        clean
    }
}

fn normalize_overlay(annotation: OverlayAnnotation) -> Result<OverlayAnnotation, String> {
    if !is_overlay_id(&annotation.id) {
        return Err("Overlay id is invalid.".to_string());
    }
    let allow_zero = matches!(annotation.kind, OverlayKind::Arrow);
    let geo = [annotation.x, annotation.y, annotation.w, annotation.h];
    if geo.iter().any(|v| !v.is_finite()) {
        return Err("Overlay is not a finite shape.".to_string());
    }
    if annotation.x < 0.0
        || annotation.y < 0.0
        || annotation.w < 0.0
        || annotation.h < 0.0
        || annotation.x > 1000.0
        || annotation.y > 1000.0
        || annotation.x + annotation.w > 1002.0
        || annotation.y + annotation.h > 1002.0
    {
        return Err("Overlay is outside the screen.".to_string());
    }
    if !allow_zero && (annotation.w <= 0.0 || annotation.h <= 0.0) {
        return Err("Overlay is too small.".to_string());
    }
    if !(MIN_OVERLAY_TTL_MS..=MAX_OVERLAY_TTL_MS).contains(&annotation.ttl_ms) {
        return Err("Overlay time must be between 0.5 and 10 seconds.".to_string());
    }
    let text = match &annotation.text {
        Some(raw) => {
            if raw.chars().count() > MAX_OVERLAY_TEXT_CHARS {
                return Err("Overlay text is too long.".to_string());
            }
            let clean = sanitize_plain(raw, MAX_OVERLAY_TEXT_CHARS);
            if clean.is_empty() {
                None
            } else {
                Some(clean)
            }
        }
        None => None,
    };
    if annotation.kind == OverlayKind::Label && text.is_none() {
        return Err("An on-screen label needs text.".to_string());
    }
    Ok(OverlayAnnotation { text, ..annotation })
}

/// Memory-only FIFO of approved actions for the OS driver. `Debug` shows only
/// the length; typed text is never printed.
#[derive(Clone, Default)]
struct ActionQueue(VecDeque<ActionRequest>);

impl fmt::Debug for ActionQueue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActionQueue")
            .field("len", &self.0.len())
            .finish()
    }
}

/// Memory-only action payload held while a confirmation is pending. `Debug`
/// shows only whether a payload is present.
#[derive(Clone, Default)]
struct HiddenRequest(Option<ActionRequest>);

impl fmt::Debug for HiddenRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HiddenRequest")
            .field("has_payload", &self.0.is_some())
            .finish()
    }
}

/// The live computer-use session engine.
///
/// `SkydiveEngine` is plain state: the UI calls `start`, the driver calls
/// `ingest_frame` and `take_action`, and the planner calls `submit_action`.
/// The user's controls are `confirm`, `user_interrupt`, `user_resume`,
/// `escape_pressed` and `stop`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkydiveEngine {
    policy: SkydivePolicy,
    status: SkydiveStatus,
    session_id: u64,
    next_session_id: u64,
    consent: SkydiveConsent,
    mailbox: FrameMailbox,
    context: ScreenContext,
    overlays: Vec<ActiveOverlay>,
    pending: Option<PendingConfirmation>,
    #[serde(skip)]
    pending_request: HiddenRequest,
    #[serde(skip)]
    queued: ActionQueue,
    audit: VecDeque<AuditEntry>,
    recent_actions: VecDeque<String>,
    started_at_ms: Option<u64>,
    counters: SkydiveCounters,
    action_times: VecDeque<u64>,
    last_escape_ms: Option<u64>,
    next_confirmation: u64,
}

impl SkydiveEngine {
    /// Create an engine in the `Off` state.
    pub fn new(policy: SkydivePolicy) -> Self {
        let mailbox = FrameMailbox::new(policy.max_frame_bytes);
        SkydiveEngine {
            policy,
            status: SkydiveStatus::Off,
            session_id: 0,
            next_session_id: 1,
            consent: SkydiveConsent::default(),
            mailbox,
            context: ScreenContext::default(),
            overlays: Vec::new(),
            pending: None,
            pending_request: HiddenRequest::default(),
            queued: ActionQueue::default(),
            audit: VecDeque::new(),
            recent_actions: VecDeque::new(),
            started_at_ms: None,
            counters: SkydiveCounters::default(),
            action_times: VecDeque::new(),
            last_escape_ms: None,
            next_confirmation: 1,
        }
    }

    pub fn policy(&self) -> &SkydivePolicy {
        &self.policy
    }

    pub fn status(&self) -> SkydiveStatus {
        self.status
    }

    pub fn session_id(&self) -> u64 {
        self.session_id
    }

    pub fn consent(&self) -> SkydiveConsent {
        self.consent
    }

    pub fn started_at_ms(&self) -> Option<u64> {
        self.started_at_ms
    }

    pub fn context(&self) -> &ScreenContext {
        &self.context
    }

    /// Sanitized name of the active app for UI and audit lines.
    pub fn context_label(&self) -> String {
        if !self.context.app_name.is_empty() {
            self.context.app_name.clone()
        } else if self.context.app_id.is_empty() || self.context.app_id == "unknown" {
            "Unknown app".to_string()
        } else {
            self.context.app_id.clone()
        }
    }

    pub fn pending_confirmation(&self) -> Option<&PendingConfirmation> {
        self.pending.as_ref()
    }

    /// Number of approved actions waiting for the OS driver.
    pub fn queued_len(&self) -> usize {
        self.queued.0.len()
    }

    /// The next approved action, without removing it.
    pub fn peek_queued(&self) -> Option<&ActionRequest> {
        self.queued.0.front()
    }

    /// Why the current screen context blocks this action, if it does.
    fn context_block_reason(&self, action: &Action) -> Option<&'static str> {
        if self.context.blocked_app && is_input_action(action) {
            return Some("Input is blocked in this app.");
        }
        if self.context.secure_input
            && matches!(action, Action::Type { .. } | Action::Key { .. })
        {
            return Some("Typing into a secret field is blocked.");
        }
        None
    }

    fn session_limit_reached(&self, now_ms: u64) -> bool {
        self.started_at_ms
            .map(|started| now_ms.saturating_sub(started) >= self.policy.max_session_ms)
            .unwrap_or(false)
    }

    /// Pull the next approved action for the OS driver. Actions are handed out
    /// only while the status is `Acting`; while waiting for the user or paused,
    /// items stay queued for Resume. Full payloads live in memory only.
    pub fn take_action(&mut self) -> Option<ActionRequest> {
        let now = self.started_at_ms.unwrap_or(0);
        self.take_action_at(now)
    }

    /// Like `take_action`, with the current time. The session limit and the
    /// screen context are re-checked here, right before an action can reach
    /// the OS driver: a queued action that is blocked now is dropped, audited
    /// and never handed out, and an expired session stops at once.
    pub fn take_action_at(&mut self, now_ms: u64) -> Option<ActionRequest> {
        if self.status != SkydiveStatus::Acting {
            return None;
        }
        if self.session_limit_reached(now_ms) {
            self.stop(now_ms, "Session time limit reached.");
            return None;
        }
        loop {
            let blocked = self
                .queued
                .0
                .front()
                .and_then(|front| self.context_block_reason(&front.action));
            match blocked {
                None => return self.queued.0.pop_front(),
                Some(reason) => {
                    let Some(dropped) = self.queued.0.pop_front() else {
                        return None;
                    };
                    let summary = dropped.summary.clone();
                    self.counters.actions_rejected =
                        self.counters.actions_rejected.saturating_add(1);
                    self.push_audit(
                        now_ms,
                        "action",
                        &format!("dropped ({reason}): {summary}"),
                        AuditOutcome::Denied,
                    );
                }
            }
        }
    }

    pub fn counters(&self) -> SkydiveCounters {
        self.counters
    }

    /// All audit entries, oldest first.
    pub fn audit_log(&self) -> Vec<AuditEntry> {
        self.audit.iter().cloned().collect()
    }

    /// Recent action summaries for the session bar, oldest first.
    pub fn recent_actions(&self) -> Vec<String> {
        self.recent_actions.iter().cloned().collect()
    }

    pub fn is_active(&self) -> bool {
        self.status.is_active()
    }

    pub fn is_stopped(&self) -> bool {
        self.status == SkydiveStatus::Stopped
    }

    pub fn frame_bytes_len(&self) -> usize {
        self.mailbox.frame_bytes_len()
    }

    pub fn dropped_frames(&self) -> u64 {
        self.mailbox.dropped()
    }

    /// The latest frame, if any. Bytes exist only while a session is active
    /// (or paused); `stop` and `tick` at the session limit wipe them.
    pub fn latest_frame(&self) -> Option<(&FrameMeta, &[u8])> {
        self.mailbox.latest()
    }

    /// Start a new session. Requires explicit screen and input consent and a
    /// policy that allows both. Old frames, notes, pending confirmations and
    /// counters are cleared. A previous session's audit lines are kept (the
    /// log is bounded to the last 500 entries).
    pub fn start(&mut self, now_ms: u64, consent: SkydiveConsent) -> Result<(), String> {
        if self.status.is_active() || self.status == SkydiveStatus::Paused {
            return Err("Skydive is already running.".to_string());
        }
        if !self.policy.allow_screen {
            return Err("Screen access is disabled by policy.".to_string());
        }
        if !self.policy.allow_input {
            return Err("Input control is disabled by policy.".to_string());
        }
        if !consent.screen || !consent.input {
            return Err(
                "Skydive needs your permission to see the screen and control apps.".to_string(),
            );
        }
        self.session_id = self.next_session_id;
        self.next_session_id = self.next_session_id.saturating_add(1);
        self.consent = SkydiveConsent {
            granted_at_ms: if consent.granted_at_ms == 0 {
                now_ms
            } else {
                consent.granted_at_ms
            },
            ..consent
        };
        self.status = SkydiveStatus::Listening;
        self.started_at_ms = Some(now_ms);
        self.mailbox.reset();
        self.overlays.clear();
        self.pending = None;
        self.pending_request.0 = None;
        self.queued.0.clear();
        self.recent_actions.clear();
        self.action_times.clear();
        self.last_escape_ms = None;
        self.next_confirmation = 1;
        self.counters = SkydiveCounters::default();
        self.push_audit(now_ms, "start", "Session started.", AuditOutcome::Info);
        Ok(())
    }

    /// End the session now. Wipes frame bytes, notes and any pending
    /// confirmation. Input actions and frames are rejected until `start`.
    pub fn stop(&mut self, now_ms: u64, reason: &str) {
        let was_running = self.status.is_active() || self.status == SkydiveStatus::Paused;
        let had_pending = self.pending.take().is_some();
        self.pending_request.0 = None;
        self.queued.0.clear();
        self.mailbox.clear();
        self.overlays.clear();
        self.action_times.clear();
        self.last_escape_ms = None;
        self.status = SkydiveStatus::Stopped;
        if was_running && had_pending {
            self.counters.confirmations_declined =
                self.counters.confirmations_declined.saturating_add(1);
        }
        if was_running {
            let clean = sanitize_plain(reason, MAX_SUMMARY_CHARS);
            let detail = if clean.is_empty() {
                "Stopped.".to_string()
            } else {
                clean
            };
            self.push_audit(now_ms, "stop", &detail, AuditOutcome::Info);
        }
    }

    /// Update the active screen context. App names are cleaned; flags come
    /// from the host driver.
    pub fn set_context(&mut self, ctx: ScreenContext, now_ms: u64) {
        let clean = ScreenContext {
            app_id: sanitize_app_id(&ctx.app_id),
            app_name: sanitize_plain(&ctx.app_name, 60),
            secure_input: ctx.secure_input,
            blocked_app: ctx.blocked_app,
        };
        if clean != self.context {
            self.context = clean;
            let label = self.context_label();
            self.push_audit(now_ms, "context", &format!("Active app: {label}"), AuditOutcome::Info);
            // Queued actions that the new context blocks are dropped now, so
            // they cannot run after the user moves to a password field or a
            // blocked app. Each drop is counted and noted without its payload.
            let blocked: Vec<bool> = self
                .queued
                .0
                .iter()
                .map(|req| self.context_block_reason(&req.action).is_some())
                .collect();
            if blocked.iter().any(|b| *b) {
                let before = self.queued.0.len();
                let mut index = 0usize;
                self.queued.0.retain(|_| {
                    let keep = !blocked.get(index).copied().unwrap_or(false);
                    index += 1;
                    keep
                });
                let dropped = before - self.queued.0.len();
                self.counters.actions_rejected =
                    self.counters.actions_rejected.saturating_add(dropped as u64);
                self.push_audit(
                    now_ms,
                    "context",
                    &format!("removed {dropped} queued action(s) blocked by the new screen"),
                    AuditOutcome::Denied,
                );
            }
        }
    }

    /// Accept one new screen frame. Frames are accepted only in an active
    /// (not paused, not stopped) session.
    pub fn ingest_frame(
        &mut self,
        meta: FrameMeta,
        bytes: Vec<u8>,
        _now_ms: u64,
    ) -> Result<u64, String> {
        match self.status {
            SkydiveStatus::Off | SkydiveStatus::Stopped => {
                return Err("Screen access is off.".to_string());
            }
            SkydiveStatus::Paused => {
                return Err("Screen access is paused.".to_string());
            }
            _ => {}
        }
        self.mailbox.ingest(meta, bytes)
    }

    /// Submit a model action. Read-only actions queue immediately. Actions
    /// with any other effect create a pending confirmation and do not run
    /// until the user approves.
    pub fn submit_action(&mut self, request: ActionRequest, now_ms: u64) -> ActionOutcome {
        let summary = display_summary(&request);
        match self.status {
            SkydiveStatus::Off => {
                return self.reject(now_ms, &summary, "Skydive is off.");
            }
            SkydiveStatus::Stopped => {
                return self.reject(now_ms, &summary, "Skydive is stopped.");
            }
            SkydiveStatus::Paused => {
                return self.reject(now_ms, &summary, "Skydive is paused. You have control.");
            }
            _ => {}
        }
        if !self.policy.allow_input {
            return self.reject(now_ms, &summary, "Input control is disabled by policy.");
        }
        if self.pending.is_some() {
            return self.reject(now_ms, &summary, "Waiting for your answer.");
        }
        if let Err(reason) = validate_action(&request.action, &self.policy) {
            return self.reject(now_ms, &summary, &reason);
        }
        if self.context.blocked_app && is_input_action(&request.action) {
            return self.reject(now_ms, &summary, "Input is blocked in this app.");
        }
        if self.context.secure_input
            && matches!(request.action, Action::Type { .. } | Action::Key { .. })
        {
            return self.reject(now_ms, &summary, "Typing into a secret field is blocked.");
        }
        self.prune_action_times(now_ms);
        if self.action_times.len() >= self.policy.max_actions_per_min as usize {
            return self.reject(now_ms, &summary, "Too many actions. Pausing for a moment.");
        }
        self.action_times.push_back(now_ms);
        if request.effect != Effect::ReadOnly {
            let id = format!("confirm-{}", self.next_confirmation);
            self.next_confirmation = self.next_confirmation.saturating_add(1);
            let pending = PendingConfirmation {
                id,
                request_summary: summary.clone(),
                effect: request.effect,
                created_at_ms: now_ms,
                expires_at_ms: now_ms.saturating_add(CONFIRMATION_TTL_MS),
            };
            self.pending = Some(pending.clone());
            self.pending_request.0 = Some(request);
            self.status = SkydiveStatus::WaitingForYou;
            self.push_audit(now_ms, "confirmation", &summary, AuditOutcome::Info);
            return ActionOutcome::NeedsConfirmation { confirmation: pending };
        }
        if self.queued.0.len() >= MAX_QUEUED_ACTIONS {
            return self.reject(now_ms, &summary, "Too many actions in the queue.");
        }
        self.queued.0.push_back(request);
        self.status = SkydiveStatus::Acting;
        self.remember_action(&summary);
        self.counters.actions_queued = self.counters.actions_queued.saturating_add(1);
        self.push_audit(now_ms, "action", &summary, AuditOutcome::Allowed);
        ActionOutcome::Queued { summary }
    }

    /// The local user answers the pending confirmation. The model has no path
    /// to this method. Returns a short line for the UI.
    pub fn confirm(&mut self, now_ms: u64, approve: bool) -> Result<String, String> {
        if self.status != SkydiveStatus::WaitingForYou {
            return Err("There is nothing to confirm.".to_string());
        }
        let Some(pending) = self.pending.clone() else {
            return Err("There is nothing to confirm.".to_string());
        };
        if self.session_limit_reached(now_ms) {
            self.stop(now_ms, "Session time limit reached.");
            return Err("Session time limit reached.".to_string());
        }
        if now_ms >= pending.expires_at_ms {
            self.pending = None;
            self.pending_request.0 = None;
            self.status = SkydiveStatus::Listening;
            self.counters.confirmations_declined =
                self.counters.confirmations_declined.saturating_add(1);
            self.push_audit(
                now_ms,
                "confirmation",
                &format!("expired: {}", pending.request_summary),
                AuditOutcome::Denied,
            );
            return Err("The confirmation expired.".to_string());
        }
        self.pending = None;
        let payload = self.pending_request.0.take();
        if approve {
            // Payloads are memory-only. A restored engine has the pending
            // confirmation but no payload, so approval fails safely instead of
            // pretending the action ran.
            let Some(request) = payload else {
                self.status = SkydiveStatus::Listening;
                self.push_audit(
                    now_ms,
                    "confirmation",
                    &format!("not available: {}", pending.request_summary),
                    AuditOutcome::Denied,
                );
                return Err(
                    "The approved action is no longer available. Please ask again.".to_string(),
                );
            };
            // The screen may have changed while the user was reading the card.
            if let Some(reason) = self.context_block_reason(&request.action) {
                self.status = SkydiveStatus::Listening;
                self.counters.confirmations_declined = self
                    .counters
                    .confirmations_declined
                    .saturating_add(1);
                self.push_audit(
                    now_ms,
                    "confirmation",
                    &format!("blocked ({reason}): {}", pending.request_summary),
                    AuditOutcome::Denied,
                );
                return Err(reason.to_string());
            }
            if self.queued.0.len() >= MAX_QUEUED_ACTIONS {
                self.status = SkydiveStatus::Listening;
                self.push_audit(
                    now_ms,
                    "confirmation",
                    &format!("not queued: {}", pending.request_summary),
                    AuditOutcome::Denied,
                );
                return Err("Too many actions in the queue.".to_string());
            }
            self.queued.0.push_back(request);
            self.status = SkydiveStatus::Acting;
            self.counters.confirmations_approved =
                self.counters.confirmations_approved.saturating_add(1);
            self.counters.actions_queued = self.counters.actions_queued.saturating_add(1);
            self.remember_action(&pending.request_summary);
            self.push_audit(
                now_ms,
                "confirmation",
                &format!("approved: {}", pending.request_summary),
                AuditOutcome::Allowed,
            );
            Ok(format!("Approved: {}", pending.request_summary))
        } else {
            self.status = SkydiveStatus::Listening;
            self.counters.confirmations_declined =
                self.counters.confirmations_declined.saturating_add(1);
            self.push_audit(
                now_ms,
                "confirmation",
                &format!("declined: {}", pending.request_summary),
                AuditOutcome::Denied,
            );
            Ok(format!("Declined: {}", pending.request_summary))
        }
    }

    /// Draw a note on top of the screen. Notes live only for `ttl_ms` and are
    /// cleared when the session stops or pauses are not allowed to draw.
    pub fn show_overlay(
        &mut self,
        annotation: OverlayAnnotation,
        now_ms: u64,
    ) -> Result<(), String> {
        if !self.status.is_active() {
            return Err("Skydive is not active.".to_string());
        }
        if !self.policy.allow_overlay {
            return Err("On-screen notes are disabled by policy.".to_string());
        }
        let clean = normalize_overlay(annotation)?;
        self.overlays.retain(|o| now_ms < o.expires_at_ms);
        if let Some(existing) = self.overlays.iter_mut().find(|o| o.annotation.id == clean.id) {
            existing.expires_at_ms = now_ms.saturating_add(clean.ttl_ms);
            existing.annotation = clean;
            return Ok(());
        }
        if self.overlays.len() >= self.policy.max_overlays {
            return Err("Too many on-screen notes.".to_string());
        }
        self.overlays.push(ActiveOverlay {
            annotation: clean.clone(),
            expires_at_ms: now_ms.saturating_add(clean.ttl_ms),
        });
        Ok(())
    }

    /// Notes that have not expired at `now_ms`.
    pub fn active_overlays(&self, now_ms: u64) -> Vec<OverlayAnnotation> {
        self.overlays
            .iter()
            .filter(|o| now_ms < o.expires_at_ms)
            .map(|o| o.annotation.clone())
            .collect()
    }

    /// Advance time: expire notes, expire a pending confirmation, and stop the
    /// session when it reaches `max_session_ms` (which wipes frames and notes).
    pub fn tick(&mut self, now_ms: u64) {
        if matches!(self.status, SkydiveStatus::Off | SkydiveStatus::Stopped) {
            return;
        }
        if let Some(started) = self.started_at_ms {
            if now_ms.saturating_sub(started) >= self.policy.max_session_ms {
                self.stop(now_ms, "Session time limit reached.");
                return;
            }
        }
        self.overlays.retain(|o| now_ms < o.expires_at_ms);
        if self.status == SkydiveStatus::WaitingForYou {
            let expired = self
                .pending
                .as_ref()
                .map(|p| now_ms >= p.expires_at_ms)
                .unwrap_or(false);
            if expired {
                if let Some(pending) = self.pending.take() {
                    self.pending_request.0 = None;
                    self.status = SkydiveStatus::Listening;
                    self.counters.confirmations_declined =
                        self.counters.confirmations_declined.saturating_add(1);
                    self.push_audit(
                        now_ms,
                        "confirmation",
                        &format!("expired: {}", pending.request_summary),
                        AuditOutcome::Denied,
                    );
                }
            }
        }
    }

    /// The user takes over: the session pauses, any pending confirmation is
    /// cancelled, and further actions are rejected until `user_resume`.
    pub fn user_interrupt(&mut self, now_ms: u64) {
        if !self.status.is_active() {
            return;
        }
        self.pending_request.0 = None;
        if self.pending.take().is_some() {
            self.counters.confirmations_declined =
                self.counters.confirmations_declined.saturating_add(1);
            self.push_audit(
                now_ms,
                "confirmation",
                "cancelled: you took control",
                AuditOutcome::Denied,
            );
        }
        self.status = SkydiveStatus::Paused;
        self.last_escape_ms = None;
        self.push_audit(now_ms, "takeover", "You took control.", AuditOutcome::Info);
    }

    /// Give control back to Skydive after a pause. Returns an error unless the
    /// session is paused and still inside the time limit.
    pub fn user_resume(&mut self, now_ms: u64) -> Result<(), String> {
        if self.status != SkydiveStatus::Paused {
            return Err("Skydive is not paused.".to_string());
        }
        if let Some(started) = self.started_at_ms {
            if now_ms.saturating_sub(started) >= self.policy.max_session_ms {
                self.stop(now_ms, "Session time limit reached.");
                return Err("Session time limit reached.".to_string());
            }
        }
        self.status = SkydiveStatus::Listening;
        self.push_audit(now_ms, "resumed", "You resumed Skydive.", AuditOutcome::Info);
        Ok(())
    }

    /// Feed one Escape key press. A single press only arms the guard; a second
    /// press within 600 ms stops the session and returns true.
    pub fn escape_pressed(&mut self, now_ms: u64) -> bool {
        // Stop must always work while a session is alive, including while the
        // user has taken control (Paused).
        if !(self.status.is_active() || self.status == SkydiveStatus::Paused) {
            self.last_escape_ms = None;
            return false;
        }
        if let Some(prev) = self.last_escape_ms {
            if now_ms >= prev && now_ms - prev <= ESCAPE_DOUBLE_MS {
                self.last_escape_ms = None;
                self.stop(now_ms, "Stopped by Escape");
                return true;
            }
        }
        self.last_escape_ms = Some(now_ms);
        false
    }

    /// One plain line for the session bar.
    pub fn status_line(&self, now_ms: u64) -> String {
        let expired = self
            .started_at_ms
            .map(|started| now_ms.saturating_sub(started) >= self.policy.max_session_ms)
            .unwrap_or(false);
        match self.status {
            SkydiveStatus::Off => "Off — Skydive is not running".to_string(),
            SkydiveStatus::Listening => {
                if expired {
                    "Stopped — screen access ended".to_string()
                } else {
                    "Listening — waiting for you".to_string()
                }
            }
            SkydiveStatus::Acting => {
                if expired {
                    "Stopped — screen access ended".to_string()
                } else {
                    let n = self.counters.actions_queued;
                    if n == 1 {
                        "Acting — 1 action".to_string()
                    } else {
                        format!("Acting — {n} actions")
                    }
                }
            }
            SkydiveStatus::WaitingForYou => {
                if expired {
                    "Stopped — screen access ended".to_string()
                } else if let Some(pending) = &self.pending {
                    format!("Waiting for you — confirm: {}", pending.request_summary)
                } else {
                    "Waiting for you".to_string()
                }
            }
            SkydiveStatus::Paused => "Paused — you have control".to_string(),
            SkydiveStatus::Stopped => "Stopped — screen access ended".to_string(),
        }
    }

    fn prune_action_times(&mut self, now_ms: u64) {
        // Keep timestamps whose age is strictly less than 60 seconds.
        let cutoff = now_ms.saturating_sub(60_000);
        while self.action_times.front().is_some_and(|t| *t <= cutoff) {
            self.action_times.pop_front();
        }
    }

    fn remember_action(&mut self, summary: &str) {
        if self.recent_actions.len() >= MAX_RECENT_ACTIONS {
            self.recent_actions.pop_front();
        }
        self.recent_actions.push_back(summary.to_string());
    }

    fn push_audit(&mut self, at_ms: u64, kind: &str, detail: &str, outcome: AuditOutcome) {
        let detail = sanitize_plain(detail, 160);
        if self.audit.len() >= MAX_AUDIT_ENTRIES {
            self.audit.pop_front();
        }
        self.audit.push_back(AuditEntry {
            at_ms,
            kind: kind.to_string(),
            detail,
            outcome,
        });
    }

    fn reject(&mut self, now_ms: u64, summary: &str, reason: &str) -> ActionOutcome {
        self.counters.actions_rejected = self.counters.actions_rejected.saturating_add(1);
        let detail = format!("{summary} — {reason}");
        self.push_audit(now_ms, "action", &detail, AuditOutcome::Denied);
        ActionOutcome::Rejected {
            reason: reason.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn full_consent() -> SkydiveConsent {
        SkydiveConsent {
            screen: true,
            input: true,
            audio: false,
            granted_at_ms: 0,
        }
    }

    fn started(policy: SkydivePolicy) -> SkydiveEngine {
        let mut engine = SkydiveEngine::new(policy);
        engine.start(1_000, full_consent()).expect("start");
        engine
    }

    fn meta(id: u64) -> FrameMeta {
        FrameMeta {
            frame_id: id,
            width: 1280,
            height: 800,
            captured_at_ms: 1_000 + id,
        }
    }

    fn frame(engine: &mut SkydiveEngine, id: u64, bytes: &[u8]) {
        engine
            .ingest_frame(meta(id), bytes.to_vec(), 1_000 + id)
            .expect("frame");
    }

    fn request(action: Action, effect: Effect, summary: &str) -> ActionRequest {
        ActionRequest {
            action,
            effect,
            summary: summary.to_string(),
        }
    }

    fn wait_request() -> ActionRequest {
        request(Action::Wait { ms: 100 }, Effect::ReadOnly, "wait a moment")
    }

    fn click_request() -> ActionRequest {
        request(
            Action::Click {
                x: 500.0,
                y: 400.0,
                button: MouseButton::Left,
            },
            Effect::ReadOnly,
            "click the button",
        )
    }

    fn send_request() -> ActionRequest {
        request(
            Action::Click {
                x: 900.0,
                y: 900.0,
                button: MouseButton::Left,
            },
            Effect::SendMessage,
            "send the message",
        )
    }

    fn overlay(id: &str, kind: OverlayKind, ttl_ms: u64) -> OverlayAnnotation {
        OverlayAnnotation {
            id: id.to_string(),
            kind,
            x: 100.0,
            y: 100.0,
            w: 40.0,
            h: 20.0,
            text: Some("here".to_string()),
            ttl_ms,
        }
    }

    #[test]
    fn escape_twice_stops_a_paused_session() {
        let mut engine = started(SkydivePolicy::default());
        engine.user_interrupt(1_100);
        assert_eq!(engine.status(), SkydiveStatus::Paused);
        assert!(!engine.escape_pressed(1_200));
        assert_eq!(engine.status(), SkydiveStatus::Paused);
        assert!(engine.escape_pressed(1_300));
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        assert_eq!(engine.frame_bytes_len(), 0);
    }

    #[test]
    fn take_action_at_stops_at_the_session_limit_and_wipes_the_queue() {
        let policy = SkydivePolicy {
            max_session_ms: 10_000,
            ..SkydivePolicy::default()
        };
        let mut engine = started(policy);
        assert!(matches!(
            engine.submit_action(click_request(), 1_100),
            ActionOutcome::Queued { .. }
        ));
        assert_eq!(engine.queued_len(), 1);
        assert!(engine.take_action_at(12_000).is_none());
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        assert_eq!(engine.queued_len(), 0);
        assert!(engine
            .audit_log()
            .iter()
            .any(|entry| entry.detail.contains("Session time limit reached")));
    }

    #[test]
    fn queued_actions_are_rechecked_against_the_screen_context() {
        let mut engine = started(SkydivePolicy::default());
        let type_req = request(
            Action::Type {
                text: "hello".to_string(),
            },
            Effect::ReadOnly,
            "type a greeting",
        );
        assert!(matches!(
            engine.submit_action(type_req, 1_100),
            ActionOutcome::Queued { .. }
        ));
        engine.set_context(
            ScreenContext {
                app_id: "com.apple.Safari".to_string(),
                app_name: "Safari".to_string(),
                secure_input: true,
                blocked_app: false,
            },
            1_200,
        );
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.take_action().is_none());
        assert!(engine.audit_log().iter().any(|entry| {
            entry.outcome == AuditOutcome::Denied
                && entry.detail.contains("removed 1 queued action")
        }));
        // A blocked app drops a queued click too.
        assert!(matches!(
            engine.submit_action(click_request(), 1_300),
            ActionOutcome::Queued { .. }
        ));
        engine.set_context(
            ScreenContext {
                app_id: "com.example.Bank".to_string(),
                app_name: "Bank".to_string(),
                secure_input: false,
                blocked_app: true,
            },
            1_400,
        );
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.take_action().is_none());
    }

    #[test]
    fn confirm_rechecks_the_screen_context_before_queuing() {
        let mut engine = started(SkydivePolicy::default());
        let type_req = request(
            Action::Type {
                text: "secret body".to_string(),
            },
            Effect::SendMessage,
            "send the message",
        );
        assert!(matches!(
            engine.submit_action(type_req, 1_100),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        engine.set_context(
            ScreenContext {
                app_id: "com.apple.Safari".to_string(),
                app_name: "Safari".to_string(),
                secure_input: true,
                blocked_app: false,
            },
            1_200,
        );
        let err = engine.confirm(1_300, true).expect_err("blocked");
        assert_eq!(err, "Typing into a secret field is blocked.");
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.audit_log().iter().any(|entry| {
            entry.outcome == AuditOutcome::Denied && entry.detail.contains("blocked")
        }));
        // The payload was discarded; changing the context later cannot revive it.
        engine.set_context(ScreenContext::default(), 1_400);
        assert!(engine.confirm(1_500, true).is_err());
    }

    #[test]
    fn confirm_refuses_an_approval_past_the_session_limit() {
        let policy = SkydivePolicy {
            max_session_ms: 10_000,
            ..SkydivePolicy::default()
        };
        let mut engine = started(policy);
        assert!(matches!(
            engine.submit_action(send_request(), 1_100),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        let err = engine.confirm(12_000, true).expect_err("limit");
        assert_eq!(err, "Session time limit reached.");
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.pending_confirmation().is_none());
    }

    #[test]
    fn start_requires_screen_and_input_consent() {
        let mut engine = SkydiveEngine::new(SkydivePolicy::default());
        let err = engine.start(1_000, SkydiveConsent::default()).unwrap_err();
        assert_eq!(
            err,
            "Skydive needs your permission to see the screen and control apps."
        );
        let no_input = SkydiveConsent {
            screen: true,
            input: false,
            audio: false,
            granted_at_ms: 0,
        };
        assert!(engine.start(1_000, no_input).is_err());
        let no_screen = SkydiveConsent {
            screen: false,
            input: true,
            audio: false,
            granted_at_ms: 0,
        };
        assert!(engine.start(1_000, no_screen).is_err());
        assert_eq!(engine.status(), SkydiveStatus::Off);

        let mut no_policy = SkydivePolicy {
            allow_screen: false,
            ..SkydivePolicy::default()
        };
        assert_eq!(
            SkydiveEngine::new(no_policy.clone())
                .start(1_000, full_consent())
                .unwrap_err(),
            "Screen access is disabled by policy."
        );
        no_policy.allow_screen = true;
        no_policy.allow_input = false;
        assert_eq!(
            SkydiveEngine::new(no_policy)
                .start(1_000, full_consent())
                .unwrap_err(),
            "Input control is disabled by policy."
        );
    }

    #[test]
    fn start_assigns_new_session_and_resets_state() {
        let mut engine = started(SkydivePolicy::default());
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert_eq!(engine.session_id(), 1);
        assert_eq!(engine.consent().granted_at_ms, 1_000);
        assert_eq!(
            engine.start(1_100, full_consent()).unwrap_err(),
            "Skydive is already running."
        );

        frame(&mut engine, 1, b"frame-one");
        engine.show_overlay(overlay("note", OverlayKind::Ring, 5_000), 1_000).unwrap();
        assert!(matches!(
            engine.submit_action(send_request(), 1_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        engine.stop(1_500, "Done");

        engine.start(2_000, full_consent()).unwrap();
        assert_eq!(engine.session_id(), 2);
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert_eq!(engine.frame_bytes_len(), 0);
        assert_eq!(engine.dropped_frames(), 0);
        assert!(engine.active_overlays(2_000).is_empty());
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.counters(), SkydiveCounters::default());
        assert_eq!(engine.recent_actions().len(), 0);
        assert_eq!(engine.audit_log().last().unwrap().kind, "start");
    }

    #[test]
    fn stop_wipes_frame_overlays_pending_and_blocks_use() {
        let mut engine = started(SkydivePolicy::default());
        frame(&mut engine, 1, b"pixels");
        engine.show_overlay(overlay("note", OverlayKind::Box, 5_000), 1_000).unwrap();
        assert!(matches!(
            engine.submit_action(send_request(), 1_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        assert!(engine.is_active());
        engine.stop(1_200, "You pressed Stop");

        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        assert!(engine.is_stopped());
        assert_eq!(engine.frame_bytes_len(), 0);
        assert!(engine.latest_frame().is_none());
        assert!(engine.active_overlays(1_200).is_empty());
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(
            engine
                .ingest_frame(meta(2), b"late".to_vec(), 1_300)
                .unwrap_err(),
            "Screen access is off."
        );
        assert_eq!(
            engine.submit_action(wait_request(), 1_300),
            ActionOutcome::Rejected {
                reason: "Skydive is stopped.".to_string()
            }
        );
        let log = engine.audit_log();
        assert!(log.iter().any(|e| e.kind == "stop" && e.detail == "You pressed Stop"));
    }

    #[test]
    fn frame_mailbox_latest_wins_and_counts_dropped() {
        let mut engine = started(SkydivePolicy::default());
        frame(&mut engine, 1, b"aaaa");
        assert_eq!(engine.dropped_frames(), 0);
        frame(&mut engine, 2, b"bbbbbb");
        assert_eq!(engine.dropped_frames(), 1);
        frame(&mut engine, 3, b"cc");
        assert_eq!(engine.dropped_frames(), 2);
        let (latest, bytes) = engine.latest_frame().unwrap();
        assert_eq!(latest.frame_id, 3);
        assert_eq!(bytes, b"cc");
        assert_eq!(engine.frame_bytes_len(), 2);
    }

    #[test]
    fn frame_mailbox_rejects_oversize_and_zero_dimensions() {
        let mut mailbox = FrameMailbox::new(8);
        let ok = FrameMeta {
            frame_id: 1,
            width: 10,
            height: 10,
            captured_at_ms: 0,
        };
        mailbox.ingest(ok, b"12345678".to_vec()).unwrap();
        assert_eq!(
            mailbox
                .ingest(
                    FrameMeta { frame_id: 2, ..ok },
                    b"123456789".to_vec()
                )
                .unwrap_err(),
            "Frame is too large."
        );
        assert_eq!(
            mailbox
                .ingest(
                    FrameMeta {
                        frame_id: 3,
                        width: 0,
                        height: 10,
                        captured_at_ms: 0
                    },
                    b"x".to_vec()
                )
                .unwrap_err(),
            "Frame has no pixels."
        );
        assert_eq!(
            mailbox
                .ingest(
                    FrameMeta { frame_id: 4, ..ok },
                    Vec::new()
                )
                .unwrap_err(),
            "Frame is empty."
        );
        // Rejected frames never replace the current frame or count as dropped.
        assert_eq!(mailbox.latest().unwrap().0.frame_id, 1);
        assert_eq!(mailbox.dropped(), 0);
        assert_eq!(mailbox.frame_bytes_len(), 8);
        let taken = mailbox.take().unwrap();
        assert_eq!(taken.1, b"12345678");
        assert!(mailbox.latest().is_none());
    }

    #[test]
    fn mailbox_debug_and_serde_never_print_frame_bytes() {
        let mut mailbox = FrameMailbox::new(64);
        mailbox
            .ingest(
                FrameMeta {
                    frame_id: 1,
                    width: 4,
                    height: 4,
                    captured_at_ms: 0,
                },
                b"SUPER-SECRET-PIXELS".to_vec(),
            )
            .unwrap();
        let debug = format!("{mailbox:?}");
        assert!(!debug.contains("SUPER-SECRET-PIXELS"));
        assert!(debug.contains("frame_bytes: 19"));
        let json = serde_json::to_string(&mailbox).unwrap();
        assert!(!json.contains("SUPER-SECRET-PIXELS"));
        assert!(json.contains("\"dropped\":0"));
        let restored: FrameMailbox = serde_json::from_str(&json).unwrap();
        assert!(restored.latest().is_none());
        assert_eq!(restored.frame_bytes_len(), 0);
        assert_eq!(restored.dropped(), 0);
    }

    #[test]
    fn action_validation_rejects_bad_input() {
        let policy = SkydivePolicy::default();
        let bad = [
            (
                Action::Click {
                    x: 2000.0,
                    y: 10.0,
                    button: MouseButton::Left,
                },
                "Point is outside the screen.",
            ),
            (
                Action::MoveTo { x: f64::NAN, y: 10.0 },
                "Point is not a finite number.",
            ),
            (
                Action::Drag {
                    from: Point { x: 1.0, y: 1.0 },
                    to: Point { x: -50.0, y: 2.0 },
                },
                "Point is outside the screen.",
            ),
            (
                Action::Scroll {
                    x: 5.0,
                    y: 5.0,
                    dx: 0.0,
                    dy: 99_999.0,
                },
                "Scroll amount is too large.",
            ),
            (Action::Type { text: String::new() }, "Text to type is empty."),
            (
                Action::Type {
                    text: "a".repeat(policy.max_typed_chars + 1),
                },
                "Text to type is too long.",
            ),
            (
                Action::Key {
                    key: "   ".to_string(),
                    modifiers: vec![],
                },
                "Key name is invalid.",
            ),
            (
                Action::Key {
                    key: "a".to_string(),
                    modifiers: vec!["meta".to_string()],
                },
                "Unknown key modifier.",
            ),
            (
                Action::Key {
                    key: "c".to_string(),
                    modifiers: vec!["cmd".to_string(), "cmd".to_string()],
                },
                "Unknown key modifier.",
            ),
            (
                Action::FocusApp {
                    app_id: "Bad App!".to_string(),
                },
                "App name is invalid.",
            ),
            (Action::Wait { ms: 5_001 }, "Wait is too long."),
        ];
        for (action, expected) in bad {
            let got = validate_action(&action, &policy).unwrap_err();
            assert_eq!(got, expected, "action {action:?}");
        }
        // Boundaries pass.
        assert!(validate_action(
            &Action::Click {
                x: -2.0,
                y: 1002.0,
                button: MouseButton::Left
            },
            &policy
        )
        .is_ok());
        assert!(validate_action(&Action::Wait { ms: 5_000 }, &policy).is_ok());
        assert!(validate_action(
            &Action::Type {
                text: "a".repeat(policy.max_typed_chars)
            },
            &policy
        )
        .is_ok());
        assert!(validate_action(
            &Action::Key {
                key: "Enter".to_string(),
                modifiers: vec!["cmd".to_string(), "shift".to_string()]
            },
            &policy
        )
        .is_ok());
    }

    #[test]
    fn readonly_action_queues_and_sets_acting() {
        let mut engine = started(SkydivePolicy::default());
        assert_eq!(
            engine.submit_action(click_request(), 1_100),
            ActionOutcome::Queued {
                summary: "click the button".to_string()
            }
        );
        assert_eq!(engine.status(), SkydiveStatus::Acting);
        assert_eq!(engine.counters().actions_queued, 1);
        assert_eq!(engine.recent_actions(), vec!["click the button".to_string()]);
        let log = engine.audit_log();
        assert_eq!(log.last().unwrap().outcome, AuditOutcome::Allowed);
        assert_eq!(log.last().unwrap().detail, "click the button");
    }

    #[test]
    fn risky_action_needs_confirmation_and_blocks_other_actions() {
        let mut engine = started(SkydivePolicy::default());
        let outcome = engine.submit_action(send_request(), 1_100);
        let ActionOutcome::NeedsConfirmation { confirmation } = outcome else {
            panic!("expected confirmation, got {outcome:?}");
        };
        assert_eq!(confirmation.id, "confirm-1");
        assert_eq!(confirmation.effect, Effect::SendMessage);
        assert_eq!(confirmation.request_summary, "send the message");
        assert_eq!(confirmation.created_at_ms, 1_100);
        assert_eq!(confirmation.expires_at_ms, 1_100 + CONFIRMATION_TTL_MS);
        assert_eq!(engine.status(), SkydiveStatus::WaitingForYou);
        assert_eq!(engine.pending_confirmation(), Some(&confirmation));
        assert_eq!(engine.counters().actions_queued, 0);
        assert!(engine.recent_actions().is_empty());

        assert_eq!(
            engine.submit_action(wait_request(), 1_200),
            ActionOutcome::Rejected {
                reason: "Waiting for your answer.".to_string()
            }
        );
        assert_eq!(engine.status(), SkydiveStatus::WaitingForYou);
        assert_eq!(engine.pending_confirmation(), Some(&confirmation));
        assert_eq!(engine.counters().actions_rejected, 1);
    }

    #[test]
    fn confirm_approve_resumes_acting() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(send_request(), 1_100),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        let line = engine.confirm(2_000, true).unwrap();
        assert_eq!(line, "Approved: send the message");
        assert_eq!(engine.status(), SkydiveStatus::Acting);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.counters().confirmations_approved, 1);
        assert_eq!(engine.counters().actions_queued, 1);
        assert_eq!(engine.recent_actions(), vec!["send the message".to_string()]);
        let last = engine.audit_log().pop().unwrap();
        assert_eq!(last.outcome, AuditOutcome::Allowed);
        assert_eq!(last.detail, "approved: send the message");
        assert_eq!(
            engine.confirm(2_100, true).unwrap_err(),
            "There is nothing to confirm."
        );
    }

    #[test]
    fn confirm_decline_goes_listening() {
        let mut engine = started(SkydivePolicy::default());
        engine.submit_action(send_request(), 1_100);
        let line = engine.confirm(2_000, false).unwrap();
        assert_eq!(line, "Declined: send the message");
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.counters().confirmations_declined, 1);
        assert_eq!(engine.counters().actions_queued, 0);
        let last = engine.audit_log().pop().unwrap();
        assert_eq!(last.outcome, AuditOutcome::Denied);
        assert_eq!(last.detail, "declined: send the message");
        // A later read-only action works again.
        assert!(matches!(
            engine.submit_action(wait_request(), 2_100),
            ActionOutcome::Queued { .. }
        ));
    }

    #[test]
    fn expired_confirmation_returns_error_and_listens() {
        let mut engine = started(SkydivePolicy::default());
        engine.submit_action(send_request(), 1_100);
        let err = engine
            .confirm(1_100 + CONFIRMATION_TTL_MS, true)
            .unwrap_err();
        assert_eq!(err, "The confirmation expired.");
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.counters().confirmations_declined, 1);
        assert_eq!(engine.counters().confirmations_approved, 0);
        assert_eq!(engine.counters().actions_queued, 0);
        let last = engine.audit_log().pop().unwrap();
        assert_eq!(last.outcome, AuditOutcome::Denied);
        assert_eq!(last.detail, "expired: send the message");
    }

    #[test]
    fn tick_expires_pending_confirmation() {
        let mut engine = started(SkydivePolicy::default());
        engine.submit_action(send_request(), 1_100);
        engine.tick(1_100 + CONFIRMATION_TTL_MS - 1);
        assert_eq!(engine.status(), SkydiveStatus::WaitingForYou);
        engine.tick(1_100 + CONFIRMATION_TTL_MS);
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.counters().confirmations_declined, 1);
        let log = engine.audit_log();
        assert!(log.iter().any(|e| e.detail == "expired: send the message"));
    }

    #[test]
    fn actions_are_blocked_when_off_paused_or_stopped() {
        let mut engine = SkydiveEngine::new(SkydivePolicy::default());
        assert_eq!(
            engine.submit_action(wait_request(), 500),
            ActionOutcome::Rejected {
                reason: "Skydive is off.".to_string()
            }
        );
        engine.start(1_000, full_consent()).unwrap();
        engine.user_interrupt(1_100);
        assert_eq!(
            engine.submit_action(wait_request(), 1_200),
            ActionOutcome::Rejected {
                reason: "Skydive is paused. You have control.".to_string()
            }
        );
        engine.user_resume(1_300).unwrap();
        engine.stop(1_400, "Done");
        assert_eq!(
            engine.submit_action(wait_request(), 1_500),
            ActionOutcome::Rejected {
                reason: "Skydive is stopped.".to_string()
            }
        );
        // Counters are per session, so only the two rejects after start count.
        assert_eq!(engine.counters().actions_rejected, 2);
        assert_eq!(engine.counters().actions_queued, 0);
        // The audit keeps the rejected attempt from before start too.
        assert!(engine.audit_log().iter().any(|e| e.detail.contains("Skydive is off.")));
    }

    #[test]
    fn blocked_app_rejects_input_but_allows_wait_and_focus() {
        let mut engine = started(SkydivePolicy::default());
        engine.set_context(
            ScreenContext {
                app_id: "com.apple.Passwords".to_string(),
                app_name: "Passwords".to_string(),
                secure_input: false,
                blocked_app: true,
            },
            1_050,
        );
        assert_eq!(
            engine.submit_action(click_request(), 1_100),
            ActionOutcome::Rejected {
                reason: "Input is blocked in this app.".to_string()
            }
        );
        assert!(matches!(
            engine.submit_action(wait_request(), 1_200),
            ActionOutcome::Queued { .. }
        ));
        assert!(matches!(
            engine.submit_action(
                request(
                    Action::FocusApp {
                        app_id: "com.apple.notes".to_string()
                    },
                    Effect::ReadOnly,
                    "open Notes"
                ),
                1_300
            ),
            ActionOutcome::Queued { .. }
        ));
    }

    #[test]
    fn secure_input_blocks_typing_but_allows_move() {
        let mut engine = started(SkydivePolicy::default());
        engine.set_context(
            ScreenContext {
                app_id: "com.apple.Safari".to_string(),
                app_name: "Safari".to_string(),
                secure_input: true,
                blocked_app: false,
            },
            1_050,
        );
        let type_req = request(
            Action::Type {
                text: "hunter2".to_string(),
            },
            Effect::ReadOnly,
            "typing the password",
        );
        assert_eq!(
            engine.submit_action(type_req, 1_100),
            ActionOutcome::Rejected {
                reason: "Typing into a secret field is blocked.".to_string()
            }
        );
        let key_req = request(
            Action::Key {
                key: "Enter".to_string(),
                modifiers: vec![],
            },
            Effect::ReadOnly,
            "press Enter",
        );
        assert_eq!(
            engine.submit_action(key_req, 1_150),
            ActionOutcome::Rejected {
                reason: "Typing into a secret field is blocked.".to_string()
            }
        );
        let move_req = request(
            Action::MoveTo { x: 10.0, y: 10.0 },
            Effect::ReadOnly,
            "point at the field",
        );
        assert!(matches!(
            engine.submit_action(move_req, 1_200),
            ActionOutcome::Queued { .. }
        ));
    }

    #[test]
    fn rate_limit_rejects_241st_action_in_a_minute_then_resets() {
        let mut engine = started(SkydivePolicy::default());
        for i in 0..240u64 {
            let outcome = engine.submit_action(wait_request(), 2_000);
            assert!(
                matches!(outcome, ActionOutcome::Queued { .. }),
                "action {i} should queue, got {outcome:?}"
            );
            // The simulated driver drains each action so the queue cap does
            // not interfere with the rate-limit window test.
            assert!(engine.take_action().is_some());
        }
        let rejected = engine.submit_action(wait_request(), 2_001);
        assert_eq!(
            rejected,
            ActionOutcome::Rejected {
                reason: "Too many actions. Pausing for a moment.".to_string()
            }
        );
        assert_eq!(engine.counters().actions_queued, 240);
        assert_eq!(engine.counters().actions_rejected, 1);
        // A full minute after those actions, the window has room again.
        let still_full = engine.submit_action(wait_request(), 61_999);
        assert!(matches!(still_full, ActionOutcome::Rejected { .. }));
        let later = engine.submit_action(wait_request(), 62_000);
        assert!(matches!(later, ActionOutcome::Queued { .. }));
        assert_eq!(engine.counters().actions_queued, 241);
    }

    #[test]
    fn user_interrupt_clears_pending_and_pauses() {
        let mut engine = started(SkydivePolicy::default());
        frame(&mut engine, 1, b"pixels");
        engine.submit_action(send_request(), 1_100);
        assert_eq!(engine.status(), SkydiveStatus::WaitingForYou);
        engine.user_interrupt(1_200);
        assert_eq!(engine.status(), SkydiveStatus::Paused);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.counters().confirmations_declined, 1);
        assert!(engine.audit_log().iter().any(|e| e.kind == "takeover" && e.detail == "You took control."));
        // A user interrupt on a stopped session must not revive it.
        engine.stop(1_300, "Done");
        engine.user_interrupt(1_400);
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        // Paused sessions do not take frames or overlays.
        engine.start(2_000, full_consent()).unwrap();
        engine.user_interrupt(2_100);
        assert_eq!(
            engine
                .ingest_frame(meta(2), b"paused".to_vec(), 2_200)
                .unwrap_err(),
            "Screen access is paused."
        );
        assert_eq!(
            engine
                .show_overlay(overlay("note", OverlayKind::Ring, 1_000), 2_200)
                .unwrap_err(),
            "Skydive is not active."
        );
    }

    #[test]
    fn user_resume_only_from_paused() {
        let mut engine = started(SkydivePolicy::default());
        assert_eq!(
            engine.user_resume(1_100).unwrap_err(),
            "Skydive is not paused."
        );
        engine.user_interrupt(1_200);
        engine.user_resume(1_300).unwrap();
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        engine.stop(1_400, "Done");
        assert_eq!(
            engine.user_resume(1_500).unwrap_err(),
            "Skydive is not paused."
        );
        // A paused session that reaches the time limit cannot resume.
        let mut short = started(SkydivePolicy {
            max_session_ms: 5_000,
            ..SkydivePolicy::default()
        });
        short.user_interrupt(2_000);
        assert_eq!(
            short.user_resume(6_000).unwrap_err(),
            "Session time limit reached."
        );
        assert_eq!(short.status(), SkydiveStatus::Stopped);
    }

    #[test]
    fn double_escape_stops_and_single_escape_does_not() {
        let mut engine = started(SkydivePolicy::default());
        assert!(!engine.escape_pressed(1_000));
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert!(!engine.escape_pressed(1_601));
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert!(engine.escape_pressed(1_700));
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        let log = engine.audit_log();
        assert!(log.iter().any(|e| e.kind == "stop" && e.detail == "Stopped by Escape"));
        // Escape on a stopped session does nothing.
        assert!(!engine.escape_pressed(1_800));
        assert!(!engine.escape_pressed(1_900));
        // Escape works in WaitingForYou too and cancels the pending action.
        let mut second = started(SkydivePolicy::default());
        second.submit_action(send_request(), 1_100);
        assert!(!second.escape_pressed(2_000));
        assert!(second.escape_pressed(2_100));
        assert_eq!(second.status(), SkydiveStatus::Stopped);
        assert!(second.pending_confirmation().is_none());
    }

    #[test]
    fn overlays_add_expire_replace_and_validate() {
        let mut engine = started(SkydivePolicy::default());
        engine
            .show_overlay(overlay("note-1", OverlayKind::Ring, 1_000), 2_000)
            .unwrap();
        engine
            .show_overlay(overlay("note-2", OverlayKind::Arrow, 2_000), 2_000)
            .unwrap();
        assert_eq!(engine.active_overlays(2_500).len(), 2);
        // Replacing an id refreshes the note instead of adding another.
        engine
            .show_overlay(overlay("note-1", OverlayKind::Box, 3_000), 2_500)
            .unwrap();
        assert_eq!(engine.active_overlays(2_600).len(), 2);
        // note-2 expires at 4_000, note-1 at 5_500.
        assert_eq!(engine.active_overlays(4_000).len(), 1);
        engine.tick(4_000);
        assert_eq!(engine.active_overlays(4_000).len(), 1);
        engine.tick(5_500);
        assert!(engine.active_overlays(5_500).is_empty());

        // Text is cleaned; a Label needs text; bounds are enforced.
        let mut dirty = overlay("dirty", OverlayKind::Label, 1_000);
        dirty.text = Some("Click\n  here\u{0007} now".to_string());
        engine.show_overlay(dirty, 6_000).unwrap();
        assert_eq!(
            engine.active_overlays(6_100)[0].text.as_deref(),
            Some("Click here now")
        );
        let mut no_text = overlay("label-empty", OverlayKind::Label, 1_000);
        no_text.text = None;
        assert_eq!(
            engine.show_overlay(no_text, 6_000).unwrap_err(),
            "An on-screen label needs text."
        );
        let mut short = overlay("short", OverlayKind::Ring, 499);
        assert_eq!(
            engine.show_overlay(short.clone(), 6_000).unwrap_err(),
            "Overlay time must be between 0.5 and 10 seconds."
        );
        short.ttl_ms = 10_001;
        assert!(engine.show_overlay(short, 6_000).is_err());
        let mut tiny = overlay("tiny", OverlayKind::Ring, 1_000);
        tiny.w = 0.0;
        assert_eq!(
            engine.show_overlay(tiny, 6_000).unwrap_err(),
            "Overlay is too small."
        );
        let mut arrow = overlay("arrow", OverlayKind::Arrow, 1_000);
        arrow.w = 0.0;
        arrow.h = 0.0;
        engine.show_overlay(arrow, 6_000).unwrap();
        let mut outside = overlay("outside", OverlayKind::Box, 1_000);
        outside.x = 990.0;
        assert_eq!(
            engine.show_overlay(outside, 6_000).unwrap_err(),
            "Overlay is outside the screen."
        );
        let mut bad_id = overlay("Bad Id", OverlayKind::Box, 1_000);
        bad_id.id = "Bad Id".to_string();
        assert_eq!(
            engine.show_overlay(bad_id, 6_000).unwrap_err(),
            "Overlay id is invalid."
        );
        let mut long = overlay("long", OverlayKind::Label, 1_000);
        long.text = Some("a".repeat(121));
        assert_eq!(
            engine.show_overlay(long, 6_000).unwrap_err(),
            "Overlay text is too long."
        );
    }

    #[test]
    fn overlay_limit_and_policy() {
        let mut engine = started(SkydivePolicy::default());
        for i in 0..8 {
            engine
                .show_overlay(overlay(&format!("n{i}"), OverlayKind::Ring, 5_000), 1_000)
                .unwrap();
        }
        assert_eq!(engine.active_overlays(1_100).len(), 8);
        assert_eq!(
            engine
                .show_overlay(overlay("n8", OverlayKind::Ring, 5_000), 1_000)
                .unwrap_err(),
            "Too many on-screen notes."
        );
        // Expired notes free their slots.
        engine.tick(6_000);
        engine
            .show_overlay(overlay("n8", OverlayKind::Ring, 5_000), 6_000)
            .unwrap();

        let mut no_overlay = started(SkydivePolicy {
            allow_overlay: false,
            ..SkydivePolicy::default()
        });
        assert_eq!(
            no_overlay
                .show_overlay(overlay("note", OverlayKind::Ring, 1_000), 1_100)
                .unwrap_err(),
            "On-screen notes are disabled by policy."
        );

        let mut stopped = started(SkydivePolicy::default());
        stopped.stop(1_100, "Done");
        assert_eq!(
            stopped
                .show_overlay(overlay("note", OverlayKind::Ring, 1_000), 1_200)
                .unwrap_err(),
            "Skydive is not active."
        );
    }

    #[test]
    fn tick_auto_stops_at_session_limit_and_wipes_state() {
        let policy = SkydivePolicy {
            max_session_ms: 5_000,
            ..SkydivePolicy::default()
        };
        let mut engine = started(policy);
        frame(&mut engine, 1, b"pixels");
        engine.show_overlay(overlay("note", OverlayKind::Ring, 9_000), 1_000).unwrap();
        engine.tick(5_999);
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert_eq!(engine.frame_bytes_len(), 6);
        engine.tick(6_000);
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        assert_eq!(engine.frame_bytes_len(), 0);
        assert!(engine.active_overlays(6_000).is_empty());
        let log = engine.audit_log();
        let stop = log.iter().rev().find(|e| e.kind == "stop").unwrap();
        assert_eq!(stop.detail, "Session time limit reached.");
    }

    #[test]
    fn typed_text_never_appears_in_audit_recent_or_status() {
        let mut engine = started(SkydivePolicy::default());
        let secret = "hunter2-correct-horse";
        let outcome = engine.submit_action(
            request(
                Action::Type {
                    text: secret.to_string(),
                },
                Effect::ReadOnly,
                "typing my password",
            ),
            1_100,
        );
        assert_eq!(
            outcome,
            ActionOutcome::Queued {
                summary: format!("typed {} chars", secret.chars().count())
            }
        );
        let drain = engine.audit_log();
        let dump = format!(
            "{:?} {} {} {}",
            drain,
            engine.recent_actions().join(" "),
            engine.status_line(1_200),
            serde_json::to_string(&engine).unwrap()
        );
        assert!(!dump.contains(secret), "typed text leaked: {dump}");
        assert!(engine.audit_log().iter().any(|e| e.detail == format!("typed {} chars", secret.chars().count())));
        assert_eq!(
            engine.recent_actions(),
            vec![format!("typed {} chars", secret.chars().count())]
        );
    }

    #[test]
    fn audit_log_is_bounded_to_500_entries() {
        let mut engine = started(SkydivePolicy::default());
        for i in 0..520u64 {
            let at = 1_000 + i * 1_000;
            let outcome = engine.submit_action(wait_request(), at);
            assert!(matches!(outcome, ActionOutcome::Queued { .. }));
            // Drain through the driver queue so the queue cap does not block
            // the audit-bound check.
            assert!(engine.take_action().is_some());
        }
        let log = engine.audit_log();
        assert_eq!(log.len(), MAX_AUDIT_ENTRIES);
        assert_eq!(engine.counters().actions_queued, 520);
        // Oldest entries were dropped; the newest is kept.
        assert_eq!(log.last().unwrap().detail, "wait a moment");
    }

    #[test]
    fn status_lines_cover_every_state() {
        let mut engine = SkydiveEngine::new(SkydivePolicy::default());
        assert_eq!(engine.status_line(0), "Off — Skydive is not running");
        engine.start(1_000, full_consent()).unwrap();
        assert_eq!(engine.status_line(1_100), "Listening — waiting for you");
        engine.submit_action(wait_request(), 1_100);
        assert_eq!(engine.status_line(1_200), "Acting — 1 action");
        engine.submit_action(wait_request(), 1_200);
        assert_eq!(engine.status_line(1_300), "Acting — 2 actions");
        engine.submit_action(send_request(), 1_400);
        assert_eq!(
            engine.status_line(1_500),
            "Waiting for you — confirm: send the message"
        );
        engine.user_interrupt(1_600);
        assert_eq!(engine.status_line(1_700), "Paused — you have control");
        engine.stop(1_800, "Done");
        assert_eq!(engine.status_line(1_900), "Stopped — screen access ended");

        let short = started(SkydivePolicy {
            max_session_ms: 5_000,
            ..SkydivePolicy::default()
        });
        assert_eq!(short.status_line(7_000), "Stopped — screen access ended");
    }

    #[test]
    fn serde_round_trip_keeps_state_but_drops_frame_bytes() {
        let mut engine = started(SkydivePolicy::default());
        frame(&mut engine, 1, b"SECRET-PIXEL-DATA");
        engine.show_overlay(overlay("note", OverlayKind::Ring, 5_000), 1_000).unwrap();
        engine.submit_action(send_request(), 1_100);

        let json = serde_json::to_string(&engine).unwrap();
        assert!(!json.contains("SECRET-PIXEL-DATA"));
        let mut restored: SkydiveEngine = serde_json::from_str(&json).unwrap();
        assert_eq!(restored.status(), SkydiveStatus::WaitingForYou);
        assert_eq!(restored.session_id(), 1);
        assert_eq!(restored.pending_confirmation(), engine.pending_confirmation());
        assert_eq!(restored.active_overlays(1_200), engine.active_overlays(1_200));
        assert_eq!(restored.frame_bytes_len(), 0);
        assert!(restored.latest_frame().is_none());
        // Action payloads are memory-only. After restore the confirmation has
        // no payload, so approval fails safely instead of running nothing.
        assert_eq!(restored.queued_len(), 0);
        assert!(restored.peek_queued().is_none());
        assert_eq!(
            restored.confirm(2_000, true).unwrap_err(),
            "The approved action is no longer available. Please ask again."
        );
        assert_eq!(restored.status(), SkydiveStatus::Listening);
        assert!(restored.pending_confirmation().is_none());
        assert_eq!(restored.counters().actions_queued, 0);
        assert_eq!(restored.counters().confirmations_approved, 0);
        // Frames are accepted again after restore.
        restored
            .ingest_frame(meta(9), b"new".to_vec(), 2_100)
            .unwrap();
        assert_eq!(restored.frame_bytes_len(), 3);
    }

    #[test]
    fn stop_is_idempotent_and_context_reports_active_app() {
        let mut engine = started(SkydivePolicy::default());
        engine.set_context(
            ScreenContext {
                app_id: "com.apple.Safari".to_string(),
                app_name: "Safari\n<b>".to_string(),
                secure_input: false,
                blocked_app: false,
            },
            1_100,
        );
        assert_eq!(engine.context_label(), "Safari <b>");
        assert_eq!(engine.context().app_id, "com.apple.Safari");
        engine.stop(1_200, "First stop");
        let count = engine.audit_log().len();
        engine.stop(1_300, "Second stop");
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        assert_eq!(engine.audit_log().len(), count);
        // Setting context does not leak app names into action or status text.
        engine.start(2_000, full_consent()).unwrap();
        engine.set_context(ScreenContext::default(), 2_050);
        assert_eq!(engine.context_label(), "Unknown app");
    }

    #[test]
    fn read_only_submit_queues_and_take_is_fifo() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(click_request(), 1_000),
            ActionOutcome::Queued { .. }
        ));
        assert!(matches!(
            engine.submit_action(wait_request(), 1_001),
            ActionOutcome::Queued { .. }
        ));
        assert_eq!(engine.queued_len(), 2);
        assert_eq!(engine.peek_queued().unwrap().action, click_request().action);
        assert_eq!(engine.take_action().unwrap().action, click_request().action);
        assert_eq!(engine.take_action().unwrap().action, wait_request().action);
        assert!(engine.take_action().is_none());
        assert!(engine.peek_queued().is_none());
        assert_eq!(engine.queued_len(), 0);
    }

    #[test]
    fn queue_cap_rejects_extra_read_only_action() {
        let mut engine = started(SkydivePolicy::default());
        for i in 0..MAX_QUEUED_ACTIONS {
            assert!(matches!(
                engine.submit_action(wait_request(), 1_000 + i as u64),
                ActionOutcome::Queued { .. }
            ));
        }
        let rejected = engine.submit_action(wait_request(), 2_000);
        assert_eq!(
            rejected,
            ActionOutcome::Rejected {
                reason: "Too many actions in the queue.".to_string()
            }
        );
        assert_eq!(engine.queued_len(), MAX_QUEUED_ACTIONS);
        assert_eq!(engine.counters().actions_queued, MAX_QUEUED_ACTIONS as u64);
        assert_eq!(engine.counters().actions_rejected, 1);
        assert_eq!(
            engine.audit_log().last().unwrap().outcome,
            AuditOutcome::Denied
        );
    }

    #[test]
    fn approved_effect_action_is_queued_for_driver() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(click_request(), 1_000),
            ActionOutcome::Queued { .. }
        ));
        let outcome = engine.submit_action(send_request(), 1_001);
        assert_eq!(
            outcome,
            ActionOutcome::NeedsConfirmation {
                confirmation: engine.pending_confirmation().unwrap().clone()
            }
        );
        assert_eq!(engine.status(), SkydiveStatus::WaitingForYou);
        // While waiting for the user, the driver gets nothing, even the
        // read-only action that was already queued.
        assert!(engine.take_action().is_none());
        assert_eq!(engine.queued_len(), 1);

        assert_eq!(
            engine.confirm(1_100, true).unwrap(),
            "Approved: send the message"
        );
        assert_eq!(engine.status(), SkydiveStatus::Acting);
        assert_eq!(engine.queued_len(), 2);
        let first = engine.take_action().unwrap();
        assert_eq!(first.action, click_request().action);
        let second = engine.take_action().unwrap();
        assert_eq!(second.action, send_request().action);
        assert_eq!(second.effect, Effect::SendMessage);
        assert_eq!(engine.queued_len(), 0);
    }

    #[test]
    fn declined_effect_action_discards_payload() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(send_request(), 1_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        assert_eq!(
            engine.confirm(1_100, false).unwrap(),
            "Declined: send the message"
        );
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.take_action().is_none());
        assert_eq!(engine.counters().actions_queued, 0);
        // Nothing stale is left behind: a fresh confirmation can be created.
        assert!(matches!(
            engine.submit_action(send_request(), 1_200),
            ActionOutcome::NeedsConfirmation { .. }
        ));
    }

    #[test]
    fn expired_confirmation_discards_payload() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(send_request(), 1_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        assert_eq!(
            engine
                .confirm(1_000 + CONFIRMATION_TTL_MS, true)
                .unwrap_err(),
            "The confirmation expired."
        );
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.take_action().is_none());

        assert!(matches!(
            engine.submit_action(send_request(), 2_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        engine.tick(2_000 + CONFIRMATION_TTL_MS);
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.take_action().is_none());
    }

    #[test]
    fn paused_blocks_take_but_keeps_queue_until_resume() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(click_request(), 1_000),
            ActionOutcome::Queued { .. }
        ));
        assert_eq!(engine.queued_len(), 1);
        engine.user_interrupt(1_100);
        assert_eq!(engine.status(), SkydiveStatus::Paused);
        assert!(engine.take_action().is_none());
        assert_eq!(engine.queued_len(), 1);
        assert_eq!(engine.peek_queued().unwrap().action, click_request().action);

        engine.user_resume(1_200).unwrap();
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        // Listening is not Acting: the driver still gets nothing.
        assert!(engine.take_action().is_none());
        // A new read-only action moves the session to Acting; the queue is
        // drained in FIFO order, oldest action first.
        assert!(matches!(
            engine.submit_action(wait_request(), 1_201),
            ActionOutcome::Queued { .. }
        ));
        assert_eq!(engine.status(), SkydiveStatus::Acting);
        assert_eq!(engine.take_action().unwrap().action, click_request().action);
        assert_eq!(engine.take_action().unwrap().action, wait_request().action);
        assert!(engine.take_action().is_none());
    }

    #[test]
    fn stop_start_and_timeout_clear_queue_and_pending_payload() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(click_request(), 1_000),
            ActionOutcome::Queued { .. }
        ));
        assert!(matches!(
            engine.submit_action(send_request(), 1_001),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        assert_eq!(engine.queued_len(), 1);
        engine.stop(1_100, "Done");
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.peek_queued().is_none());
        assert!(engine.take_action().is_none());
        assert!(engine.pending_confirmation().is_none());

        engine.start(2_000, full_consent()).unwrap();
        assert_eq!(engine.queued_len(), 0);
        assert!(matches!(
            engine.submit_action(click_request(), 2_001),
            ActionOutcome::Queued { .. }
        ));
        assert_eq!(engine.queued_len(), 1);
        engine.tick(2_000 + DEFAULT_MAX_SESSION_MS);
        assert_eq!(engine.status(), SkydiveStatus::Stopped);
        assert_eq!(engine.queued_len(), 0);
        assert!(engine.peek_queued().is_none());
        assert!(engine.take_action().is_none());
    }

    #[test]
    fn approve_fails_when_queue_is_full_at_approval_time() {
        let mut engine = started(SkydivePolicy::default());
        for i in 0..MAX_QUEUED_ACTIONS {
            assert!(matches!(
                engine.submit_action(wait_request(), 1_000 + i as u64),
                ActionOutcome::Queued { .. }
            ));
        }
        assert!(matches!(
            engine.submit_action(send_request(), 2_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        assert_eq!(
            engine.confirm(2_100, true).unwrap_err(),
            "Too many actions in the queue."
        );
        assert_eq!(engine.status(), SkydiveStatus::Listening);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.queued_len(), MAX_QUEUED_ACTIONS);
        assert_eq!(engine.counters().confirmations_approved, 0);
        assert_eq!(engine.counters().actions_queued, MAX_QUEUED_ACTIONS as u64);
        let last = engine.audit_log().last().unwrap().clone();
        assert_eq!(last.outcome, AuditOutcome::Denied);
        assert!(last.detail.starts_with("not queued: "));
        // Listening blocks the driver until a new action moves the session to
        // Acting again.
        assert!(engine.take_action().is_none());
    }

    #[test]
    fn serde_and_debug_never_expose_typed_text() {
        let secret = "super-secret-value";
        let typed = request(
            Action::Type {
                text: secret.to_string(),
            },
            Effect::ReadOnly,
            "type the secret",
        );
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(typed, 1_000),
            ActionOutcome::Queued { .. }
        ));
        let debug = format!("{:?}", engine);
        let json = serde_json::to_string(&engine).unwrap();
        let audit = format!("{:?}", engine.audit_log());
        let recent = format!("{:?}", engine.recent_actions());
        let status = engine.status_line(1_000);
        for text in [&debug, &json, &audit, &recent, &status] {
            assert!(!text.contains(secret), "typed text leaked: {text}");
        }
        // The full payload is still available to the in-memory driver queue.
        assert_eq!(
            engine.take_action().unwrap().action,
            Action::Type {
                text: secret.to_string()
            }
        );

        // Same rule while a typed action waits for confirmation.
        let typed_send = request(
            Action::Type {
                text: secret.to_string(),
            },
            Effect::SendMessage,
            "type and send the secret",
        );
        let mut waiting = started(SkydivePolicy::default());
        assert!(matches!(
            waiting.submit_action(typed_send, 1_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        let debug = format!("{:?}", waiting);
        let json = serde_json::to_string(&waiting).unwrap();
        let audit = format!("{:?}", waiting.audit_log());
        let recent = format!("{:?}", waiting.recent_actions());
        for text in [&debug, &json, &audit, &recent] {
            assert!(!text.contains(secret), "typed text leaked: {text}");
        }
        assert_eq!(
            waiting.confirm(1_100, true).unwrap(),
            "Approved: typed 18 chars"
        );
        assert_eq!(
            waiting.take_action().unwrap().action,
            Action::Type {
                text: secret.to_string()
            }
        );
    }

    #[test]
    fn serde_round_trip_omits_queued_and_pending_payloads() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(click_request(), 1_000),
            ActionOutcome::Queued { .. }
        ));
        assert!(matches!(
            engine.submit_action(send_request(), 1_001),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        let json = serde_json::to_string(&engine).unwrap();
        assert!(!json.contains("\"queued\""));
        assert!(!json.contains("pending_request"));
        assert!(!json.contains("900"));

        let mut restored: SkydiveEngine = serde_json::from_str(&json).unwrap();
        assert_eq!(restored.queued_len(), 0);
        assert!(restored.peek_queued().is_none());
        assert_eq!(restored.status(), SkydiveStatus::WaitingForYou);
        assert!(restored.pending_confirmation().is_some());
        // Decline still works without a payload and leaves no stale state.
        assert_eq!(
            restored.confirm(1_100, false).unwrap(),
            "Declined: send the message"
        );
        assert_eq!(restored.status(), SkydiveStatus::Listening);
        assert!(restored.take_action().is_none());
    }

    #[test]
    fn restored_pending_without_payload_approve_fails_safely() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(send_request(), 1_000),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        let json = serde_json::to_string(&engine).unwrap();
        let mut restored: SkydiveEngine = serde_json::from_str(&json).unwrap();
        assert_eq!(
            restored.confirm(1_100, true).unwrap_err(),
            "The approved action is no longer available. Please ask again."
        );
        assert_eq!(restored.status(), SkydiveStatus::Listening);
        assert!(restored.pending_confirmation().is_none());
        assert_eq!(restored.queued_len(), 0);
        assert!(restored.take_action().is_none());
        assert_eq!(restored.counters().confirmations_approved, 0);
        assert_eq!(
            restored.audit_log().last().unwrap().outcome,
            AuditOutcome::Denied
        );
    }

    #[test]
    fn user_interrupt_discards_pending_payload_but_keeps_queue() {
        let mut engine = started(SkydivePolicy::default());
        assert!(matches!(
            engine.submit_action(click_request(), 1_000),
            ActionOutcome::Queued { .. }
        ));
        assert!(matches!(
            engine.submit_action(send_request(), 1_001),
            ActionOutcome::NeedsConfirmation { .. }
        ));
        engine.user_interrupt(1_100);
        assert_eq!(engine.status(), SkydiveStatus::Paused);
        assert!(engine.pending_confirmation().is_none());
        assert_eq!(engine.queued_len(), 1);
        assert!(engine.take_action().is_none());

        engine.user_resume(1_200).unwrap();
        assert!(matches!(
            engine.submit_action(wait_request(), 1_201),
            ActionOutcome::Queued { .. }
        ));
        assert_eq!(engine.take_action().unwrap().action, click_request().action);
        assert_eq!(engine.take_action().unwrap().action, wait_request().action);
        assert!(engine.take_action().is_none());
    }
}
