# Skydive: live computer use in MARS

**Status:** Design and first build (S0–S1) · 1 January 2027
**Plan:** [ROADMAP.md](ROADMAP.md) §4A (design and phases), §7 (S phases), §13 (change log)

## What "Skydive" means

"Skydive" here is the ChatGPT Skydive feature, not the open-source network analyzer.
OpenAI describes Skydive as a real-time computer-use interface in the ChatGPT desktop
app for macOS (14 December 2026) and Windows (18 December 2026). These are the parts
MARS copies as ideas, with its own implementation:

| ChatGPT Skydive behaviour | What MARS Skydive does |
| --- | --- |
| Type or speak; switch at any time; the model can start acting before you finish. | Text and push-to-talk voice are equal inputs in one session. Push-to-talk and mute are always visible. |
| Live video of the whole screen streams to the model, not repeated screenshots. | A capture driver feeds a continuous frame stream into a one-slot in-memory mailbox; the model always gets the latest frame. |
| The model clicks, types, scrolls and moves between apps with its own cursor. | Typed `ActionRequest`s in a fixed 0–1000 coordinate space; an input driver performs them through OS permissions. |
| It draws text, rings, arrows and simple visuals on an overlay above your apps (for example circling a control). | Search-free overlay layer: Ring, Arrow, Box and Label annotations drawn above apps, plus a session bar with status and Stop. |
| You can watch, interrupt, give new instructions, or take over; user input has priority. | User input pauses the agent and gives control to the user (S2 input watcher; the engine has user interrupt and resume); Resume returns it. |
| Stop button, Escape twice (within 1 s in ChatGPT; 600 ms here), or the shortcut ends the task at once. | Stop button or Esc twice within 600 ms (also while paused). Session also stops at a hard time limit. Keyboard shortcut: S4. |
| It asks for review and pauses before actions like sending a message or deleting files. | `Waiting for you` card with a plain summary and Approve / Decline before send, share, pay, delete, install, run command or account change. Nothing else runs until you answer. |
| Images, video and audio are never stored or kept; no training on Skydive data. | Frames stay in one in-memory slot; bytes never enter logs, events, audit, serialization or disk. Typed text is never audited (only "typed N chars"). |
| Screen Recording, Accessibility and Microphone permissions are asked for by the OS. | S2 adds the per-OS permission flow. Until then the UI labels capture as not connected. |
| It can point out ("show me where") or do ("turn it on for me"). | Teaching mode (point and explain without input) and acting mode, both from the same action and overlay types. |
| Action speed: Deliberate, Balanced, Fast; custom instructions; keyboard shortcut. | In the S2–S4 plan. |

Sources are listed in ROADMAP §12: [Meet Skydive](https://openai.com/index/meet-skydive),
[Using Skydive on Mac and Windows](https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows),
[Skydive — ChatGPT Learn](https://learn.chatgpt.com/docs/features/skydive), and the
GPT-6.1 Terra system card appendix.

## What exists in the repo now (S0–S1)

S0 and S1 started in Wave 2. They are the safe core and the visible surface. Real screen
capture, OS input injection, the floating overlay window, voice and the model loop are
**not** built (S2–S3).

### S0: session engine (`apps/desktop/src/skydive.rs`)

Pure Rust state machine with no OS calls. Public API summary:

- **Consent:** `SkydiveConsent { screen, input, audio, granted_at_ms }` (all false by
  default). `start(now_ms, consent)` needs `screen` and `input` consent and policy
  flags. Consent is per session and never persisted.
- **Status:** `Off → Listening → Acting ↔ WaitingForYou → Paused → Stopped`.
- **Policy:** `SkydivePolicy` bounds: session 30 min, actions 240/min, frame 8 MiB,
  typed text 4000 chars, overlays 8, confirmation TTL 120 s, Escape window 600 ms,
  max wait 5 s, audit log 500 entries, action queue 16.
- **Frames:** `FrameMailbox` keeps only the latest frame in memory; counts dropped
  frames; rejects oversize or zero-dimension frames; `Debug`, serde and audit expose
  only counters and metadata, never bytes; cleared on stop, timeout and new start.
- **Screen context:** `set_context({ app_id, app_name, secure_input, blocked_app })`.
  Blocked apps refuse input actions (Wait and FocusApp are allowed); secure fields
  refuse Type and Key.
- **Actions:** `Action::{MoveTo, Click, DoubleClick, Drag, Scroll, Type, Key, FocusApp,
  Wait}` with validation (0–1000 coordinates, typed length, key and modifier set, app id
  shape, wait ≤ 5 s). Each `ActionRequest` carries `effect: Effect` and a short plain
  `summary`.
- **Confirmations:** any effect other than `ReadOnly` (SendMessage, Share, Pay, Delete,
  Install, RunCommand, ChangeAccount) creates `PendingConfirmation` and enters
  `WaitingForYou`; further actions are refused until the local user calls
  `confirm(now, approve)` or declines, or the confirmation expires. Approval moves the
  stored `ActionRequest` into the queue; decline or expiry discards it.
- **Approved-action queue (memory only):** FIFO of at most 16 `ActionRequest`s;
  `take_action()` returns an action only while status is `Acting` (so Pause and
  WaitingForYou hold it); `queued_len()`, `peek_queued()`. Payloads are skipped by serde
  and hidden from `Debug`, audit and recent summaries. Stop, timeout and start clear it.
- **Rate limit:** sliding 60-second window, fixed rejection message.
- **Overlays:** `OverlayAnnotation { id, kind: Ring|Arrow|Box|Label, x, y, w, h, text,
  ttl_ms }`, normalized 0–1000 coordinates, text ≤ 120 chars single line, TTL 0.5–10 s,
  at most 8 active, replace by id, expired by `tick`.
- **User control:** `user_interrupt` → `Paused` (clears pending), `user_resume` →
  `Listening`, `escape_pressed(now)`: the second press within 600 ms stops the session
  (`Stopped by Escape`); a single press does not.
- **Audit:** `AuditEntry { at_ms, kind, detail, outcome }`, bounded 500, typed text only
  as `typed N chars`, summaries sanitized; never frame bytes.
- **`status_line(now_ms)`** returns short plain text for the UI; `tick(now_ms)` expires
  overlays and confirmations and auto-stops at the session limit.

Tests: 45 in `skydive.rs` (`cargo test --no-default-features --lib skydive`).

S0 notes (checked against the safety rules, not hidden): the engine has no audio path yet
(`allow_audio` and `consent.audio` are stored only; the microphone toggle is UI-only until
S3), there is no OS input watcher yet (user input pauses from S2), and "honest labels"
and "local first" are UI and process rules checked by shots and review, not engine
tests. The input driver must pull actions with `take_action_at(now_ms)` so the session
limit and screen context are re-checked right before each action.

### S1: desktop surface (`apps/desktop/src/views/skydive.rs`, `state.rs`)

- A floating **Skydive** launcher in the app (bottom-right) opens the Skydive sheet.
- **Consent card:** plain description of what Skydive can do, three toggles (See my
  screen, Use my mouse and keyboard, Hear my voice (microphone)), Start disabled until
  screen and input are allowed. Honest note: "Screen capture and input control connect
  in a later step (S2). This build runs the real session rules: consent,
  confirmations, pause, overlays and Stop."
- **Session bar:** status line, Esc Esc, Pause / Resume, red Stop.
- **Screen preview panel:** labelled "Screen preview (live capture not connected yet)"
  with a neutral desktop mock; active engine overlays are drawn into it at the right
  relative positions (Ring, Arrow, Box, Label chip).
- **Confirmation card:** "Waiting for your answer", request summary, effect label,
  Decline and Approve. Nothing else runs until the user answers.
- **Instruction row and session log:** text is recorded in the session log with a note
  that no model loop is connected yet.
- **State wiring:** `SkydiveUi`, `SkydiveConsentKind`, actions for open/close, consent
  toggles, start, stop, escape, interrupt, resume, instruction, approve, decline; the
  engine's `tick` runs from `AppState::tick`; consent resets on start/stop/close.
- **Esc key:** raw Escape events are read inside the view (the app shell consumes Escape
  first); the Esc Esc button works without a keyboard.

Shots (headless `egui_cpu` renders through the real UI code, driven through real engine
actions): `124-skydive-consent` (light), `125-skydive-active` (light, Ring + Label
overlays), `126-skydive-confirm` (light, WaitingForYou), `127-skydive-active-dark`
(dark), `128-skydive-consent-narrow` (1100×800 narrow).

Limits of this check: the windowed app was not run (no display or GL here); pointer and
keyboard input were not driven by a real user; the screenshots are the only visual
check. No real screen capture, input injection, overlay window, microphone or model loop
exists yet. See the Wave 2 gate log for the gate decision.

## Threat model and rules (must stay true in S2+)

**Untrusted:** the model's plan and text (it can be wrong, prompt-injected by page
content, or malicious), screen content (a web page can try to inject instructions),
and any remote input to the host.

**Trusted:** the local user, the session engine's policy checks, the consent toggles,
the input driver's enforcement (only executes queued engine-approved actions), and the
OS permission layer.

| Risk | Control (in engine unless marked S2) |
| --- | --- |
| Agent types a password or into a password manager / banking app | `secure_input` blocks Type and Key; `blocked_app` refuses input; secret fields are never read as text. |
| Agent sends a message, pays, deletes or installs without the user seeing it | Non-ReadOnly effects require a fresh Approve; pending blocks all other actions; approvals expire; decline discards the payload. |
| Agent floods actions or hides what it does | 240 actions/min, 16-item queue, bounded summaries, bounded audit (500), full overlay text bounded and plain. |
| Screen changes while an action is queued or a confirmation is open | `set_context` drops queued actions that the new app or secure field blocks; `take_action_at` and `confirm` re-check the screen context and the 30-minute limit before anything is handed to the driver. |
| User needs control back now | Moving the mouse or typing pauses (S2 driver watcher); Stop button; Esc twice within 600 ms (also while paused); session time limit. Pause keeps queued actions held until Resume. Keyboard shortcut: S4. |
| Screen frames or typed text leak into logs, events, crash reports or training | Frames stay in one in-memory slot, never serialized or audited; typed text only as `typed N chars`; memory-only action queue; no frame path in the Mission Map or audit; S2 must prove with a test hook that no frame bytes touch disk. |
| Overlay becomes a place to hide or spoof | Only Ring/Arrow/Box/Label with short plain text; no HTML/CSS/JS; overlay never covers Stop; user can dismiss overlays; overlay window is click-through (S2). |
| Screen capture keeps running after the session ends | Stop, timeout and close wipe frames, overlays, pending and queue; capture driver must stop on `Stopped` (S2); overlay and capture must stop on screen lock or user logout (S2). |
| Permission is refused or revoked | Engine refuses start without consent; S2 checks OS permission before capture/input and shows what to do in System Settings; preview mode remains honest. |
| Prompt injection in screen content asks for a dangerous step | The model can only submit `ActionRequest`s; the engine still asks the user for every outward or destructive effect. |

## S2 design notes (next phase, not built)

- **Platform order:** macOS 26+ first (ScreenCaptureKit for frames, Accessibility /
  Input Monitoring for events, a borderless click-through always-on-top overlay
  `NSWindow`/`NSPanel`), then Windows (Windows Graphics Capture, UI Automation /
  `SendInput`, layered click-through overlay window). Linux is later.
- **Frame pacing:** capture at the display refresh rate, deliver into `FrameMailbox`
  (latest wins) with backpressure by dropping old frames, not queuing them. Frames carry
  `frame_id`, dimensions and capture time; the queue sends only metadata and bytes to
  the local loopback host or the in-process model bridge.
- **Input driver:** a separate module with one entry point,
  `fn next_action(&mut engine) -> Option<ActionRequest>`-style pull from
  `take_action()`. Before every injection it checks status == `Acting` and consent.
  It watches real user mouse/keyboard events and calls `user_interrupt` when the user
  takes over; a second Escape within 600 ms calls `escape_pressed`.
- **Overlay window:** draws `active_overlays(now_ms)` and the session bar; the Stop
  button is a real hit-testable control; the rest is click-through. It must be above
  normal windows and visible on the active Space/desktop.
- **Permissions:** a first-run card per OS explains Screen Recording, Accessibility and
  Microphone and links to the right System Settings pane; the app detects missing
  permission and keeps capture/input off.
- **Action speed:** Deliberate / Balanced / Fast maps to the minimum delay between
  injected actions (for example 120 / 45 / 15 ms); it never changes engine limits.

## S3 design notes (after S2)

- The host runs the Rover's model loop. Frames, voice tokens and typed instructions are
  model input; the model calls one tool, `skydive_action(ActionRequest)`, plus
  `skydive_overlay(OverlayAnnotation)` and `skydive_clear`. Tool results go back as
  status lines, never frame bytes in text.
- `WaitingForYou` pauses the loop; the user's answer is the only way to continue.
- Teaching mode uses only overlays and text (no input tool grants).
- Every accepted action and overlay is written to the Outpost event log as a summary
  (id, kind, effect, sanitized label) so the Mission Map can show Skydive flows without
  any frame data.

## Open questions for later approval

1. First platform for S2: macOS only, or macOS and Windows together (two drivers)?
2. Voice: streaming speech-to-text locally first, or provider audio tokens directly
   (which providers in MARS support audio input today)?
3. Should Skydive sessions appear as normal Outposts in the sidebar (with a Skydive
   badge), or in a separate compact list?
4. Action speed default: Balanced (like ChatGPT Skydive) or Deliberate?
