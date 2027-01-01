# Wave 3 gate log

Checked 1 January 2027. This file records what Wave 3 of [ROADMAP.md](ROADMAP.md) has
built so far and which gates are met. Wave 3 is **not complete**: this pass adds the
host/domain modules for Rovers R2–R3, View V2, Drones D2, Mission Map M2, approval inbox
and Outpost search, with offline tests. It does not wire them into the desktop UI or the
workbench host RPC, and it does not close the Bases, bridge, Skydive or Colab work.

## Scope of Wave 3

From ROADMAP §7, Wave 3 ("Anywhere") contains Bases B3–B4, Mission Map M2, Colab G3,
View V2, Rovers R2–R3, Drones D2, bridge X2, Skydive S2, approval inbox and Outpost
search.

| Phase | ROADMAP exit check | Decision |
| --- | --- | --- |
| R2 | A saved Rover reproduces its model, tools, defaults and view style. | **Partial — host only**; desktop picker/save UI not wired |
| R3 | Every stored Rover fact can be seen, edited and deleted. | **Partial — host only**; desktop memory and inbox views not wired |
| V2 | User can see, edit and clear every stored preference. | **Partial — host only**; desktop preference UI not wired |
| D2 | Two Drones run on two Bases; budget holds come from the shared Outpost budget. | **Partial — not met**; caps, holds, parallel plan and promotion host module only; no real Base execution |
| M2 | Fake two-Base run renders the right edges. | **Partial — host only**; projection and Fleet view tests pass over fake records; desktop map/fleet UI not wired |
| B3–B4 | Relay test proves it sees ciphertext only; revoke cuts access at once; self-hosted relay works. / Two Bases run two Drones in one Outpost; map shows both; picker remembers the Base per Outpost. | **Not started**; depends on unfinished B1–B2 transport/worker |
| X2 | Kill and restart tests; stale data is never shown as live. | **Not started**; desktop bridge failure states unchanged from Wave 2 |
| S2 | Real Mac and Windows run: live frames, scripted click/type, overlays, Stop and Esc twice; frames never on disk. | **Not started**; no OS capture/input/overlay drivers |
| G3 | Fake API end-to-end; a lost start is not retried; stop always works. | **Blocked** (G0: no Google Cloud project or Colab account) |
| #21 Approval inbox | Every pending decision across Outposts and Drones in one list. | **Partial — host only**; display list not wired |
| #19 Outpost search | Find text in messages, artifacts and files across Outposts. | **Partial — host only**; desktop search UI and real host data not wired |

## What was built

All modules are additive files under `packages/workbench/src/`, exported from
`packages/workbench/src/index.ts`. No existing host, desktop or Rust code was changed.

- **R2 — `rover-library.ts` (+ `rover-library.test.ts`)**: starter Rovers Scout, Fixer,
  Scribe and Keeper (`STARTER_ROVER_IDS`, `starterRovers`, `isStarterRover`), Save as
  Rover (`deriveRoverFromOutpost`, `saveOutpostAsRover`, `removeSavedRover`) that
  reproduces model, effort, tool grants, approvals and view style, and Rover handoff
  (`createRoverHandoff`, `handoffRequestText`) that creates a new Outpost for a target
  Rover with a bounded brief and artifact ids.
- **R3 — `rover-memory.ts` and `rover-inbox.ts` (+ tests)**: `RoverMemoryStore` for
  visible, editable Rover facts (private or team, remember/edit/forget/clear, strict
  snapshot/load, limits 500 total, 100 per Rover, 2000 chars, normalized plain text).
  `RoverInboxStore` for results that need the user (add/list/mark seen/complete/dismiss,
  newest first, closed items hidden unless requested, strict snapshot/load).
- **V2 — `view-preferences.ts` (+ test)**: `ViewPreferenceStore` for per-Rover layout
  preferences (list, edit, clear, strict snapshot/load, at most 32 entries).
  `ViewPreferenceStore.suggest` is a deterministic read of Rover memory text and never
  writes; `approveSuggestion` stores only an explicit user-approved preference;
  `viewForNewOutpost` applies a stored preference to a new Outpost without mutating the
  Rover.
- **D2 — `drone-control.ts` (+ test)**: `validateDroneCaps` (tokens, USD, duration
  limits), `DroneBudgetPool` with one shared Outpost budget across Drones (reserve,
  settle with optional current time, cancel, time-cap check, no undercount of spend;
  each hold has a deadline at the earlier of the Drone time cap and the Outpost deadline,
  and expired holds release their reservation on the next budget check or settle),
  `planParallelDrones` and atomic
  `startParallelDrones` that reserve budget for every Drone before any starts (one
  reservation per distinct online Base; fail closed on shared budget exhaustion), and
  `promoteDroneToOutpost` that creates a new Outpost from a Drone brief with the target
  Rover's defaults.
- **M2 — `mission-bases.ts` (+ test)**: `projectMissionBases` adds Base nodes, health
  (online/offline with stale last-seen), latency and "ran on" edges to the Mission graph
  for a fake two-Base run; unknown or missing Bases fail closed honestly. `buildFleetView`
  groups Outposts by Base and Rover, newest first, caps group lists, clusters above 200
  Outposts, sanitizes text and rejects invalid input.
- **#21 — `approval-inbox.ts` (+ test)**: `buildApprovalInbox` collects pending decisions
  across Outposts and Drones, oldest first with expired items last, counts by kind and
  status, sanitizes and bounds text, rejects duplicates/inconsistent items, truncates
  the display list to 200 while reporting `total` and `truncated` (with a hard input cap
  of 5000).
- **#19 — `outpost-search.ts` (+ test)**: `searchOutposts` does literal case-insensitive
  multi-term search over message, artifact and file documents, returns snippets and
  ranked hits, caps hits, and rejects malformed queries, options or documents.
- **Shared helpers — `plain-text.ts` and `time.ts`**: strip C0/C1 control characters
  without regex control escapes and validate millisecond times inside the JavaScript
  Date range, so huge finite times fail closed instead of throwing; used by the new
  modules.

## Checks run

Ran with Bun 1.4.4 (`/tmp/bun174/bin-bun`; the system Bun 1.3.14 cannot read `bun.lock`):

1. Format/lint on changed files:
   `bun x biome check packages/workbench/src/time.ts packages/workbench/src/plain-text.ts packages/workbench/src/{rover-library,rover-memory,view-preferences,approval-inbox,rover-inbox,outpost-search,drone-control,mission-bases}.ts` plus their tests and `packages/workbench/src/index.ts` — **exit 0, 0 errors, 0 warnings** (19 files).
2. Typecheck: `bun x tsc --noEmit` — **exit 0**.
3. New Wave 3 tests:
   `bun test packages/workbench/src/{rover-library,rover-memory,view-preferences,approval-inbox,rover-inbox,outpost-search,drone-control,mission-bases}.test.ts`
   — **51 passed, 0 failed** across 8 files (757 `expect()` calls).
4. Broader workbench and contracts check:
   `bun test packages/workbench/src/bases packages/workbench/src/rovers.test.ts packages/workbench/src/drone-tree.test.ts packages/workbench/src/mission-projection.test.ts packages/workbench/src/view-host.test.ts packages/workbench/src/demo-host.test.ts packages/workbench/src/server.test.ts packages/workbench/src/{rover-library,rover-memory,view-preferences,approval-inbox,rover-inbox,outpost-search,drone-control,mission-bases}.test.ts packages/contracts/src/view-plan.test.ts packages/contracts/src/view-plan-parity.test.ts packages/contracts/src/contracts.test.ts`
   — **398 passed, 0 failed** across 21 files (4428 `expect()` calls).
5. Source audit: `bun run audit:sources` — validated 30 source entries, pinned URLs, master-spec hash and runtime artifact pins (offline).

## Review hardening

A review pass fixed these issues before the gate log was final:

- **Out-of-range times fail closed.** Shared `time.ts` rejects finite times above the JavaScript
  Date range, so `now_ms: 1e20` returns `{ok: false, error: "Time is invalid."}` instead of
  throwing `RangeError` in Rover memory, view preferences, Rover inbox, approval inbox, Mission
  Bases, Fleet view and Drone promotion.
- **Stale Bases are not shown as live.** A Base whose last-seen time is stale returns
  `state: "offline"` and `online: false`. Duplicate flow ids in the Mission graph are rejected.
- **Bounded snippets.** Outpost search snippets include ellipses inside `snippet_chars` and
  slice by Unicode code points; titles are bounded the same way.
- **Approval inbox truncates.** More than 200 items are sorted and truncated to the display
  limit with `total` and `truncated`; 5000 input items is the hard cap. `drone_name` type is
  validated.
- **Drone budget holds.** `settle` accepts an optional current time and reports remaining time
  at that time; `remaining`, `reserve` and `checkContinue` expire holds at their deadline and
  release reserved tokens; the time cap error removes the hold. Parallel Base `policy` values
  are validated and `startParallelDrones(null)` fails closed.
- **Rover handoff and inbox.** Handoff rejects null input, the same source and target Outpost,
  non-array artifact ids and non-string briefs. Rover inbox rejects approval items without
  `action_ref`, rejects invalid id references such as spaces, and rejects non-canonical
  snapshot text instead of silently rewriting it.
- **Gate log text.** Corrected the V2 API name to `ViewPreferenceStore.suggest` and described
  hold expiry and approval inbox truncation as implemented.

## Limits of this check

- The desktop UI was not changed and not run. R2, R3, V2, M2, the approval inbox and
  Outpost search are host/domain modules only; no Rust view, host RPC method, or model
  tool loop calls them yet. Their exit checks stay open until the UI and host wiring
  exist.
- D2 is tested with injected caps, budgets, fake Base records and a fake plan. Two real
  Drones were not run on two real Bases, because Bases B1–B2 have no transport or worker
  process yet.
- No relay, installer, Windows worker, signed ticket or real Base execution was built;
  B3–B4 stay not started.
- X2 was not built: no new desktop failure-state or kill-and-restart tests.
- S2 was not built: no OS capture, input, overlay drivers, or real Mac/Windows run.
- G0–G4 stay blocked: no Google Cloud project, OAuth client or Colab account is
  available here.
- The windowed eframe app and full `bun run check` (lint, typecheck, audit, test,
  smoke:execution, check:team, build) were not run here; checks were limited to the
  changed areas above.

## Carry-forward

1. **Desktop and host wiring (Wave 3):** expose the new modules through the workbench
   host, add desktop surfaces for Rover library/memory/inbox, view preferences, approval
   inbox, Outpost search, Fleet view/Base layer and the Run on / promote controls, and
   add state tests and shots.
2. **Bases B1–B4:** pinned-TLS direct attach for two local processes, worker CLI,
   request framing, worker builds, then relay/tickets/installers and two-Base Drone runs
   (B3–B4).
3. **Bridge X2:** explicit offline / token rejected / version mismatch / restarted host
   states with next-step guidance and kill-and-restart tests.
4. **Skydive S2:** real OS drivers for macOS and Windows, permission flow, screen-lock
   stop, action speed; S3 live model loop stays Wave 4.
5. **Colab G3:** blocked until G0 is available.

## Gate decision

Wave 3 is **partial**. The host/domain work for R2, R3, V2, D2, M2, the approval inbox
and Outpost search is built and passes its offline tests. None of these phases is fully
approved yet: desktop UI and host API wiring, the real two-Base D2 run, B3–B4, X2, S2
and G3 remain open.
