# Wave 1 gate log

Checked 1 January 2027. This file records how Wave 1 of [ROADMAP.md](ROADMAP.md) was
checked and which gates were approved. It also lists what was **not** built and which gates
are blocked.

## Scope of Wave 1

From ROADMAP §7, Wave 1 ("Names and windows") contains the gates below. The exit checks
quoted here are copied from the ROADMAP phase tables, not rewritten.

| Phase | ROADMAP exit check |
| --- | --- |
| R0 | Shots and state tests; a new Outpost starts with its Rover's defaults. |
| D0 | Shots and state tests. |
| V0 | Unit tests for the validator and undo; `egui_cpu` shots of every preset in light and dark; 1440×900 and a 1100 px narrow shot. |
| M0 | Snapshot and replay tests over demo events; 500-node synthetic benchmark; shots. |
| B0 | Shots and state tests; protocol doc reviewed. |
| G0 | Works from a Google Cloud project on a normal AI-plan account; allowlist and quota needs known. **Blocked: no Google Cloud project or Google account is available here.** |

The Wave 1 names are: **Rover** (bot), **Outpost** (top-level session, formerly chat),
**Drone** (sub-session), **Base** (computer or Colab GPU), **Mission Map**.

## How the gates were checked

1. Library unit tests: `cargo test --no-default-features --lib` — **73 tests, 0 failed**
   (icons 2, mission 8, state 32, theme 6, update 10, viewplan 14, views 1).
2. Library check: `cargo check --no-default-features --lib` — 0 errors.
3. Windowed binary check: `cargo check --bin mars-desktop` — 0 errors.
4. Headless renders: `cargo build --no-default-features --bin mars-desktop-shots` and
   `./target/debug/mars-desktop-shots` — **74 PNG files** through the real UI code
   (`egui_cpu`), 24 of them Wave 1 scenarios (`90-…` to `113-…`), plus one 1100×800 narrow
   render (`111-view-workbench-narrow`). All other renders are 1440×900.
5. Visual review of the Wave 1 renders: Outpost header light/dark, Chat, Workbench
   light/dark, Review light/dark, Board light/dark, Focus light/dark, header chip quiet,
   narrow layout, Mission Map live / replay dark / plain Outpost / flow selected, Bases
   list, detail, Colab, add flows, dark, and Settings → Bases.
6. Document review of `documentation/BASES_PROTOCOL.md` against ROADMAP §5 and §6.

Limits of this check: the windowed eframe app was not run (no display or GL here), so
pointer and keyboard input were not driven by a real user. UI controls are exercised
through their `Action` paths in state tests and through headless renders of those states.
Network, worker, Colab and installer behaviour was not tested because that code does not
exist in this wave.

## Gate decisions

| Gate | Decision | Main evidence |
| --- | --- | --- |
| **R0** Rovers and Outpost naming | **Approved with notes** | Rover model, 4 demo Rovers, home picker, Outpost header and naming; state test `rover_picker_sets_defaults_for_a_new_outpost`; shots `01-home-light`, `90`, `91`. Notes: Rover tools, approval defaults and view style are not stored on the Rover yet (R1/V2); the avatar is an initial plus colour, not a separate icon asset. |
| **D0** Drones list and Stop all | **Approved** | DRONES section in the Outpost panel (status, exact brief, progress) and Stop all while a Drone is active; `stop_all_drones_stops_active_drones_only`; shots `90` (header pill in Chat), `92` (Workbench), `107` (Workbench dark), `109` (Board light, c1 with two Drones), `112` (Review). |
| **V0** View tools | **Approved with notes** | Validator and undo tests (14 viewplan tests); `egui_cpu` shots of all five presets in light and dark at 1440×900 plus the 1100 px narrow shot; layout policy, header chip, Outpost menu controls. Notes: Table, Chart and Links cards are validated and rendered but the demo Fit view does not produce them; user pin buttons and "Use this layout as my default for this Rover" are not built (V1/V2). |
| **M0** Mission Map | **Approved with notes** | Snapshot and replay tests over the c1 demo graph; 500-node synthetic layout benchmark (111 µs); native sheet with live/replay, filters, node and flow inspectors; light/dark shots. Note: the benchmark measures the layered layout, not a 500-node paint; aggregation above 200 nodes is the ROADMAP §4 rule and is not built yet. |
| **B0** Bases sheet and protocol | **Approved** | Bases sheet (list, detail, policies, revoke, both add flows, fresh 15-minute key per visit, safety phrase `amber-fox-42`, honest Colab limits); state tests `bases_sheet_flow_policy_join_and_revoke` and `duplicate_keeps_rover_and_view_plan_and_bases_key_resets`; shots `100`–`106`; `documentation/BASES_PROTOCOL.md`. |
| **G0** Colab API spike | **Not met — blocked** | No Google Cloud project, OAuth client or real Colab account is available here. The spike was not run and no Colab code or claim was added. Per ROADMAP §6, G1+ wait for G0. |

## What each gate contains

### R0 — Rovers, Outposts

- `model.rs`: `Rover { id, name, role, model, effort, color_idx }` and `demo_rovers()`:
  Ember (mars-ember, standard), Scout (mars-comet, standard), Fixer (mars-ember, high),
  Scribe (mars-comet, standard).
- `AppState.outpost_rovers` maps each Outpost to its Rover; seeded values:
  c1 Ember, c2 Ember, c3 Scribe, c4 Fixer, c5 Scout, c6 Fixer. New Outposts store the
  picker value (`new_outpost_rover`, default `ember`).
- `Action::SetNewOutpostRover(id)` updates the picker and the composer model.
  `Action::NewChat` loads the Rover's model and effort. `send_composer` applies the Rover's
  model and effort when it creates a new Outpost, so the first reply uses them too.
  `next_chat_id` picks a free id (no collision after a delete).
- Renamed UI copy: sidebar **Outposts**, **New Outpost**, **Search Outposts…**, empty list
  **No Outposts yet / No Outposts match your search**, shortcut sheet, start view option,
  command palette group **Outposts**, title fallback **Outpost**, Rename/Delete Outpost
  dialogs, duplicate/delete/restore toasts, artifact button **Open Outpost**, history
  setting **Keep Outpost history**. **Mission Map** is in the Outpost menu and palette;
  **Bases…** is in the app menu and palette.
- `views/viewpanel.rs::draw_header` draws the Outpost header strip: Rover avatar, name,
  model pill, role, Drones pill, **Mission Map**, **Bases**, **Arrange** (when the preset
  hides the side panel), and the **View set by {Rover} · Undo** chip after a Rover change.

Not in R0 (deferred, listed in ROADMAP R1/V2): Rover tool grants, approval defaults, view
style, per-Rover layout preference. No code pretends these exist.

### D0 — Drones

- `model.rs`: `Drone { id, chat_id, name, brief, model, status, progress }`,
  `DroneStatus { Running, Waiting, Done, Failed, Stopped }`, `demo_drones()`.
- `views/viewpanel.rs` draws a **DRONES** section: one card per Drone with status colour
  and word, name, exact brief and progress. **Stop all** shows while any Drone is active.
- The panel is visible in Workbench, Review and Board. In Chat and Focus the header Drones
  pill is a button with the tooltip "Open the Drone list" that switches to Workbench.
- `Action::StopAllDrones(chat_id)` stops only Running/Waiting Drones of that Outpost.

Checked: `stop_all_drones_stops_active_drones_only`; renders `90`, `92`, `93`, `107`,
`109`, `112` show the list or the pill. Real delegated child sessions are D1 (Wave 2).

### V0 — View tools

- `src/viewplan.rs` (pure logic): `ViewPreset { Chat, Workbench, Review, Board, Focus }`,
  `ViewPlan { version, preset, cards }`, `ViewCard { id, title, origin, data }`,
  `CardOrigin { User, Rover }`, and `CardData` with 9 kinds: `Plan`, `Steps`, `Files`,
  `Preview`, `Checks`, `Table`, `Chart`, `Note`, `Links`.
- Layout policy lives in one place: `ViewPlanState::panel_shown()` (Chat and Focus hide the
  panel; Workbench, Review and Board show it; the panel also collapses when the main area
  is under 980 px) and `ViewPlanState::reading_width()` (the message column stays inside
  the user's Chat width setting; Focus may widen it by up to 120 px, capped at 840 px).
- `validate_plan` enforces: version 1, at most 6 cards, unique ids, plain-text titles of
  1–64 characters (no `<`, `>`, backtick or newline), limits (50 table rows, 6 columns,
  40 chart points, 500 note characters, 12 links, 30 plan items, 120-character plan items,
  120-character table cells), artifact links must exist in host records, and links may
  only target a known artifact or an internal route.
- Rover tools: `rover_set_preset`, `rover_pin`, `rover_unpin`, `rover_open`,
  `prune_missing`, `apply_demo_fit`. User tools: `user_set_preset`, `undo`, `reset`.
  User-pinned cards survive Rover changes; each Rover change is one Undo step; no Rover
  path can turn on the per-Outpost `switch_on`.
- `src/views/viewpanel.rs`: Fit view, preset segmented control, Undo, Reset, Let Rover
  adapt switch, DRONES, CARDS (all 9 kinds with record data where the card is a host-record
  card), provenance pill (`Pinned by you`, `From records`, `Set by <Rover>`), last change.
- Header chip: `View set by {Rover} · Undo` appears after a Rover change, stays clickable,
  and drops to 55% opacity after 6 seconds (render `112`). The Outpost menu has the switch
  (`Let Rover adapt the view` / `Turn off Rover view changes`), **Undo view change**,
  **Reset view**, and a **View changes** row with who, what, when and the log size.
- Settings → Agent & sandbox: `Let Rovers adapt the view` (`rover-adapt-view`, default on)
  sets the switch for Outposts without a saved plan.

Exit check evidence: 14 `viewplan` tests (validator, markup titles, undo, switch, limits,
layout policy, provenance, missing artifacts); state tests `rover_fit_view_then_undo_and_switch_off`
and `duplicate_keeps_rover_and_view_plan_and_bases_key_resets`; renders:

| Preset | Light (1440×900) | Dark (1440×900) |
| --- | --- | --- |
| Chat | `90-outpost-rover-header` | `91-outpost-header-dark` |
| Workbench | `92-view-workbench` | `107-view-workbench-dark` |
| Review | `93-view-review-fit` (after Fit view, toast) and `112-view-chip-quiet` (chip quiet) | `108-view-review-dark` |
| Board | `109-view-board-light` (c1) | `94-view-board-dark` (c2, no Drones) |
| Focus | `95-view-focus` | `110-view-focus-dark` |

Narrow: `111-view-workbench-narrow` renders Workbench at 1100×800; the side panel
collapses and **Arrange** stays in the header.

Known V0 gaps (not exit-check items): the demo Fit view produces Plan, Files, Checks,
Steps, Preview and Note cards; Table, Chart and Links are validated and rendered only if a
plan contains them; user pin/unpin is an API with tests, not a UI control; "Use this layout
as my default for this Rover" is V2 (per-Rover preference). Rover tools are demo functions
on desktop state, not model calls (V1).

### M0 — Mission Map

- `src/mission.rs`: `MapNodeKind { User, Rover, Drone, Tool, Check, Approval, Artifact,
  Answer, Base }` (the enum also keeps `Outpost` and `ModelRoute` for the ROADMAP node
  table; the demo graph does not produce them), `MapStatus { Done, Active, Waiting, Failed,
  Stopped }`, `MapNode`, `MapEdge`, `MissionGraph { steps, nodes, edges }` with
  `view_at(step) -> MissionView`, `MapFilter { All, Drones, Tools, Bases }`, `MapUi`.
- `build_demo_graph` reads only its record inputs. Layers: request and Base, Rover,
  Drones, tools/checks/approval, artifacts, answer. Stable ids (`input`, `rover`, `base`,
  `drone-d1`, `tool-edit-0`, `check-unit`, `artifact-a1`, `answer`, …). A completed task
  shows the answer as Done ("Final reply") even while a helper Drone runs.
- `src/views/mission_map.rs`: Live/Replay pill and step counter, filters, prev/play/next,
  Live button, clickable step track, legend, layered graph with arrowed edges, replay
  reveal, and a detail pane. Selecting a node opens the node inspector. Selecting the
  middle of an edge (or its flow dot) opens the flow inspector: From, To, flow label, step,
  record text, "opens in the Outpost log" note (render `113`). Clicking empty canvas clears
  the selection. Footer: "Built from Outpost records. No external metrics."
- `state.rs`: `OpenMissionMap` stores the graph end as `end` and starts Live at the end;
  `MapStep`, `MapStepBy`, `MapTogglePlay`, `MapSetFilter`, `MapSelect` update state;
  `tick` advances one step every 0.8 s while playing and stops at the end; `CloseOverlay`
  clears the map.
- No Skydive code, service, metric or embedding exists in the tree.

Exit check evidence: 8 `mission` tests, including `replay_snapshot_and_500_node_layout_benchmark`
(step-by-step monotonic `view_at` snapshots from 0 to 11; same-step snapshots equal; last
step equals the full graph) and the 500-node synthetic layout benchmark (two runs equal,
**111 µs** on this machine). `layout_graph` is the shared layout used by the sheet. State
test `mission_map_opens_steps_plays_and_closes`; renders `97` (c1 live, 12 nodes, 15
flows, 11 steps), `98` (replay step 6, dark), `99` (c4 plain Outpost, 4 nodes, 3 steps),
`113` (flow inspector).

Known M0 gaps: the benchmark times layout only, not painting 500 nodes; ROADMAP §4 calls
for aggregation above 200 nodes, which is not built (M2/later). Node and edge text stays
short; there is no search box or zoom/pan in M0.

### B0 — Bases

- `model.rs`: `BaseInfo { id, name, kind, status, detail, os, folder, policy, last_seen,
  version }`, `BaseKind { ThisComputer, RemoteComputer, Colab }`, `BaseStatus { Online,
  Offline, NotConnected }`, `BasePolicy { ReadOnly, ReadWrite, FullApprovals }` with label
  and description, and `demo_bases()`: This computer (online), Studio Mac (offline),
  Colab Base (not connected).
- `views/bases.rs` sheet: list column with kind icon, status dot, name, `Kind · Status`;
  **Add a Base** button; detail pane with name, status pill, summary, 6 facts, three
  policy cards, and a footer per kind (local cannot be revoked; remote has **Revoke
  access**; Colab shows the beta and plan-limit note).
- Add flows: **Choose** (Another computer / Google Colab); **Computer** (4 steps, join
  command in a dark mono box with **Copy**, countdown from `bases_join_at`, safety phrase
  `amber-fox-42`, folder consent text, **Simulate pairing (demo)**, demo note); **Colab**
  (not connected, 3 steps, plan limits 50/200/1000/2000 units, MARS cannot read the plan
  tier, disabled **Connect Google account**).
- `state.rs`: `OpenBases`, `BasesSelect`, `BasesAddMode`, `BasesDemoJoin` (marks Studio
  Mac online with "demo" text), `BasesRevoke` (local is refused; others become Not
  connected), `BasesSetPolicy`. Every visit to the Computer step starts a fresh 15-minute
  key (`bases_join_at = Some(now)`); pairing and closing the sheet clear it.
- Settings gets a 10th tab **Bases** with a short description, the three Bases and an
  **Open Bases** button.
- `documentation/BASES_PROTOCOL.md` (B0, 459 lines): scope and honest not-built list,
  pairing flow with the join line, 160-bit one-time key (15 minutes per ROADMAP §5), host
  pin checked before the secret, safety phrase checked on both screens, per-folder
  consent, two principals and key storage, TLS 1.3 direct transport then relay with
  end-to-end encryption and bucketed metadata, policies and Execute approvals, 18 message
  types, 10-row threat model, revocation, B1–B5 phases with exit checks, and Colab G0–G2
  notes.
- No worker, no network code, no key storage and no Google sign-in exist in this wave.

Exit check evidence: state tests `bases_sheet_flow_policy_join_and_revoke` and
`duplicate_keeps_rover_and_view_plan_and_bases_key_resets`; renders `100`–`106` reviewed
(join command readable in the code box; Colab limits shown honestly).

Known B0 limits: "Simulate pairing (demo)" connects nothing; the worker, key exchange and
real pairing are B1 (Wave 2).

## Problems found during gate review and fixed

First pass (before the first merge):

| Problem | Fix |
| --- | --- |
| `apply_demo_fit` gave an Outpost without a task a preview card from another Outpost's artifact (`a1`). | The `a1` fallback applies only when the Outpost has a task. |
| Mission Map showed the Answer as Active ("In progress") at Live for a completed task with a helper Drone running. | Completed tasks close the Answer as Done ("Final reply"). |
| Bases join command was invisible in the dark code box. | Command text uses the syntax text colour on the dark fill; render `103`. |
| D0 asked for a Drones list and Stop all; only a header count existed. | Added DRONES section, Stop all, and the header pill entry. |
| New Outpost effort was reset to the global default at first send. | `send_composer` applies the chosen Rover's model and effort for a new Outpost. |
| Safety phrase and key lifetime differed from ROADMAP §5. | Both UI and protocol doc use `amber-fox-42` and 15 minutes. |

Second pass (after the audit of the first merge):

| Problem | Fix |
| --- | --- |
| Presets did not change the layout: Focus and Chat still showed the panel; Focus did not widen the column. | `panel_shown()` and `reading_width()` are the single layout rule; Chat/Focus hide the panel; Focus widens up to 840 px; panel collapses under 980 px main width; renders `95`, `90`, `110`, `111`. |
| V0 header chip and Outpost-menu view controls were missing. | Added `View set by {Rover} · Undo` chip (quiets after 6 s) and menu rows: switch, Undo view change, Reset view, View changes log line; renders `112`. |
| Bases join-key countdown kept the first key after closing or pairing; `BasesStartJoin` was dead. | Every Computer step visit sets `Some(now)`; pairing and closing clear it; action removed; new state test. |
| Duplicating an Outpost lost its Rover and view plan; new ids could collide after a delete. | Copy copies both maps; `next_chat_id()` skips used ids; toast says "Outpost duplicated". |
| Settings toggle id was `rover-view` while docs said `rover-adapt-view`. | Code uses `rover-adapt-view`. |
| Gate log claimed the validator rejects markup titles when it did not. | Validator rejects `<`, `>`, backtick and newlines in titles; new test. |
| Mission Map had no flow inspector; no replay snapshot test or 500-node benchmark. | Edges are clickable with a flow detail pane (`113`); replay snapshot test and synthetic 500-node layout benchmark (111 µs). |
| Unused `Rover` fields (`tagline`, `can_write`, `can_execute`) implied enforced limits that did not exist. | Fields removed; README and gate log no longer claim them. |
| Several dialogs and toasts still said "chat". | Renamed to Outpost in rename/delete/duplicate/delete-all dialogs, toasts, artifact button, empty-view text and history setting. |
| Gate log listed ROADMAP exit checks as "shots and state tests" for V0 and M0. | Exit checks are copied verbatim from ROADMAP §3–§4 and each item is evidenced above. |
| Only one or two presets had light/dark renders; no narrow render. | Added `107`–`113`; every preset now has a light and a dark render plus the 1100×800 narrow shot (74 renders total). |

## Not met, not built, or not verified

- **G0 (Colab spike): not met — blocked.** Needs a Google Cloud project with the Colab
  API enabled, an OAuth client and a real account with an AI plan. Not attempted.
- **Wave 2–4 phases: not started.** X0–X2 (desktop↔host bridge), R1, D1, V1, M1, B1–B5,
  G1–G4. They need a live host, worker or Google credentials.
- **Windowed desktop binary:** `cargo check --bin mars-desktop` passes, but the window was
  not launched here. Visual checks use `mars-desktop-shots` only.
- **Real input:** clicks, hovers, drags, scrolling and keyboard shortcuts were not driven
  by a pointer or keyboard in a live window. Hit areas and z-order need one manual pass on
  a machine with a display.
- **Network security:** the protocol doc is a design and threat model. No cryptography,
  TLS, relay or key storage has been implemented or tested.
- **Sidebar Bases section and Run on picker:** ROADMAP §5 lists these under Bases UI, but
  they depend on real Bases and parallel Bases; deferred to B4. In Wave 1 Bases are
  reachable from the Outpost header, the app menu, Settings → Bases and the palette.
- **Accessibility:** focus rings and labels come from the shared widgets, but no screen
  reader pass was run. The "announce a view change once" item is not implemented.

## Entry criteria for Wave 2

1. A local host bridge can be started, so X0 (`workbench.describe`, read methods) can be
   built against real data.
2. A Google Cloud project and test Google account are provided so G0 can run before any
   G1 work starts.
3. B1 starts with two local processes on one network; no relay and no Colab dependency.
4. A machine with a display is used for one manual pass over the new sheets, the View
   panel controls, the header chip and the Mission Map hit targets.
