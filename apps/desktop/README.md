# MARS Desktop (Rust)

Native Rust rebuild of the MARS desktop UI, built with `egui` / `eframe` and a headless
software renderer (`egui_cpu`) for pixel-checked screenshots. The layout and polish take
cues from the Claude desktop app; the visual identity is the **MARS theme**: deep navy,
ember orange and signal blue, with Manrope, Inter, Barlow Condensed and IBM Plex Mono.

The app runs on bundled demo data today, with one real connection: the **Local host**
settings tab can talk to a running local MARS workbench host over loopback using its
0600 connection file (`src/hostbridge.rs`). Live model calls, keychain storage, remote
Bases, Google Colab and installer downloads are still modelled in the UI and state
machine but do not leave the machine.

- Wave 1 of [ROADMAP.md](../../documentation/ROADMAP.md) added Rovers, Outposts, Drones,
  View tools, the Mission Map and Bases (demo); see
  [WAVE1_GATE_LOG.md](../../documentation/WAVE1_GATE_LOG.md).
- Wave 2 adds the desktop ↔ host bridge (X0–X1), host modules for Rovers R1, Drones D1,
  View V1 and Mission Map M1, Bases B1–B2 modules (partial), and Skydive S0–S1 (live
  computer-use session engine and surface); see
  [WAVE2_GATE_LOG.md](../../documentation/WAVE2_GATE_LOG.md) and
  [SKYDIVE.md](../../documentation/SKYDIVE.md). "Skydive" means the ChatGPT Skydive
  kind of live computer use, not the open-source network analyzer.

## Run

```bash
cd apps/desktop
cargo run --bin mars-desktop                # windowed app (needs a display with GL / X11)
cargo test --no-default-features --lib      # unit tests, including palette contrast guards
cargo run --no-default-features --bin mars-desktop-shots   # regenerate docs/screenshots/*.png
cargo run --no-default-features --bin mars-desktop-shots -- 21 27 28   # only matching shots
```

`--no-default-features` turns off the `gui` feature (eframe) and builds only the library,
the tests and the screenshot generator. This works on machines without a display.

## What is in the app

- **Shell** — custom title bar (traffic lights, workspace switcher, update pill, search,
  overflow menu), collapsible sidebar with chats, views, recents, projects and profile
  menu, and a status line.
- **Outposts** (the top-level sessions, formerly chats) — header strip with the Rover
  (avatar, name, model, role), Drones running count, Mission Map and Bases buttons; the
  View tools side panel; composer with model menu, effort control and attachments;
  streaming replies; markdown, code blocks, tables and diff rendering; message actions.
- **Command palette** (`Ctrl/Cmd+K`) and keyboard shortcuts (`Ctrl/Cmd+/`), plus a full
  shortcut sheet.
- **Agent** — task home, task board, private workspace copy, approval gates for Read /
  Write / Execute, host checks (Unit tests, Typecheck, Lint, Build) in an offline
  verification sandbox, inspector with changes, checks, timeline and log.
- **Artifacts, Customize, Team** — artifact library and previews, extensions and local
  MARS mods, team channels and shared tasks.
- **Sheets and dialogs** — onboarding (3 steps), first-run setup, update flow
  (available → downloading → ready → restart / failed → installing), shortcuts, about,
  delete confirmation and a crash screen.
- **Settings** — 11 tabs of settings (including Bases and Local host) with a user-chosen
  customization level (below). **Local host** connects to a local workbench host over
  loopback: status, connection-file path, Connect / Disconnect / Refresh, a new Outpost
  draft and Create, the real host task list, selected task detail, recent events, and
  Start / Steer / Stop. The bearer token is never shown, stored in state or logged.
- **Skydive** — a floating **Skydive** launcher (bottom-right) opens the live computer-use
  surface: per-session consent (screen, input, optional microphone), session bar with
  status and Stop, Esc Esc / Pause / Resume, a confirmation card for send / share / pay /
  delete / install actions, and an annotated screen preview layer (Ring, Arrow, Box,
  Label). Screen capture, OS input, voice and the model loop are not connected yet; the
  UI says so plainly and runs the real session rules from `src/skydive.rs`.

## Wave 1 — Rovers, Outposts, Drones, View tools, Mission Map, Bases

All of this is demo-visible and testable in the Rust desktop today. It runs on bundled
records and does not open sockets or call a real model.

- **Rovers (R0)** — Ember (everyday copilot, MARS Ember, standard), Scout (research,
  MARS Comet), Fixer (code and checks, MARS Ember, high effort), Scribe (writing, MARS
  Comet). The home screen has a "Start an Outpost with" picker; a new Outpost starts with
  that Rover's model and effort. Each Outpost remembers its Rover and shows it in the
  header. **New Outpost** replaces "New chat" in the sidebar, menu, search, shortcuts and
  command palette. Seeded Outposts carry an owner (`c1` Ember, `c3` Scribe, `c4` Fixer,
  `c5` Scout, `c6` Fixer).
- **Drones (D0)** — the Outpost side panel lists the Drones for that Outpost (status,
  exact brief, progress) and has **Stop all** while any Drone is running or waiting. The
  panel shows in Workbench, Review and Board; in Chat and Focus the header Drones pill
  opens it in Workbench. Demo data: c1 has Tests helper (Done) and Docs helper (Running);
  c3 has Release helper (Done).
- **View tools (V0)** — pure logic in `src/viewplan.rs`, drawn by `src/views/viewpanel.rs`.
  Five presets: Chat (no panel, your width setting), Focus (no panel, column up to 120 px
  wider, capped at 840 px), Workbench, Review and Board (side panel 320–440 px; it
  collapses when the main area is under 980 px). `panel_shown()` and `reading_width()` in
  `viewplan.rs` are the only layout rule. Cards are a fixed registry: plan,
  steps, files, preview, checks, table, chart, note, links. Limits: 6 cards, 50 table rows,
  6 columns, 40 chart points, 500 note characters, 12 links, 30 plan items; no HTML or
  code in plan text. **Fit view** runs the demo Rover tool (`apply_demo_fit`): c1 (a
  completed task with artifacts) becomes Review with plan, files, checks, steps and
  preview; Outposts without a task get Workbench with a short note. Every Rover change is
  one Undo step and is shown with who changed it; host-record cards show "From records".
  **Let Rover adapt** is a per-Outpost switch the Rover cannot turn on itself; the Settings
  toggle `Let Rovers adapt the view` (Agent tab, id `rover-adapt-view`, default on) sets
  the default for Outposts without a saved plan. A **View set by {Rover} · Undo** chip
  appears in the Outpost header after a Rover change and quiets after 6 seconds; the
  Outpost menu has the same switch, Undo view change, Reset view and a View changes line
  (who, what, when, log size). The demo Fit view produces Plan, Files, Checks, Steps,
  Preview and Note cards; Table, Chart and Links are validated and rendered when a plan
  contains them, but no demo tool creates them yet, and there are no pin buttons in the UI
  (the pin tools are an API with tests).
- **Mission Map (M0)** — `src/mission.rs` builds a deterministic, acyclic graph from
  Outpost records only (request, Rover, Base, Drones, tools/checks/approval, artifacts,
  answer). `src/views/mission_map.rs` draws a native sheet (no embedded Skydive): Live and
  Replay states with a step counter, prev/play/next/Live controls, a clickable step track,
  All/Drones/Tools/Bases filters (other groups dim; the request, Rover and answer stay
  visible), node selection with incoming/outgoing flows, a flow inspector when an edge's
  middle dot is clicked (From, To, label, step, record), and an honest footer: "Built from
  Outpost records. No external metrics." Open it from the Outpost header, the Outpost
  menu, or the command palette. For c1 the live graph has 12 nodes and ends at step 11; a
  plain Outpost (c4) ends at step 3. Playback advances one step every 0.8 s while the
  sheet is open. Tests cover step-by-step replay snapshots and a 500-node synthetic layout
  benchmark (about 0.1 ms; layout only, since aggregation above 200 nodes is not built).
- **Bases (B0)** — `src/views/bases.rs` draws the Bases sheet: list (This computer online,
  Studio Mac offline, Colab Base not connected), detail with OS, folder, last seen, worker
  version and policy, three policies (Read only, Read and write, Full with approvals),
  Revoke access for paired computers, and two add flows. **Another computer** shows the
  join command (`mars worker start mars-join-… --host 192.168.1.20:7443 --pin 9f3a-…`), a
  live 15-minute countdown, the safety phrase `amber-fox-42`, the folder-consent step and
  a clearly labelled **Simulate pairing (demo)** button. **Google Colab** is honest about
  being not connected and about plan limits: MARS cannot read the user's Google AI plan
  tier. Settings has a matching **Bases** tab with an **Open Bases** button. The protocol
  and threat model are in [BASES_PROTOCOL.md](../../documentation/BASES_PROTOCOL.md).

**Not built in Wave 1 (blocked or later waves):** desktop↔host bridge X0–X2, real worker
and pairing B1–B5, Colab G0–G4 (G0 needs a Google Cloud project and a real Colab account),
real delegated Drone sessions D1+, and Rover library/memory R1+. Also deferred: UI pin
buttons and per-Rover layout defaults (V0 notes), and aggregation above 200 Mission Map
nodes (M0 note).

## Wave 2 — First real connections and Skydive (S0–S1)

Full evidence, limits and the gate decisions are in
[WAVE2_GATE_LOG.md](../../documentation/WAVE2_GATE_LOG.md).

- **Desktop ↔ host bridge (X0–X1)** — `src/hostbridge.rs` is a loopback-only RPC client
  for the local workbench host: strict `connection.json` parsing (0600, loopback `http://`
  only, token pattern, at most 16 KiB, no symlink, no group/other bits), `ureq` with
  proxy and redirects off, 15 s timeout, 4 MiB response bound, fixed token-free errors,
  and token redaction in `Debug` / `Display`. Methods: `describe`, `list_tasks`,
  `inspect_task`, `events`, `artifact`, `diff`, `create_task`, `start_task`,
  `steer_task`, `cancel_task`. Settings → **Local host** runs Connect / Disconnect /
  Refresh / Create Outpost / Start / Steer / Stop and polls events every second with a
  resume cursor; errors clear stale data and switch to `Failed`. `examples/host_smoke.rs`
  prints the host scope and task list from a connection file. `tests/host_e2e.rs` starts
  the real TypeScript demo host (`bun packages/workbench/scripts/demo-host.ts`), performs
  the full create → start → steer → events → cancel flow over loopback, and checks the
  raw token never appears in the host log. 24 bridge tests, 7 host state tests, 1 E2E
  test. The Start button approves read, write and execute in one click (its tooltip and
  hint say so); there is no per-approval picker yet. The Local host connected
  screenshots inject host state for the headless layout render only; the network path is
  covered by the E2E test.
- **Host modules (TypeScript, in `packages/workbench/src`)** — R1 Rovers
  (`rovers.ts`, `mars.rovers/v1`, approvals clamped by tool grants, existing Outpost
  snapshots kept), D1 Drone tree (`drone-tree.ts`, read-only projection over child
  tasks, stop calls the injected cancel once), V1 View tools
  (`packages/contracts/src/view-plan.ts` + `view-tools.ts` + `view-store.ts`, six tools,
  switch gate, user-card protection, limits, rate limit, coalescing, event log with plan
  hash, reload fallback; 72 shared fixtures checked by TS and Rust), M1 Mission Map
  projection (`mission-projection.ts`, event-only deterministic graph, gap-free cursor
  pages, live follow helper, no writers), Bases B1–B2 modules
  (`bases/pairing.ts`, `worker.ts`, `execute.ts`, `conformance.test.ts`; join key now 8
  groups of 4 = 160 bits). 318 JS/TS tests across 11 files pass; `tsc --noEmit` is clean.
  These modules are not yet wired into the running workbench server or a model loop.
- **Skydive (S0–S1)** — `src/skydive.rs` (45 tests) is the live computer-use session
  engine: explicit per-session consent, status machine, one-slot latest-frame mailbox
  (bytes never serialized, logged or audited), action validation, blocked apps and secure
  fields, fresh user confirmation before send / share / pay / delete / install / run /
  account actions, 240 actions/min limit, overlays, pause/resume, Esc twice within
  600 ms stops (also while paused), 30-minute limit, audit bounded at 500, and a
  memory-only approved-action queue for the future OS driver. The session limit and
  screen context are re-checked before an action is handed out or an approval is
  granted, and queued actions blocked by a new app or secure field are dropped. `src/views/skydive.rs` and `state.rs` add the Skydive
  launcher and surface with consent toggles, session bar, confirmation card, overlay
  preview (Ring, Arrow, Box, Label), instruction log and 8 state tests. **Not built:**
  real screen capture, input injection, overlay window, microphone/voice, and the model
  loop (S2–S3). The microphone toggle is stored consent only (no audio path yet). The
  preview panel says "live capture not connected yet" and draws no fake feed. Design and
  threat model: [SKYDIVE.md](../../documentation/SKYDIVE.md).

**Not built in Wave 2:** B1 two-process attach (no sockets, no worker CLI) and B2 worker
builds (no worker binary) — both stay partial; R1/D1/V1/M1 wiring into the host server;
X2 failure and reconnect states; Colab G1–G2 (blocked by G0); Skydive S2+ and the sidebar
entry (the launcher floats bottom-right).

## Settings and customization levels

Every person chooses how many settings they want to see. The choice lives in the Settings
header (`Detail`) and at the top of General (`How much control do you want?`).

| Level | What the tabs show |
| --- | --- |
| **Simple** | One short "Essentials" list per tab: startup, theme, text size, motion, default model, paid models, checks, installed extensions and the two main notifications. |
| **Balanced** (default) | Everyday settings: the full Appearance, Models, Agent, Extensions and Notifications tabs, plus timestamps, free-first routing, default approvals for new tasks and notification sound. |
| **Everything** | Every control, adding advanced groups: interface sounds, streaming and default effort, sandbox launch check, kept failed-task copies, automatic draft saving, chat history retention and automatic update download. |

The Keyboard tab is never trimmed. Privacy & data hides its Local data group at Simple;
About & updates adds one automatic-download control at Everything. A tab shows the
"More controls are hidden" note with a one-click button only when it really hides rows at
the current level.

Settings live in `AppState.settings` (`Settings` in `src/model.rs`, serde with
`#[serde(default)]` so older files load with defaults); this demo build keeps them in
memory for the session. Controls for flows the demo does not run (audio cues, free-first routing, automatic
update download, sandbox check at launch, kept failed-task copies) store their value for
the production flow. New controls added in this pass:

- Text size — scales the whole interface; Show timestamps — hides times in chat. Both act.
- Default effort — sets the effort of new chats; Start with Write / Execute approved — set
  the approvals of new tasks. Both act.
- Stream replies — when off, a reply appears complete at once. Free-first routing and
  Interface sounds are stored for production flows.
- Notifications: Play a sound (stored).
- Privacy & data: Save drafts automatically (stored); Keep Outpost history (changes act:
  older Outposts are removed from the list).
- About & updates: Download updates automatically (stored).
- Agent & sandbox: Let Rovers adapt the view — sets the default for new Outposts; each
  Outpost keeps its own switch.

## Theme

`src/theme.rs` holds two palettes, both checked by contrast tests:

- **MARS daylight** (light) — white / cool `#F4F6FB` sidebar, navy ink `#0E1A2E`, brand
  `#C2531A`, focus `#2B63C4`.
- **MARS night** (dark, default) — sidebar `#0B1220`, main `#070B14`, cards `#0D1626`,
  elevated `#121C30`, selected `#1A2740`, text `#ECE6DC`, brand `#F07A2A`, focus
  `#5B9CF0`.

Typography: Manrope SemiBold / ExtraBold for display text, Inter for interface text, Barlow
Condensed for numerals and badges, IBM Plex Mono for code. All fonts ship with their OFL
licences in `assets/fonts/`.

Interaction and depth follow Apple-inspired craft (clarity, deference, depth): settings
cards float on a quiet grouped canvas with hairline edges, segmented thumbs and switch
knobs carry small shadows and spring between states, filled buttons have a soft accent
glow, and rows tint on hover.

See `documentation/desktop-rs/DESIGN_SYSTEM.md` for tokens, type scale, radii, shadows and
component rules, and `documentation/desktop-rs/UX_PRINCIPLES.md` for interaction
principles.

## Screenshots

`docs/screenshots/` holds 83 renders produced by the real UI code through
`mars-desktop-shots`: 81 at 1440×900 and two narrow renders at 1100×800
(`111-view-workbench-narrow`, `128-skydive-consent-narrow`):

| Area | Files |
| --- | --- |
| Home and chat | `01-home-light` … `06-chat-streaming` |
| Overlays | `07-palette`, `08-palette-query`, `09-menu-app`, `10-menu-chat`, `11-dialog-delete`, `13-toasts` |
| Sidebar and scale | `12-sidebar-collapsed`, `14-chat-large-text` (Large text size) |
| Settings | `20-settings-general` … `26-settings-extensions`, `27-settings-simple`, `28-settings-everything`, `29-settings-everything-agent` |
| Agent | `30-agent-home` … `36-task-running-dark` |
| Library and team | `40-artifacts` … `44-team-dark` |
| Updates, setup, onboarding | `50-update-available` … `54-update-installing`, `60-setup-running` … `62-setup-failed`, `70-onboarding-welcome` … `72-onboarding-ready` |
| Sheets | `80-shortcuts`, `81-about`, `82-crash` |
| Wave 1: Outposts, View tools, Mission Map, Bases | `90-outpost-rover-header`, `91-outpost-header-dark`, `92-view-workbench` … `96-view-undo-toast`, `97-map-live` … `99-map-plain-outpost`, `100-bases-list` … `105-bases-dark`, `106-settings-bases`, `107-view-workbench-dark` … `113-map-flow-selected` (every preset in light and dark, 1100×800 narrow, quiet chip, flow inspector) |
| Wave 2: Local host, Skydive | `120-host-offline` … `123-host-connected-dark`; `124-skydive-consent`, `125-skydive-active`, `126-skydive-confirm`, `127-skydive-active-dark`, `128-skydive-consent-narrow` (1100×800 narrow) |

Example: `docs/screenshots/27-settings-simple.png`,
`docs/screenshots/28-settings-everything.png`,
`docs/screenshots/21-settings-appearance.png`.

## Layout

```
src/
  main.rs          eframe entry point (gui feature)
  app.rs           MarsApp, draw_all, title bar, sidebar, menus, shortcuts
  state.rs         AppState, Action, SettingChange, apply_setting, demo flows
  model.rs         data model, Settings, DetailLevel, models, demo data, Rovers/Drones/Bases
  viewplan.rs      View tools: presets, card registry, limits, undo, Rover fit (pure logic)
  viewplan_parity.rs  Cross-language view-plan fixtures test (Rust side)
  mission.rs       Mission Map graph builder from Outpost records (pure logic)
  hostbridge.rs    Loopback RPC client for the local workbench host (strict connection file, redaction)
  skydive.rs       Skydive live computer-use session engine (consent, actions, confirmations, overlays, queue)
  theme.rs         palettes, fonts, radius, spacing, contrast tests
  widgets.rs       buttons, toggles, segmented controls, shadows, tips
  overlays.rs      command palette, dialogs, toasts
  icons.rs         icon set (generated outlines in icons_generated.rs)
  markdown.rs      markdown, code blocks, tables, diff rendering
  update.rs        update state machine
  views/           home, agent, library (artifacts/customize/team), settings, sheets,
                   viewpanel (Outpost header + View panel), mission_map, bases, skydive
  bin/shots.rs     headless screenshot generator
  examples/host_smoke.rs  CLI smoke test for the local host bridge
  tests/host_e2e.rs       End-to-end test against the TypeScript demo host
assets/            fonts, icons, OFL licences
scripts/           icon generation helper
docs/screenshots/  rendered 1440×900 screens
```

## Credits and licences

- Layout reference: open-claude-ui (MIT) and related Claude desktop UI studies; no Claude
  brand assets, copy or colours remain.
- Fonts: Manrope, Inter, Barlow Condensed, IBM Plex Mono, Noto Emoji — SIL Open Font
  Licence 1.1, licence texts in `assets/fonts/`.
- Icons: Lucide-style outlines generated for MARS, `assets/icons/`.
