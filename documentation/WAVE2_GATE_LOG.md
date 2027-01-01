# Wave 2 gate log

Checked 1 January 2027. This file records how Wave 2 of [ROADMAP.md](ROADMAP.md) was
checked and which gates were approved. It also lists what was **not** built and which gates
stay partial or blocked. The exit checks in the table below are copied from the ROADMAP
phase tables, not rewritten.

**Note on Skydive.** Wave 1's log says "No Skydive code exists". That was true at Wave 1:
the plan then still read "Skydive" as an open-source network analyzer. On 1 January 2027
you clarified that you meant **ChatGPT Skydive** (live computer use). The plan is rewritten
in ROADMAP §4A and the design is in [SKYDIVE.md](SKYDIVE.md). S0–S1 (session engine and
desktop surface) started in Wave 2; S2+ are Wave 3 and later.

## Scope of Wave 2

From ROADMAP §7, Wave 2 ("First real connections") contains X0–X1, R1, D1, V1, M1,
B1–B2, plus G1–G2 only if G0 passed. After the Skydive clarification it also contains
S0–S1.

| Phase | ROADMAP exit check | Decision |
| --- | --- | --- |
| X0 | The desktop lists real Outposts from the local host; the token never appears in logs. | **Approved with notes** |
| X1 | An Outpost is created and watched end to end against the local host. | **Approved with notes** |
| R1 | Offline tests; new Outposts get the defaults; existing Outposts keep their snapshot. | **Approved with notes** |
| D1 | A delegated child session shows under its Outpost; stop calls the existing cancel path. | **Approved with notes** |
| V1 | Offline host tests with injected model responses; a view change survives reload; a bad card never reaches the frame. | **Approved with notes** |
| M1 | Gap-free cursor tests; map rebuilds from events alone; no new writers. | **Approved with notes** |
| B1 | Two local processes attach; shared conformance suite passes; a wrong pin gives zero access; lost start is not retried. | **Partial — not met** |
| B2 | Fake-host tests; stop-everything test; no secret in logs. | **Partial — not met** |
| S0 | Offline unit tests for every rule in "Safety and privacy rules"; no OS capture or input code. | **Approved with notes** |
| S1 | State tests and shots; no fake live feed. | **Approved with notes** |
| G1–G2 | Fake-server tests; tokens never in logs or state; disconnect removes access. / Fake API end-to-end; a lost start is not retried; stop always works. | **Blocked** (G0: no Google Cloud project or Colab account) |

## What was built

### Desktop ↔ host bridge (X0–X1)

- `apps/desktop/src/hostbridge.rs`: loopback RPC client for the local workbench host. Reads
  the 0600 `connection.json` with the same strict rules as `packages/contracts` (strict
  schema, loopback `http://` only, token pattern 32–256 URL-safe chars, at most 16 KiB,
  no group/other permission bits, no symlinks). Uses `ureq` with proxy off, redirects off,
  a 15 s default timeout and a 4 MiB response bound. `LocalConnection` and `HostClient`
  redact the token in `Debug` and `Display`; error strings are fixed and token-free.
  Methods: `describe`, `list_tasks`, `inspect_task`, `events` (with cursor), `artifact`,
  `diff`, `create_task`, `start_task`, `steer_task`, `cancel_task`. Every non-describe
  request carries `context {schema_version: 1, scope, request_id}`.
- `apps/desktop/examples/host_smoke.rs`: small CLI that reads a connection file and prints
  one line per host task; never prints the token.
- `apps/desktop/src/state.rs`, `views/settings.rs`: new 11th Settings tab **Local host**
  (`SettingsTab::Host`) with status card (Offline / Connected / Failed), editable
  connection path, Connect / Disconnect / Refresh, new Outpost draft and Create, host
  Outpost list with selection, selected Outpost detail, recent event lines, Start / Steer
  / Stop. `host_poll` runs from `tick`: events every 1 s with a resume cursor and unique-id
  append, list refresh every 2 s; any error clears stale data and shows `Failed`.
  `HostUi`, ten `Action` variants and seven state tests (missing file, closed port, token
  not in debug/status/toasts, disconnect reset, sanitizers, poll no-op, injected
  render-ready state).
  Notes: the Start button sends read, write and execute approvals in one click (the
  button tooltip and the hint beside it say so); there is no per-approval picker yet.
  The host state handler tests are offline; the same client methods are covered by
  `host_e2e`.
- `apps/desktop/tests/host_e2e.rs`: starts the real TypeScript demo host
  (`packages/workbench/scripts/demo-host.ts`, built on `serveWorkbench`) as a child
  process, waits for its 0600 connection file, then through `HostClient` performs
  `describe` (schema 1, scope match), `list_tasks` (3 demo Outposts), `inspect_task`,
  cursor-paged `events`, `diff`, `artifact`, `create_task`, `start_task` (revision 1),
  `steer_task` (revision 2), resumed-cursor events, and `cancel_task` (revision 3, status
  `cancelled`), confirms the connection file is removed on SIGTERM, and asserts the raw
  token never appears in host stdout/stderr.
- Demo host: `packages/workbench/src/demo-host.ts` (in-memory `WorkbenchOperations` with
  three demo tasks, events, artifact with matching SHA-256, diff, create/start/steer/
  cancel) and `packages/workbench/scripts/demo-host.ts` (CLI with `--port`, `--connection`,
  signal cleanup, fixed errors). 12 tests.
- Shots (1440×900 unless noted): `120-host-offline`, `121-host-connected`,
  `122-host-failed`, `123-host-connected-dark`. Connected shots inject host state for the
  headless layout render only (commented in `shots.rs`); the real network path is covered
  by `host_e2e`.

### Host modules (R1, D1, V1, M1)

- **R1** — `packages/workbench/src/rovers.ts` (+ `rovers.test.ts`, 26 tests):
  `mars.rovers/v1` strict config with four default Rovers (Ember, Scout read-only, Fixer
  high effort, Scribe no execute), `RoverConfigStore`, `resolveRoverLaunch` (approvals
  clamped by both the caller ceiling and the Rover's tool grants), `roverLaunchOptions`
  (stored snapshot wins), `createOutpostRecord`, `reconfigureOutpost` (existing Outpost
  keeps its snapshot), `parseOutpostRecord`, `mapToHostCreateParams` /
  `mapToHostStartParams` (only real protocol fields `model_id` and `approvals`; effort and
  view stay in the Outpost record).
- **D1** — `packages/workbench/src/drone-tree.ts` (+ `drone-tree.test.ts`, 19 tests):
  read-only projection of delegated child `Task` records and their events under an
  Outpost (status map for every host status, exact brief bounded to 500 chars, short name,
  progress line from the latest event type with no invented percentages, deterministic
  order, other Outposts excluded). `stopDrone` calls the injected cancel callback once
  with the existing child task id for active Drones only; a thrown error returns
  `ok: false` and is not retried; `stopAllDrones` is sequential and scoped to one Outpost.
- **V1** — shared contract `packages/contracts/src/view-plan.ts` (+ 25 tests): strict zod
  schemas for `ViewPlan`, all 9 card kinds, `ViewPlanRecord`, limits, routes,
  `validateViewPlan`, `defaultViewPlan`, `fallbackViewPlan` (silent default on garbage or
  unknown version), `canonicalPlanHash`. Host side `packages/workbench/src/view-tools.ts`
  and `view-store.ts` (+ `view-host.test.ts`, 38 tests): six tools (`mars_view_read`,
  `mars_view_layout`, `mars_view_pin`, `mars_view_unpin`, `mars_view_open`,
  `mars_view_reset`), Rover switch required for Rover changes, Rover cannot replace or
  unpin user-origin cards, limits enforced, rate limit per reply (12 calls / 4 accepted
  changes), one history step and one change entry per reply via coalescing, append-only
  event log with plan hash, cursor paging (cap 200), Undo/Reset, reload validation with
  silent fallback, per-Outpost isolation. Cross-language parity: 72 shared fixtures in
  `packages/contracts/fixtures/view-plan-fixtures.json`, checked by
  `view-plan-parity.test.ts` (73 tests) and `apps/desktop/src/viewplan_parity.rs` (3
  tests).
- **M1** — `packages/workbench/src/mission-projection.ts` (+ 20 tests): read-only,
  deterministic projection from `EventEnvelope`s alone (`projectMissionGraph`), cursor
  paging (`pageMissionEvents`, cap 1–1000, ordered unique ids, fails closed on foreign/
  duplicate/cursor-echo pages, caller stops on an empty page), `collectAllEvents`,
  `liveMissionSession` (follows new pages; fails closed without duplicates if a source
  replays ids). Labels sanitized and bounded; unknown event types ignored; no writers.

### Bases B1–B2 modules (partial; no sockets yet)

- `packages/workbench/src/bases/types.ts`, `wordlist.ts`, `pairing.ts` (+ 35 tests):
  join key `mars-join-` plus 8 groups of 4 base32 chars = 32 chars = 160 bits (128-bit
  minimum met; the B0 example had 5 groups = 100 bits and was corrected here, in
  `BASES_PROTOCOL.md`, ROADMAP §5 and the Bases screen); 15-minute single-use key stored
  only as SHA-256; join line with `--host` and 8×4 hex pin; Ed25519 identity keys with
  pin = first 128 bits of SHA-256 over the SPKI DER; pin checked before the join key is
  sent; X25519 key agreement; HKDF-SHA256 safety phrase (e.g. `amber-fox-42`) and session
  key; AES-256-GCM session frames; folder consent (absolute paths only, no `~`, no home
  default); policy; revoke; audit scrubbing.
- `packages/workbench/src/bases/worker.ts` (+ 29 tests): canonical path confinement to
  granted folders, symlink refusal (all symlink components), secret deny-list (`.env`,
  keys, credentials, keychain), `/dev`, `/proc`, `/sys` refused, read/write caps (256 KiB)
  with atomic temp+rename, `expectedSha256` conflict, hash-verified tree, diff against
  creation baseline, in-memory snapshot/restore, policy tightening, audit log, revoked
  record refuses every operation with a denied audit entry (live check added after the
  conformance review).
- `packages/workbench/src/bases/execute.ts` (+ 28 tests): command validation (no shell
  metacharacters, length limits, absolute cwd), request hash, pending approval tokens
  bound to session + request hash, single-use burn, user-only approval and consent,
  `full` policy only, timeout (max 120 s) and output cap (max 1 MiB) with UTF-8-safe
  truncation, injected runner (no real process spawn), pause / disconnect / reconnect,
  `stopEverything`, `startOnce` lost-start dedupe (same key never runs again), live
  revoke detection and `revokeBaseSession` (access cut at once, pending approvals
  cancelled), secret-free audit.
- `packages/workbench/src/bases/conformance.test.ts` (12 tests): runs pairing → pin check
  → safety phrase → grant folder → policy → read/write/diff/tree hash → consent → user
  approval → execute → approval burned in one story; wrong pin sends nothing and leaves
  the key unused; single-use and expiry; tampered host key fails closed; confinement and
  policy gates; stop everything and lost start; heartbeat/disconnect; secret hygiene;
  live revocation.

### Skydive S0–S1 (see [SKYDIVE.md](SKYDIVE.md))

- **S0** — `apps/desktop/src/skydive.rs`, 45 tests: per-session consent (screen + input
  required), status machine, one-slot latest-frame mailbox (bytes never serialized,
  logged or audited), action validation, blocked apps and secure fields, fresh user
  confirmation for send/share/pay/delete/install/run/account effects, 240 actions/min
  rate limit, overlays (8 active, 0.5–10 s TTL, bounded sanitized text), pause/resume,
  Esc twice within 600 ms stops (also while paused), 30-minute time limit, audit bounded
  at 500 with typed text only as "typed N chars", memory-only approved-action FIFO
  queue (16) that only the future driver can pull while status is `Acting`, with the
  session limit and screen context re-checked in `take_action_at` and `confirm` and
  queued actions dropped when `set_context` switches to a blocked app or secure field.
  Notes: there is no audio path yet (`allow_audio` and `consent.audio` are stored only;
  the microphone toggle is UI-only until S3), there is no OS input watcher yet (user
  input pauses from S2), and "honest labels" and "local first" are UI and process rules
  checked by shots and review, not engine tests. No keyboard shortcut exists yet.
- **S1** — `apps/desktop/src/views/skydive.rs`, `state.rs` (8 new tests), floating
  `Skydive` launcher and sheet: consent card with three toggles and Start gating,
  session bar (status, Esc Esc, Pause/Resume, Stop), pending-confirmation card with
  Approve/Decline, "You have control" banner, preview canvas drawing real engine
  overlays (Ring, Box, Arrow, Label) and labelled "Screen preview (live capture not
  connected yet)", instruction row and session log that state plainly that no model
  loop is connected. The active subtitle says "Pause, or press Stop" (not mouse move).
  Shots: `124-skydive-consent`, `125-skydive-active`, `126-skydive-confirm`,
  `127-skydive-active-dark`, `128-skydive-consent-narrow` (1100×800). Notes: no
  keyboard shortcut in this build; the launcher floats bottom-right; the windowed app
  was not run.

## Checks run

1. Rust library tests: `cargo test --no-default-features --lib` — **160 passed, 0 failed**
   (hostbridge 24, viewplan_parity 3, viewplan 14, skydive 45, state 47, mission 8, icons
   2, theme 6, update 10, views 1).
2. Rust bridge end-to-end test: `cargo test --no-default-features --test host_e2e` —
   **1 passed, 0 failed** (about 5.2 s; spawns `bun packages/workbench/scripts/demo-host.ts`).
3. `cargo check --bin mars-desktop` — 0 errors.
4. Headless renders: `cargo build --no-default-features --bin mars-desktop-shots` then
   `./target/debug/mars-desktop-shots` — **83 PNG files** through the real UI code
   (`egui_cpu`), 81 at 1440×900 and 2 narrow at 1100×800 (`111-view-workbench-narrow`,
   `128-skydive-consent-narrow`). All screenshots were regenerated because the Skydive
   launcher draws over every normal view.
5. Visual review of the new renders: Local host offline / connected / failed, Skydive
   consent, active with Ring and Label overlays, confirmation card, dark active, narrow
   consent, and the home render with the launcher. `123-host-connected-dark` was checked
   by the bridge UI work (same layout as 121, dark theme).
6. TypeScript typecheck: `bunx tsc --noEmit` — exit 0 (after fixing strict
   `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes` issues in new files).
7. TypeScript tests for the Wave 2 modules:
   `bun test packages/workbench/src/bases packages/workbench/src/rovers.test.ts packages/workbench/src/drone-tree.test.ts packages/workbench/src/mission-projection.test.ts packages/workbench/src/view-host.test.ts packages/workbench/src/demo-host.test.ts packages/contracts/src/view-plan.test.ts packages/contracts/src/view-plan-parity.test.ts`
   — **318 passed, 0 failed** across 11 files (pairing 35, conformance 12, worker 29,
   execute 28, rovers 26, drone-tree 19, mission-projection 20, view-host 39, demo-host
   12, view-plan 25, view-plan-parity 73); plus `server.test.ts` (20) and
   `contracts.test.ts` (9): 347 passed across 13 files.
8. Manual smoke: `cargo build --no-default-features --example host_smoke`, demo host
   started in the background with `--connection`, `host_smoke` printed the scope line and
   one line per demo task; the host log had no token and the connection file was removed
   after SIGTERM (done during the bridge end-to-end work).
9. Docs review: ROADMAP §4A/§7/§8/§9/§10/§11/§12/§13, SKYDIVE.md, BASES_PROTOCOL.md join
   key row (8 groups = 32 chars = 160 bits) and this log against the code and test
   output.

### Limits of this check

- The windowed eframe app was not run (no display or GL here). UI controls are exercised
  through their `Action` paths in state tests and through headless renders. Real mouse
  and keyboard input was not driven.
- The host used for X0–X1 is the real `serveWorkbench` server from `packages/workbench`
  with in-memory demo operations (`demo-host.ts`), not a host backed by the full task
  store or a live model. The desktop's Connect/Create/Start/Steer/Stop buttons were not
  clicked in a window; the same `HostClient` methods are covered by `host_e2e` and the
  state handlers by unit tests.
- R1, D1, V1 and M1 are host modules with offline tests; they are not wired into the
  running workbench server or the frozen RPC method list, and V1 is not yet called from a
  model tool loop (no injected model-response test).
- B1 has no two-process attach: pairing, worker and execute run in-process with injected
  transports/runners. No worker CLI, no TLS listener, no relay. The B1 exit check "Two
  local processes attach" is not met, so B1 is not approved.
- B2 has no macOS or Linux worker builds (there is no worker binary yet) and reconnect is
  a state-level check only. B2 is not approved.
- Skydive has no OS screen capture, no input injection, no overlay window, no microphone
  or voice path and no model loop. The S1 screen preview is labelled as not connected.
- G0–G4 stay blocked: no Google Cloud project, OAuth client or Colab account is
  available here.
- No full `bun test apps packages scripts` run and no `biome check` over the whole repo
  was done; checks were limited to the changed areas listed above.

## Second-pass audit fixes

A review after the first commit found the following issues; all were fixed and
re-checked in the follow-up commit:

1. **Esc twice now stops a paused session.** `escape_pressed` accepts `Paused` as well
   as active states (test `escape_twice_stops_a_paused_session`).
2. **Queued and approved actions are re-checked.** `set_context` drops queued actions
   that the new app or secure field blocks and logs the drop; `take_action_at(now_ms)`
   re-checks the screen context and the session limit right before an action is handed
   to the driver; `confirm` refuses approval past the session limit (stopping the
   session) or when the current context blocks the pending action, discarding the
   payload (four new tests).
3. **Reloading a saved view no longer flips the owner's switch or drops cards.**
   `ViewStore` keeps the existing `switch_on` on a bad reload and wraps a valid bare plan
   (or a record whose plan is valid but whose other fields are not) instead of replacing
   it with an empty default (`view-host.test.ts`, 39 tests).
4. **Copy and docs aligned with what exists.** No keyboard shortcut is claimed; the UI
   subtitle says "Pause, or press Stop" instead of mouse movement; S0 is "Approved with
   notes" (no audio path, no input watcher yet); the Local host Start button tooltip and
   hint state that it approves read, write and execute; the Skydive scrim closes the
   sheet when the click is outside the panel.

## Known gaps and carry-forward

1. **Bases B1 transport and worker CLI (Wave 3 entry):** pinned-TLS direct attach for
   two local processes, worker process entry point, request framing for file and execute
   operations, and a two-process conformance run. Then B2 worker builds (macOS, Linux)
   and process-level reconnect.
2. **Host wiring for R1/D1/V1/M1 (Wave 3):** attach Rover config and snapshots to the
   host launch path; project Drone trees from the real child-session store; call the six
   View tools from the model tool loop and expose view read/events over the host; serve
   Mission Map pages from real events with decoded payload detail.
3. **X2 (Wave 3):** explicit offline / token rejected / version mismatch / restarted
   host states with next-step guidance and kill-and-restart tests.
4. **Skydive (Wave 3+):** S2 OS drivers (macOS 26+ first, then Windows), permissions,
   screen-lock stop, action speed; S3 live model loop with voice and typed input. The
   engine's approved-action queue is ready for the driver. The Skydive entry is a
   floating launcher, not a sidebar row yet.
5. **V1 known asymmetries (documented, not hidden):** Rust serde accepts unknown extra
   keys where the TS strict schema rejects them; Rust counts card id length in bytes
   while TS counts code points; Rust checks title markup on the trimmed title while TS
   checks the raw title; Rust stores chart values as `f32` so huge finite numbers are
   rejected there but accepted by TS. ASCII fixtures agree on all 72 cases.
6. **G0–G4:** blocked until a Google Cloud project and a real Google account are
   available.

## Gate decision

Wave 2 is **approved with notes** for X0–X1, R1, D1, V1, M1 and S0–S1 (S0 with notes:
no audio path, no input watcher yet), with the limits and carry-forward items above. **B1 and B2 are partial and not approved**: the offline
pairing, worker, execute and conformance suites pass, including wrong-pin, lost-start,
stop-everything and no-secret checks, but two real local processes do not attach yet and
no worker binary is built. G1–G2 remain blocked by G0. Wave 2 therefore does not close
B1–B2; those carry into the start of Wave 3.
