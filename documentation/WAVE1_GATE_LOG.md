# Wave 1 gate log

Checked 1 January 2027. This file records how Wave 1 of [ROADMAP.md](ROADMAP.md) was
checked and which gates were approved. It also lists what was **not** built and which gates
are blocked.

## Scope of Wave 1

From ROADMAP §7, Wave 1 ("Names and windows") contains:

| Phase | Scope | Wave 1 exit check (from ROADMAP) |
| --- | --- | --- |
| R0 | Rust desktop: Rover model, Rover picker on New Outpost, Outpost header shows its Rover, demo Rovers. | Shots and state tests; a new Outpost starts with its Rover's defaults. |
| D0 | Rust desktop: Drones list in the Outpost and in the board preset; Stop all (demo). | Shots and state tests. |
| V0 | View tools: presets, cards, undo, switch. | Shots and state tests. |
| M0 | Mission Map: demo graph, replay. | Shots and state tests. |
| B0 | Bases settings and Add-a-Base flow on demo data; protocol + threat-model doc. | Shots and state tests; protocol doc reviewed. |
| G0 | Colab API command-line spike beside the rest. | Works from a Google Cloud project on a normal AI-plan account; allowlist and quota needs known. **Blocked: no Google Cloud project or Google account is available here.** |

The Wave 1 names are: **Rover** (bot), **Outpost** (top-level session, formerly chat),
**Drone** (sub-session), **Base** (computer or Colab GPU), **Mission Map**.

## How the gates were checked

1. Library unit tests: `cargo test --no-default-features --lib` (69 tests, 0 failed).
2. Library check: `cargo check --no-default-features --lib` (0 errors).
3. Windowed binary check: `cargo check --bin mars-desktop` (0 errors).
4. Headless renders: `cargo build --no-default-features --bin mars-desktop-shots` and
   `./target/debug/mars-desktop-shots` produced 67 PNG files at 1440×900 through the real
   UI code (`egui_cpu`), including 17 new Wave 1 scenarios (`90-…` to `106-…`).
5. Visual review of the new renders: Outpost header (light and dark), Workbench, Review
   (Fit view), Board (dark), Focus, Undo toast, Mission Map (live, replay dark, plain
   Outpost), Bases (list, Studio Mac, Colab Base, Add computer, Add Colab, dark) and
   Settings → Bases.
6. Document review of `documentation/BASES_PROTOCOL.md` against ROADMAP §5 and §6.

Limits of this check: the windowed eframe app was not run (no display or GL in this
environment), so pointer and keyboard input were not driven by a real user. UI controls
are exercised through their `Action` paths in the state tests and through the headless
renders of those states. Network, worker, Colab and installer behaviour was not tested
because that code does not exist in this wave.

## Gate decisions

| Gate | Decision | Main evidence |
| --- | --- | --- |
| **R0** Rovers and Outpost naming | **Approved** | Rover model and 4 demo Rovers; home Rover picker; Outpost header; New Outpost naming; state tests `rover_picker_sets_defaults_for_a_new_outpost`; shots `01-home-light`, `90`, `91`. |
| **D0** Drones list and Stop all | **Approved** | Drones section in the Outpost side panel (status, exact brief, progress); Stop all button while a Drone is active; `stop_all_drones_stops_active_drones_only`; shots `90`, `92`, `94`. |
| **V0** View tools | **Approved** | `src/viewplan.rs` (validate, limits, Rover tools, provenance, one-step undo, reset, per-Outpost switch, demo fit); 12 `viewplan` tests; 5 preset renders `92`–`96`; panel never invents record data. |
| **M0** Mission Map | **Approved** | `src/mission.rs` graph builder from Outpost records only; 7 `mission` tests; native sheet with live/replay, step track, filters, node detail, no external metrics; state test `mission_map_opens_steps_plays_and_closes`; shots `97`–`99`. |
| **B0** Bases sheet and protocol | **Approved** | Bases sheet with list, detail, facts, policies, revoke, two add flows, 15-minute countdown, safety phrase `amber-fox-42`, honest Colab limits; state test `bases_sheet_flow_policy_join_and_revoke`; shots `100`–`106`; `documentation/BASES_PROTOCOL.md` (B0 design, threat model, B1–B5 plan). |
| **G0** Colab API spike | **Not met — blocked** | No Google Cloud project, OAuth client or real Colab account is available in this environment. The spike was not run. No Colab code or claim was added. Per ROADMAP §6, G1+ wait for G0. |

## What each gate contains

### R0 — Rovers, Outposts

- `model.rs`: `Rover { id, name, role, tagline, model, effort, color_idx, can_write, can_execute }`
  and `demo_rovers()`: Ember (mars-ember, standard), Scout (mars-comet, standard, read
  only), Fixer (mars-ember, high), Scribe (mars-comet, standard, no execute).
- `AppState.outpost_rovers` maps each Outpost to its Rover; seeded values:
  c1 Ember, c2 Ember, c3 Scribe, c4 Fixer, c5 Scout, c6 Fixer. Outposts created in this
  session store the picker value (`new_outpost_rover`, default `ember`).
- `Action::SetNewOutpostRover(id)` updates the picker and the composer model.
  `Action::NewChat` loads the Rover's model and effort. `send_composer` applies the Rover's
  model and effort when it creates a new Outpost, so the first reply uses them too.
- Renamed UI copy: sidebar item **Outposts**, button **New Outpost**, search field
  **Search Outposts…**, empty list **No Outposts yet / No Outposts match your search**,
  shortcut sheet, start view option, command palette group **Outposts**, title fallback
  **Outpost**. **Mission Map** is added to the Outpost menu and the command palette;
  **Bases…** is added to the app menu and the palette.
- `views/viewpanel.rs::draw_header` draws the Outpost header strip: Rover avatar, name,
  model pill, role, Drones count, **Mission Map**, **Bases**, and **Arrange** while the
  plain Chat layout hides the side panel.

Checked items: `rover_picker_sets_defaults_for_a_new_outpost` passes; shots `90` (light)
and `91` (dark) show the header with Ember and "1 of 2 running".

Known limit: Rover configuration lives in desktop demo state, not in host state. Host
config `mars.rovers/v1` is R1 (Wave 2).

### D0 — Drones

- `model.rs`: `Drone { id, chat_id, name, brief, model, status, progress }`,
  `DroneStatus { Running, Waiting, Done, Failed, Stopped }`, `demo_drones()`.
- `views/viewpanel.rs` draws a **DRONES** section: one card per Drone with status colour
  and word, name, exact brief text and progress line. A **Stop all** button shows while
  any Drone is active.
- `Action::StopAllDrones(chat_id)` stops only Running/Waiting Drones of that Outpost and
  leaves Done/Failed/Stopped Drones unchanged. It cannot restart a stopped Drone.
- The side panel shows whenever the Outpost has Drones, so the list is visible in the
  plain Outpost and in the Board preset.

Checked items: `stop_all_drones_stops_active_drones_only` passes; shots `90` (Ember
Outpost with Tests helper Done and Docs helper Running) and `94` (Board, dark) show the
list.

Known limit: Drones are demo records. Real delegated child sessions are D1 (Wave 2).

### V0 — View tools

- `src/viewplan.rs` is pure logic with serde types: `ViewPreset { Chat, Workbench, Review,
  Board, Focus }`, `ViewPlan { version, preset, cards }`, `ViewCard { id, title, origin,
  data }`, `CardOrigin { User, Rover }`, and `CardData` with 9 kinds: `Plan`, `Steps`,
  `Files`, `Preview`, `Checks`, `Table`, `Chart`, `Note`, `Links`.
- `validate_plan` enforces: version 1, card count 1..=6 (or 0 for an empty plan), unique
  ids, allowed titles (no HTML/code), limits (50 table rows, 6 columns, 40 chart points,
  500 note characters, 12 links, 30 plan items), artifact links must exist in host
  records, and record-only cards take no free text.
- Rover tools: `rover_set_preset`, `rover_pin`, `rover_unpin`, `rover_open`,
  `prune_missing`, `apply_demo_fit`. User tools: `user_set_preset`, `undo`, `reset`.
  User-pinned cards are kept by Rover changes; a change by a Rover is one Undo step; the
  per-Outpost `switch_on` cannot be turned on by a Rover path.
- `src/views/viewpanel.rs` draws the panel: Fit view, 5-preset segmented control, Undo,
  Reset, Let Rover adapt switch, DRONES, CARDS (all 9 kinds with real record data where
  the card is a host-record card), provenance pill (`Pinned by you`, `From records`,
  `Set by <Rover>`), and the last change line.
- Settings → Agent & sandbox adds `Let Rovers adapt the view` (`rover_adapt_view`, default
  on). It sets the default switch for Outposts without a saved plan.
- Header **Arrange** button opens the panel from the plain Chat layout; the artifact pane
  keeps priority over the View panel when both would open.

Checked items: 12 `viewplan` tests pass; state test `rover_fit_view_then_undo_and_switch_off`
passes; shots `92` (Workbench), `93` (Review after Fit view), `94` (Board, dark), `95`
(Focus, panel still reachable to switch back), `96` (Undo toast, back to Workbench).

Known limit: Rover tool calls are demo functions on desktop state, not model tool calls.
The host contract and real tools are V1 (Wave 2).

### M0 — Mission Map

- `src/mission.rs`: `MapNodeKind { User, Rover, Drone, Tool, Check, Approval, Artifact,
  Answer, Base }`, `MapStatus { Done, Active, Waiting, Failed, Stopped }`, `MapNode`,
  `MapEdge`, `MissionGraph { steps, nodes, edges }`, `MapFilter { All, Drones, Tools,
  Bases }`, `MapUi { chat_id, step, end, live, playing, filter, selected, last_tick }`.
- `build_demo_graph(chat, task, drones, rover, artifacts)` reads only the records it is
  given. Layers run left to right: request and Base, Rover, Drones, tools/checks/approval,
  artifacts, answer. Node ids are stable (`input`, `rover`, `base`, `drone-d1`,
  `tool-edit-0`, `check-unit`, `artifact-a1`, `answer`, …). A completed task shows the
  answer as Done ("Final reply") even when a helper Drone is still running.
- `src/views/mission_map.rs` draws the modal sheet: Live/Replay pill and step counter,
  filter control, prev/play-pause/next, Live button, clickable step track with ticks,
  status legend, layered graph with arrowed edges, selected ring, replay reveal (nodes and
  edges born after the current step are hidden), and a detail pane with incoming and
  outgoing flow labels. Clicking empty canvas clears the selection. Footer: "Built from
  Outpost records. No external metrics."
- `state.rs`: `OpenMissionMap` stores the graph end as `end` and starts Live at the end.
  `MapStep`, `MapStepBy`, `MapTogglePlay`, `MapSetFilter`, `MapSelect` update the state.
  `tick` advances one step every 0.8 s while playing and stops at the end. `CloseOverlay`
  clears the map and closes the sheet.
- No Skydive code, service, metric or embedding exists in the tree.

Checked items: 7 `mission` tests pass (determinism, ids, edges, DAG, reachability, c1
rich graph, plain Outpost, pending/failed/stopped states, filter list); state test
`mission_map_opens_steps_plays_and_closes` passes; shots `97` (c1 live, 12 nodes, step
11 of 11, selected Tests helper), `98` (c1 replay step 6, dark, selected Edit parse.ts),
`99` (c4 plain Outpost, 4 nodes, 3 steps).

Known limit: the graph is a projection of demo records. The live projection from host
events is M1 (Wave 2).

### B0 — Bases

- `model.rs`: `BaseInfo { id, name, kind, status, detail, os, folder, policy, last_seen,
  version }`, `BaseKind { ThisComputer, RemoteComputer, Colab }`, `BaseStatus { Online,
  Offline, NotConnected }`, `BasePolicy { ReadOnly, ReadWrite, FullApprovals }` with label
  and description, and `demo_bases()`: This computer (online), Studio Mac (offline),
  Colab Base (not connected).
- `views/bases.rs` draws the Bases sheet: list column with kind icon, status dot, name and
  `Kind · Status`; **Add a Base** button; detail pane with name, status pill, summary,
  6 facts, three policy cards, and the footer action per kind (local cannot be revoked;
  remote has **Revoke access**; Colab shows the beta and plan-limit note).
- Add flows: **Choose** (Another computer / Google Colab); **Computer** (4 steps, join
  command in a dark mono box with **Copy**, 15-minute countdown from `bases_join_at`, safety
  phrase `amber-fox-42`, folder consent text, **Simulate pairing (demo)**, honest demo
  note); **Colab** (not connected, 3 steps, plan limits 50/200/1000/2000 units, MARS
  cannot read the plan tier, disabled **Connect Google account** until a later wave).
- `state.rs`: `OpenBases`, `BasesSelect`, `BasesAddMode`, `BasesStartJoin`,
  `BasesDemoJoin` (marks Studio Mac online with "demo" text), `BasesRevoke` (local is
  refused; others become Not connected), `BasesSetPolicy`. `CloseOverlay` clears
  `bases_add`.
- Settings gets a 10th tab **Bases** with a short description, the three Bases and an
  **Open Bases** button.
- `documentation/BASES_PROTOCOL.md` (B0): scope and honest not-built list, pairing flow
  with the join line, 160-bit one-time key (15 minutes per ROADMAP §5), host pin checked
  before the secret, safety phrase checked on both screens, per-folder consent, two
  principals and key storage, TLS 1.3 direct transport then relay with end-to-end
  encryption and bucketed metadata, policies and Execute approvals, 18 message types,
  10-row threat model, revocation, B1–B5 phases with exit checks, and Colab G0–G2 notes.
- No worker, no network code, no key storage and no Google sign-in exist in this wave.

Checked items: `bases_sheet_flow_policy_join_and_revoke` passes; 7 renders `100`–`106`
reviewed (join command text is readable in the code box; Colab limits shown honestly).

Known limits: "Simulate pairing (demo)" does not connect anything; the worker, join key
exchange and real pairing are B1 (Wave 2).

## Problems found during the gate review and fixed

| Problem | Fix |
| --- | --- |
| `apply_demo_fit` gave an Outpost without a task a preview card from another Outpost's artifact (`a1`). | The `a1` fallback now applies only when the Outpost has a task. Test `demo_fit_for_a_chat_without_a_task_and_a_chat_without_artifacts` passes. |
| Mission Map showed the Answer node as Active ("In progress") at Live for a completed task when a helper Drone was still running. | Completed tasks now close the Answer as Done ("Final reply"). Mission test updated to this rule. |
| Bases join command was invisible in the dark code box (dark text on dark fill). | Command text uses the syntax text colour on the dark background; render `103` shows the full command. |
| D0 exit check asked for a Drones list in the Outpost and Board preset plus Stop all; only a header count existed. | Added the DRONES section with brief, progress and status, plus Stop all; the panel opens when an Outpost has Drones. |
| New Outpost effort was reset to the global default when the first message created the Outpost. | `send_composer` now applies the chosen Rover's model and effort for a new Outpost. |
| Safety phrase and join-key lifetime in UI and protocol doc differed from ROADMAP §5. | Both now use `amber-fox-42` and 15 minutes, matching ROADMAP §5. |

## Not met, not built, or not verified

- **G0 (Colab spike): not met — blocked.** Needs a Google Cloud project with the Colab
  API enabled, an OAuth client and a real account with an AI plan. Not attempted.
- **Wave 2–4 phases: not started.** X0–X2 (desktop↔host bridge), R1, D1, V1, M1, B1–B5,
  G1–G4. They need a live host, worker or Google credentials. No stubs claim to do this
  work.
- **Windowed desktop binary:** `cargo check --bin mars-desktop` passes, but the window was
  not launched here. Visual checks use `mars-desktop-shots` only.
- **Real input:** clicks, hovers, drags, scrolling and keyboard shortcuts were not driven
  by a pointer or keyboard in a live window. Hit areas and z-order should be checked once
  on a machine with a display.
- **Network security:** the protocol doc is a design and threat model. No cryptography,
  TLS, relay or key storage has been implemented or tested.
- **Sidebar Bases section and Run on picker:** ROADMAP §5 lists these under Bases UI, but
  they depend on real Bases and parallel Bases; they are deferred to B4. In Wave 1 Bases
  are reachable from the Outpost header, the app menu, Settings → Bases and the command
  palette.

## Entry criteria for Wave 2

1. A local host bridge can be started, so X0 (`workbench.describe`, read methods) can be
   built against real data.
2. A Google Cloud project and test Google account are provided so G0 can run before any
   G1 work starts.
3. B1 starts with two local processes on one network; no relay and no Colab dependency.
4. A machine with a display is used for one manual pass over the new sheets, the View
   panel controls and the Outpost header hit areas.
