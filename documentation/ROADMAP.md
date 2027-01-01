# MARS product plan: Rovers, Outposts, Drones, Bases, the Mission Map and Skydive

**Status:** Approved · 1 January 2027 · Updated 1 January 2027: "Skydive" now means
ChatGPT Skydive (live computer use), see §4A and §13. No app code is changed by this plan.

This is the mega plan. It gives the new names, four big features, the order of work, and
a large list of features for now and later. Read it, then approve it or mark what to change (§11).

Short answers to the open questions in the request:

- **Are we ready to build a Skydive feature?** Yes, with a staged build. "Skydive" here
  means the ChatGPT Skydive kind of feature: live computer use with screen vision, voice
  or text, cursor and keyboard control, on-screen overlays and a Stop that always works
  (§4A). It is not the open-source network analyzer. Mission Map stays as its own native
  feature (§4).
- **Is "Bases" a good idea?** Yes. It fits the names and the existing remote-workspace
  design. One line in a terminal can attach another computer. A cloud GPU from the Google
  account can be a second kind of Base (§5, §6).
- **Can an agent mold the chat interface?** Yes, with a small, host-validated set of view
  controls. It must never hide evidence, move the composer, or change the user's
  theme, text size or permissions (§3).

---

## 1. Names first

The chosen names are **Rovers**, **Outposts**, **Drones** and **Bases**. "Craters" is
dropped. "Bases" covers both a computer that runs a MARS worker and a cloud GPU from the
user's Google account ("Colab Base"); both are things that do work, not the brain.

| Name | What it is | Replaces / maps to | One-line copy |
| --- | --- | --- | --- |
| **Rover** | A bot you can talk to. A Rover has a name, model, tools, memory, approval defaults and a view style. | New concept; wraps a model, a tool set and a persona. | "Ask this Rover" |
| **Outpost** | One session with a Rover: a chat, a task, or both. Holds messages, artifacts, approvals and the view layout. | Chat + agent task session; top-level sessions. | "New Outpost" |
| **Drone** | A sub-session that an Outpost starts for one piece of work. Reports back to its Outpost. Can be promoted to an Outpost. | Delegated child sessions. | "3 Drones working" |
| **Base** | A computer MARS can work on: this computer, another computer with a worker, or a Colab GPU. Holds files and runs approved tools. | Remote workspace provider + new worker node. | "Add a Base" |
| **Mission Map** | The live graph and replay of what Rovers, Outposts, Drones and Bases are doing. | New view (not a new store). | "Open the Map" |

A Base runs work. A Rover does the work. An Outpost is one job. A Drone is one helper in
that job.

Rules for the copy:

- "Base" means a computer or GPU Base only. Never use "base" for a base model in the UI;
  write "base model".
- Old terms may stay in internal IDs and API names at first. The UI and new docs use the
  new names from day one. A small "New names" line in onboarding explains the four words.
- The Mission Map is a working name. Any other name works if it stays clear.

---

## 2. Rules that do not change

These come from `SECURITY_MODEL.md`, the README and the desktop UX principles. Every new
feature below must obey them.

1. **Oh My Pi stays the only live session and tool loop.** View tools, Bases and the
   Mission Map are host services, worker adapters or read-only views. None of them starts
   a second agent loop.
2. **The host owns state, approvals and verdicts.** A Rover, a Base, a Colab runtime or a
   model never gets the API keys, the approval key or the bearer token.
3. **Untrusted stays untrusted.** Project files, tool output, model output, remote Base
   files and Colab output are data. Parse them strictly. Never run code from a card or a
   graph node.
4. **Gates stay explicit.** Read, Write, Execute, network, cost and cloud compute each
   keep their own gate. New defaults are conservative and visible.
5. **Local first, honest labels.** Show what is real. Do not show a meter the API cannot
   fill. Do not call a managed cloud runtime "your free GPU".
6. **Every PR is small and revertable.** UI work ships with a screenshot at 1440×900 in
   light and dark plus unit tests for its logic. Backend work ships with offline tests
   that use fake servers, as the repo already does.

### Dependency to name now

The Rust desktop (`apps/desktop`) runs on bundled demo data today. Live model calls and
live services do not leave the machine yet. Demo versions of the new UI can be built and
checked now. Live versions need a **desktop ↔ workbench host bridge** (loopback RPC, token
in the OS keychain, same schemas). The bridge is a workstream with phases in §7 (X0–X2)
and is the unlock for every live feature in this plan.

---

## 3. View tools: the agent can shape the Outpost interface

**The goal.** The Rover gets a few safe tools to fit the Outpost to the job. It can pick a
layout, pin useful cards beside the chat, and open the right artifact. The user can undo it
in one click. The point is "the chat fits the work", not "the agent builds a web page".

### What the agent can change

Only a fixed set of primitives. No HTML, CSS, JavaScript, scripts or arbitrary URLs. The
host validates every tool call before the UI sees it.

**Layout presets (Outpost-scoped):**

| Preset | Shape | Good for |
| --- | --- | --- |
| `chat` | One message column (default). | Questions, writing, talk. |
| `workbench` | Chat + one side panel of cards. | Most tasks: plan, files, checks. |
| `review` | Chat + wide diff or artifact preview. | Reading a patch or a document. |
| `board` | Chat + status cards and Drone list. | Long jobs with parallel Drones. |
| `focus` | Chat only, no sidebar or panel. | Reading and writing without noise. |

**Side-panel cards (from a registry):**

| Card | Shows | Data source | Limits |
| --- | --- | --- | --- |
| `plan` | Checklist with todo / doing / done. | Rover content. | 30 items, 120 chars each. |
| `steps` | Timeline of Outpost events. | Host event records. | 50 events. |
| `files` | Changed files and +/- counts; a diff opens in the preview card. | Host workspace diff record. | 200 files. |
| `preview` | One artifact (markdown, code, JSON, patch; later image, PDF, table). | Host-verified artifact by id. | One artifact. |
| `checks` | Required host checks, state and duration. | Host check runs. | 20 checks; log opens in the normal inspector. |
| `table` | Small typed table. | Rover content. | 50 rows × 6 columns. |
| `chart` | Bar or line chart from typed numbers. | Rover content. | 40 points. |
| `note` | Short text. | Rover content. | 500 chars. |
| `links` | Links to artifacts or internal routes only. | Rover content. | 12 links. |

**Provenance rule.** The four host-record cards (`steps`, `files`, `checks`, `preview`)
take their data only from host-owned records: events, workspace diff records, check runs
and hash-verified artifacts. They never take data from the model's tool arguments. The
five Rover content cards (`plan`, `note`, `table`, `chart`, `links`) carry a small
"From Rover" label, use content styling and never look like system chrome. The existing
Electron Generative UI cards (`PlanChecklist`, `CommandPreview`, `VerificationSummary`,
`FileChangeSummary`) are decision feedback only; they do not grant or run anything. The
Rust desktop gets one renderer for the same typed cards.

**Tools (working names):**

| Tool | Type | What it does |
| --- | --- | --- |
| `mars_view_read` | Read | Returns the current preset, open slots, card registry and limits. |
| `mars_view_layout` | Write | Sets the preset and the order of cards in the panel. |
| `mars_view_pin` | Write | Adds or replaces one card by kind and typed data. |
| `mars_view_unpin` | Write | Removes one Rover card. |
| `mars_view_open` | Write | Opens a named artifact in the preview. |
| `mars_view_reset` | Write | Returns the Outpost to the user's default view. |

All view writes are Outpost-scoped. They need no file approval, but each one is recorded
in the Outpost event log with a plain summary ("Rover pinned the plan and opened the
diff"). Limit: 4 changes per reply, coalesced into one transition. One undo step per
reply.

### Where the view plan lives and who writes it

- **Owner.** The Outpost record in the host store owns the current view plan: a
  validated JSON value with a `version` field (starts at 1). The desktop renders a
  validated copy and keeps no second writer. In the demo, the Outpost model holds it.
- **Writer.** Only the Outpost's own Rover, through the six tools above, while that
  Outpost runs. A Drone cannot change its parent's view; it returns a card suggestion in
  its result and the parent Rover may pin it. A promoted Outpost keeps its own view.
- **The user always wins.** Pins, unpins and preset changes by hand are final for that
  item. Cards carry a small origin mark (you / Rover). The Rover cannot unpin or replace
  a user-pinned card.
- **Undo.** Every accepted change appends an event. Undo applies the previous valid plan
  from the event log. Reset returns to the user's default view.
- **Versioning.** An unknown version or invalid value falls back to the default view
  with no error. Changes to the format are additive.

### What the agent cannot change

- The user's settings: theme, text size, density, chat width and motion. These win always.
- Permissions, approvals, required checks, verdicts or the evidence behind them.
- Message content. The agent cannot hide, reorder or shorten messages or evidence.
- Anything outside the current Outpost. "Use this layout for new Outposts" is a user
  action only.
- The "Let this Rover adapt the view" switch. The user sets it; the Rover only reads it.

### User control and trust

- Settings → Agent gets "Let a Rover adapt the view" (default on for new Outposts) with a
  simple description. Each Outpost has the same switch in its menu, plus **Undo view
  change** and **Reset view**.
- When the switch is off, the view tools return a clear message. The Rover may suggest a
  layout in words.
- When a Rover changes the view, a small chip appears in the Outpost header: "View set by
  Ember · Undo". It fades to quiet after a few seconds but stays in the Outpost menu log.
- "Use this layout as my default for this Rover" is a user button. It stores a per-Rover
  preference the user can clear.

### Quality bar (the "extremely polished" part)

1. **Nothing moves under the user.** The composer never moves. The message column never
   narrows while a reply streams. A new card never appears above the reading position.
   New messages never scroll the user away from what they read.
2. **One transition.** All view changes in a reply settle together in 240 ms or less.
   Reduce Motion shortens it to a cut. No bounce, no loop, no flash.
3. **Readable by construction.** The message column stays inside the user's width setting
   (640–840 px). The panel is 320–460 px and collapses under 1100 px of window width. Text
   is 12 px or larger and passes the palette contrast tests.
4. **Fail closed, not ugly.** A bad tool call is rejected before it reaches the frame with
   a tool error the model can read. A card that cannot render shows one quiet line, never
   a traceback or blank hole.
5. **Keyboard and screen reader.** Every card is reachable and labeled. Focus rings
   appear for keyboard use. Cards expose a role and a name; a view change is announced
   once ("Rover pinned Plan, 3 items").
6. **Durable and forgiving.** Reopening an Outpost restores a valid view. A view saved by
   an older version is validated; if it no longer fits, MARS falls back to the default
   with no error.
7. **Visible history.** The Outpost menu shows "View changes" with who, what, when, and a
   link to the event.

### Phases

| Phase | Scope | Exit check |
| --- | --- | --- |
| **V0** (Wave 1) | Rust desktop: view model, 5 presets, panel, 9 card kinds, validator, undo/reset, header chip, switch, event log; demo tools. | Unit tests for the validator and undo; `egui_cpu` shots of every preset in light and dark; 1440×900 and a 1100 px narrow shot. |
| **V1** (Wave 2) | Shared contract, host validator, six tools on Oh My Pi, scope and rate limit, event records, RPC to desktop. | Offline host tests with injected model responses; a view change survives reload; a bad card never reaches the frame. |
| **V2** (Wave 3) | Per-Rover layout preference; "suggest a layout" from memory; user-approved defaults. | User can see, edit and clear every stored preference. |
| **V3** (later) | More cards: image, PDF, side-by-side diff, dataset preview, terminal transcript. | New kinds are additive; old Outposts keep working. |

**Risks and answers:** flicker (one coalesced change per reply); hidden evidence (cards
cannot hide anything); injection through card data (strict typed data, host-verified
artifacts only, no code or raw links); scope creep (a new card kind needs a design note
and tests first).

---

## 4. Mission Map: a live view of MARS work

> **Correction, 1 January 2027.** The first draft of this plan read "Skydive" as the
> open-source network analyzer. You meant **ChatGPT Skydive**, the live computer-use
> interface. That feature is now §4A. The Mission Map stays: it is useful on its own as
> the read-only graph and replay of what Rovers, Drones and Bases do.

The Mission Map takes the best ideas from graph tools — a live graph of nodes and edges,
"flows" recorded on every edge, history, time travel, a query surface and a clear visual
language — and builds them natively for MARS. It embeds no external analyzer.

### What the Mission Map is

A read-only view built from the append-only task events and session journal. It is a
projection, like a history index: it can be rebuilt at any time and is never a second
source of truth.

**Nodes:**

| Node kind | Example |
| --- | --- |
| User | You, the person who asked. |
| Outpost | "Fix CSV parser bug". |
| Rover | "Ember" (the bot that runs the Outpost). |
| Drone | "Tests helper" (a sub-session of the Outpost). |
| Base | "This computer", "Studio Mac", "Colab GPU". |
| Tool | `Read`, `Write`, `Execute`, `Browser`, `Research`. |
| Model route | The provider route that answered. |
| Artifact / Check / Approval | The patch, the unit-test check, the Write approval. |

**Edges are flows.** One flow record per message, delegation, tool call, approval, check
or artifact write: from, to, kind, start, duration, status, tokens and cost when known,
and a one-line summary. The map does not store prompt or file text. Selecting a flow opens
the normal event in the inspector with the normal permissions and redaction.

**Views:**

- **Outpost map** (default): User → Rover → Outpost → Drones → Tools/Bases → Artifacts
  and Checks. Small and readable.
- **Fleet map**: every live and recent Outpost, grouped by Base and Rover. Clusters above
  200 nodes.
- **Base view**: what ran on one computer or GPU.
- **Replay**: a timeline scrubber and play controls (1× / 4× / 16×) that rebuild the state
  at any past moment from events. This is the feature that makes the map worth opening:
  watch an Outpost happen, step by step, after the fact.
- **Now**: a live follow mode with a slow edge pulse. Reduce Motion makes it a static
  highlight. New nodes never jump existing ones.

**Design and performance rules:**

- Stable layered layout. Node positions are deterministic for a given graph; no random
  physics, no jitter. Labels appear as zoom allows. Pan and zoom with the keyboard too.
- Budget: 500 visible nodes and 20,000 flows at 60 fps; aggregation above 200 nodes; a
  ring buffer for live events; the map never blocks the Outpost.
- A search and filter bar: by Rover, Base, tool, status, or text in node labels.
- Selecting a node or flow highlights its path and opens the normal inspector. The map
  adds no new actions that change state.
- Local only by default. Export as PNG, SVG or JSON with the same redaction as events.

### Phases

| Phase | Scope | Exit check |
| --- | --- | --- |
| **M0** (Wave 1) | Rust desktop demo: Mission Map from the demo Outpost, timeline scrubber, replay, node/flow inspector, filters; light and dark shots. | Snapshot and replay tests over demo events; 500-node synthetic benchmark; shots. |
| **M1** (Wave 2) | Host projection + cursor-paged read API + live updates; real Outposts and Drones. | Gap-free cursor tests; map rebuilds from events alone; no new writers. |
| **M2** (Wave 3) | Bases layer (where each flow ran), Base health, latency; Fleet view. | Fake two-Base run renders the right edges. |
| **M3** (later) | Alerts (stuck Drone, failed check, Base offline, budget near cap), replay export. | Alert rules are opt-in and quiet. |

**Are we ready?** For M0–M3, yes: the event journal, the task store and the provider
contract already exist. The hard parts are legibility and layout stability, and the plan
answers both. Everything is native Rust and TypeScript; no external analyzer is embedded.

---

## 4A. Skydive: live computer use

**What Skydive is (the feature you meant).** OpenAI's Skydive, added to the ChatGPT
desktop app for macOS (14 December 2026) and Windows (18 December 2026), is a real-time
way to work on your computer by speaking or typing. The model sees a live video feed of
the screen (not repeated screenshots), hears a stream of audio tokens when you speak, and
can click, type and move through apps with its own cursor. It can draw text, rings,
arrows and simple visuals on an overlay above your apps — for example circling the
control you asked about. You watch it work and can interrupt, steer or take over at any
moment; the stop button, pressing Escape twice, or the same keyboard shortcut ends the
task. It asks for your review before actions such as sending a message or deleting
files, and it does not store or keep screen video or microphone audio. Images, video and
audio stream to the model so it can act while you are still speaking. Speed is the
point: live streaming and a rebuilt input path make it far faster than screenshot loops
([sources in §12](https://openai.com/index/meet-skydive)).

### What MARS will build

A native **Skydive mode** in the MARS desktop app. It is not a new agent loop and not a
separate app: a Rover runs an Outpost in Skydive mode on **this computer**, with the
normal approvals, audit log and Mission Map flows. Skydive adds the eyes, hands, voice
and overlay.

- **See (screen stream).** A capture driver sends a continuous, bounded stream of frames
to the model. Frames stay in memory only: one latest-frame slot per session, never
written to disk, logs, events or training. Only metadata (id, size, time, dropped count)
may appear in a session record.
- **Act (input driver).** A separate driver performs clicks, typing, keys, scrolling and
app focus through OS permissions. Every action is a typed request with coordinates in a
fixed 0–1000 space, validated and clamped against the current frame size. The engine
rate-limits actions and holds an in-memory approved-action queue; only the driver sees
it.
- **Talk or type.** Push-to-talk voice and typing are equal inputs in the same session.
Voice is optional, the microphone can be muted at any time, and background listening
never starts without an explicit on-state.
- **Overlay.** Skydive draws above other apps: Ring, Arrow, Box and Label annotations,
plus a small session bar with status and Stop. Overlays are plain text and shapes, never
agent-authored HTML, CSS or JavaScript. Text is bounded and sanitized. The user can
dismiss a drawing or ask to clear them. The overlay never covers the Stop control.
- **Watch, steer, take over.** Moving the mouse or typing pauses the agent and gives the
user control (S2 input watcher; the engine has user interrupt and resume); Resume
returns it. **Stop** (button, or Esc twice within 600 ms, also while paused) ends the
session at once and wipes frames, overlays and pending actions. A keyboard shortcut
comes with the S2 drivers.
- **Ask first.** Before a step that sends a message, shares, pays, deletes, installs, runs
a command or changes an account, the engine pauses in **Waiting for you** with a plain
summary and Approve / Decline. Nothing else runs until you answer. Password fields and
password-manager or banking apps block typing and input outright.

### Safety and privacy rules (must hold in every phase)

1. **Explicit per-session consent.** Screen, input and microphone each need an explicit
   yes for this session. Consent is never remembered across sessions and never granted by
   a Rover.
2. **No retention.** Screen frames and microphone audio are never written to disk and
   never enter logs, events, the Mission Map or the audit log. Audit entries hold plain
   summaries only: typed text appears only as "typed N chars".
3. **User input wins.** Mouse or keyboard input pauses the agent (input watcher, S2).
   Stop always works: on-screen Stop, or Esc twice within 600 ms (also while paused). A
   session also stops at a hard time limit (30 minutes by default).
4. **Confirm outward and destructive steps.** Send, share, pay, delete, install, run
   command and account change need a fresh user approval per action; approvals are
   single-use and expire (120 s by default).
5. **Secrets stay off-limits.** Typing into secure input fields is refused; blocked apps
   refuse input. Password managers, keychains and token files are excluded.
6. **Bounded everything.** Frame bytes (default 8 MiB), typed characters (4000), wait
   (5 s), action rate (240/min), action queue (16), overlay count (8), annotation
   time-to-live (10 s) and audit log length (500) are bounded in the engine, before a
   driver or model sees them.
7. **Honest labels.** While capture or input drivers are not connected, the UI says so
   plainly. No fake cursor, no fake screen feed, no hidden recording indicator.
8. **Local first.** Screen and input never leave the computer except as model input
   chosen by the user's own provider route. No remote Skydive host and no telemetry of
   screen content.

### Architecture

| Layer | Lives in | What it does |
| --- | --- | --- |
| Session engine | Rust desktop (`apps/desktop/src/skydive.rs`) | Status machine, consent, policy, frame mailbox, action validation, confirmations, overlays, rate limits, audit, action queue. No OS calls. |
| Capture driver (S2) | Rust desktop, per OS | OS screen-capture API → frames into the mailbox; permission prompts; stop on screen lock. |
| Input driver (S2) | Rust desktop, per OS | Pulls approved actions from the queue and injects mouse and keyboard events; watches user input; Esc twice. |
| Overlay window (S2) | Rust desktop | Click-through, always-on-top annotation layer and session bar. |
| Live loop (S3) | Host | Streams frames, voice tokens and typed text to the Rover's model; tool calls are `ActionRequest`s into the engine; the model never talks to drivers directly. |
| UI | Rust desktop (`apps/desktop/src/views/skydive.rs`) | Consent, session bar, confirmation card, preview and overlay layer, instructions, stop. |

The model is an untrusted planner: it can only submit typed `ActionRequest`s. The engine
checks policy, context and confirmations; the driver only executes what the engine
queues. This keeps the safety rules testable without a screen.

### Phases

| Phase | Scope | Exit check |
| --- | --- | --- |
| **S0** (Wave 2) | Plan, threat model and safety rules in this section; session engine API in `skydive.rs`: consent, state machine, frame mailbox, action guard, confirmations, overlays, rate limits, audit, approved-action queue. | Offline unit tests for every rule in "Safety and privacy rules"; no OS capture or input code. **Done with notes**: no audio path yet, input watcher is S2; see [WAVE2_GATE_LOG.md](WAVE2_GATE_LOG.md). |
| **S1** (Wave 2) | Desktop Skydive surface: consent card, session bar, confirmation card, overlay preview with Ring/Arrow/Box/Label, Stop, Esc Esc, Pause/Resume, instruction log; light, dark and narrow shots. | State tests and shots; no fake live feed. **Done with notes (preview layer only).** |
| **S2** (Wave 3) | Real OS drivers: capture stream, input injection, overlay window, permission flow, screen-lock stop, action-speed setting; first platform (macOS 26+, then Windows). | On a real Mac and Windows PC: start with consent, live frames arrive, a scripted click and type work, overlay draws above apps, Stop and Esc twice end input at once, frames never touch disk (verified by test hook). |
| **S3** (Wave 4) | Live loop with a Rover: streaming screen, voice and typed instructions to the model, tool calls as ActionRequests, "waiting for you" confirmations, teaching mode (point and explain) and acting mode. | A real task completes end to end while the user watches; every outward or destructive step asks first; interrupt and resume work mid-task. |
| **S4** (later) | Polish: voice streaming, action-speed presets (Deliberate / Balanced / Fast), custom instructions, keyboard shortcut, multi-app flows, benchmark (time to first action, actions per second), richer teaching overlays. | Benchmark recorded; no regression in safety tests; user study notes. |

MARS already has parts that Skydive mode reuses: the Rust desktop, Rover model and
approvals, the Outpost session, the host bridge, and the Mission Map (Skydive actions
become flows). Skydive does not replace the normal chat UI; it is a mode you enter and
stop. The full design and current implementation status are in
[SKYDIVE.md](SKYDIVE.md).

---

## 5. Bases: attach any computer with one line

**The goal.** Make "run this on my other computer" as easy as pasting one line in a
terminal. A Base is a worker node: a small MARS worker process on that computer that lets
Outposts and Drones read and write granted folders and run approved commands there, as if
the agent ran locally. The Outpost's brain and state stay in the MARS host. A new Outpost
or Drone can choose a Base the way it chooses a model.

### The join key and the command

The example key in the request (`2081mars7163example9key9284`) is readable and short.
That is not safe for remote control. A real join line carries a generated one-time key of
at least 128 bits (the example below is 160 bits: 32 base32 symbols in 8 groups of 4),
the host address and the host's identity fingerprint. The desktop copies the whole line,
so the user never types it by hand:

```text
> mars worker start mars-join-7kq2-x9fd-3mzp-8rtw-6hvc-2nbx-4zpq-8mta --host 192.168.1.20:7443 --pin 9f3a-c21e-7b04-58ad-2e61-0c73-94bb-16df
```

- **The key** (`mars-join-…`) is the one-time secret. It expires after 15 minutes and
  works once. After the exchange the worker gets its own credential and the join key is
  burned; the desktop can cancel it. Until it is used, treat it like a password.
- **`--host`** is where the worker connects. The worker connects outbound; nothing listens
  on the Base computer.
- **`--pin`** is the fingerprint of the host's long-lived identity key. The host makes
  this key on first run and shows it in Settings → Bases. The worker checks the host's
  key against the pin **before** it sends the join secret. A wrong pin stops the worker
  before any file or command access. A Base remembers the host key it paired with; if
  the host key changes, the Base refuses to connect until it is paired again.
- For the relay (B3) the line carries a relay address in place of the direct host
  address. The pin check and the one-time secret stay the same.
- If MARS is not installed on that computer, the desktop also shows a one-line bootstrap
  (downloads the signed worker, then starts it with the same arguments):

  ```text
  curl -fsSL https://<mars-download-host>/worker.sh | sh -s -- mars-join-7kq2-x9fd-3mzp-8rtw-6hvc-2nbx-4zpq-8mta --host 192.168.1.20:7443 --pin 9f3a-c21e-7b04-58ad-2e61-0c73-94bb-16df
  ```

  The final domain and the signed binaries are part of B3 (below). Windows gets a
  PowerShell one-liner. The bootstrap script is served over TLS from one fixed host and
  only downloads and checks the worker; the worker binary's signature and digest are
  verified before it runs. A stricter path (download, check the published SHA-256, then
  run) is printed beside it.

### Pairing flow

1. Desktop: **Settings → Bases → Add a Base → Another computer**. The host creates the
   join key and shows the line and a countdown.
2. On the other computer: run the line. The worker starts in the current folder and checks
   OS, architecture and its signed build.
3. The worker connects to `--host` and verifies the host key against `--pin` before it
   sends the one-time secret. The host then issues the worker its own credential.
4. Both screens show the same short safety phrase, derived from the exchanged keys
   ("amber-fox-42"). The worker asks the person at that computer to confirm it matches
   the desktop **before** any folder is shared or a command is allowed. If the phrases
   differ, stop and revoke the Base.
5. The desktop shows the Base as **Online**, with name, OS and the granted folder.
6. In an Outpost or new task, pick **Run on: Studio Mac**. Rovers and Drones get the
   normal Read / Write / Execute tools, routed to that Base with the normal approval
   gates.

### Folder access and local consent

- **Default grant is the folder where the command was run, nothing more.** The Base never
  grants the whole disk by default.
- From the desktop the user can ask for another folder. The worker asks the person at
  that computer in the terminal: "MARS (Ronav's desktop) asks to access ~/Projects. Allow?
  [y/N]". No answer, no grant.
- Per-Base policy set on the desktop: **Read only**, **Read and write**, or **Full with
  approvals** (default). Each has a plain description.
- Optional **"Ask on this computer"** mode: sensitive actions also need a yes in the
  worker's terminal on the Base. Good for a shared or work laptop.
- The worker prints each session in plain words ("Outpost 'Fix CSV bug' wants to run
  `bun test` — approved on desktop"). **Ctrl+C or `mars worker stop` on the Base always
  wins locally.**

### Transport and the relay

- **B1–B2 (direct):** the worker connects to the MARS host directly, over loopback or the
  local network with TLS pinned to the host identity key. This works on the same Wi-Fi
  and for tests.
- **B3 (any network):** a small MARS relay pairs the Base and the host with
  end-to-end encryption. The relay forwards ciphertext only; it cannot read files,
  commands or results. The user can self-host the relay, and the desktop can also connect
  through a tunnel the user already runs (WireGuard, Tailscale, SSH).
- The key exchange for the relay gives each Base its own key. The relay cannot start a
  command without the host's signature. Revoking a Base on the desktop kills its
  credential and its channel at once.

### Security requirements (this is the highest-risk feature in the plan)

- Reuse the remote workspace contract that already exists in `@mars/workspaces-remote`:
  revision fencing, full tree hash verification after every change, journaled restore,
  checkpoints, path confinement, symlink refusal, bounded output, never retry a lost
  command start, fail closed on a mismatch.
- Each host has a long-lived identity key. The join line pins its fingerprint. The worker
  verifies the host before it reveals the secret, and the safety phrase is checked before
  any access. A changed host key stops the Base until it is paired again.
- The worker enforces policy locally too. It does not trust the host to send safe paths
  or commands.
- Execute only with the existing Execute approval. If Docker is present on the Base, offer
  a sandbox; if not, label the run honestly as "no OS isolation" and ask once per Base.
- Limits per command: time, output size, CPU and memory where the OS allows. Idle Bases
  pause. One button on the desktop: **Stop everything on this Base**.
- Secrets: the host scrubs keys from output; the worker never sends env vars unless asked;
  the Base credential lives in the OS keychain (or a 0600 file), never in logs.
- Only computers the user owns or administers. No shared Base account pools.

### UI

- **Settings → Bases**: list of Bases with status, OS, last seen, folders, policy, worker
  version, Revoke. "Add a Base" with two choices: Another computer, Google Colab.
- Sidebar: a Bases section (This computer + linked Bases) with a status dot. Click a
  Base for its details and recent activity.
- Composer/task sheet: **Run on** picker (This computer · Studio Mac · Colab Base).
- Mission Map: Base nodes and flows; a Base view shows what ran there.

### What we reuse and what is new

- Reuse: `@mars/workspaces-remote` semantics and conformance tests, `@mars/workspaces`
  path policy, the task store and approvals, provider hash checks.
- New: `@mars/bases` (protocol, host client, pairing) and `@mars/worker` (the node).
  Worker build: a single compiled Bun executable, sharing `@mars/workspaces` policy code;
  signed and checksummed. (A Rust worker is smaller, but Bun compile reuses the existing
  TypeScript and tests; pick Bun first.)

### Phases

| Phase | Scope | Exit check |
| --- | --- | --- |
| **B0** (Wave 1) | Desktop Bases settings and Add-a-Base flow on demo data; protocol + threat-model doc (token format, host identity key, pin check, safety phrase). | Shots and state tests; protocol doc reviewed. |
| **B1** (Wave 2) | Host + worker, join key, host pin check, direct connect; Read/Write/diff with hash-verified trees; audit log. | Two local processes attach; shared conformance suite passes; a wrong pin gives zero access; lost start is not retried. |
| **B2** (Wave 2) | Execute with approvals, limits, local consent, pause and stop, reconnect; macOS and Linux worker builds. | Fake-host tests; stop-everything test; no secret in logs. |
| **B3** (Wave 3) | Relay, end-to-end encryption, signed one-line install, Windows worker. | Relay sees ciphertext only; revoke cuts access at once. |
| **B4** (Wave 3) | Run on: picker; Drones on Bases; parallel Bases; map Base layer. | Two Bases run two Drones in one Outpost. |
| **B5** (later) | Docker sandbox on a Base, Base usage view, copy between Bases, attach over SSH. | — |

**Are we ready?** Yes for the core. The repo already has the hard ideas: hash-verified
remote workspaces, revision fencing and fail-closed rules. The relay is a new hosted
service and a cost decision (§10, Q4). Windows is extra work.

---

## 6. Google AI plan: the Colab Base

**The goal.** A user signs in to their own Google account in MARS and gets a **Colab
Base**: GPU compute from the Google AI plan they already pay for, usable by Rovers and
Drones through our harness. The feature works only while signed in, and only through
Google's official API.

### What Google gives today (checked January 2027)

Since **22 September 2026**, eligible Google AI plans include Google Colab compute
([Google Developers Blog](https://developers.googleblog.com/colab-is-now-part-of-your-google-ai-plan)):

| Plan (US price) | Colab compute units per month | Colab notes |
| --- | --- | --- |
| Google AI Plus — $4.99 | 50 | Where offered; Google lists the benefit as available on the web. |
| Google AI Pro — $19.99 | 200 | Expanded accelerator access, longer runtimes |
| Google AI Ultra 5x — $99.99 | 1,000 | Premium GPU access, longer background runs |
| Google AI Ultra 20x — $199.99 | 2,000 | Same Ultra benefits |

Prices are US prices; plan availability, prices and benefits vary by country. Important
limits, in Google's own documents: these are **shared managed Colab runtimes, not a
reserved GPU**. Accelerator type, capacity and machine lifetime can vary and are not
guaranteed. There is no documented endpoint for the compute-unit balance. Google's help
pages list the Colab benefit as **available on the web**, for users 18 and older, on paid
plans only (not free trials), and only in countries where paid Colab exists. The
16 November API announcement says the API inherits subscription benefits; whether
Google AI plan compute works through a third-party API client is not documented. G0 must
prove it.

### What the official API allows

- Google announced the **official Colab API (v1beta)** and a hosted MCP endpoint on
  **16 November 2026**. It can create, get, list and delete runtimes
  (`runtimes.create` with a runtime spec: CPU/GPU/TPU, accelerator, shape). It returns
  `connectionInfo` for a Jupyter client. `runtimespecs.list` returns specs and whether the
  user is eligible. There is an official Colab CLI (Linux and macOS, not Windows).
- OAuth: desktop apps use authorization code + PKCE with a loopback redirect and the
  scope `https://www.googleapis.com/auth/colaboratory`. MARS needs its own Google Cloud
  project with the Colab API enabled and quotas.
- **No public API reports the user's Google AI plan tier.** `getSubscription` returns
  only the Colab tier (free / Pro / Pro+), not AI Plus, AI Pro or Ultra, and there is no
  documented compute-unit balance endpoint. So MARS must gate on **eligibility the API
  reports** (runtime specs and create) and must never claim "you are on Google AI Pro".
- Beta risks: the API is v1beta; the official CLI repository notes that OAuth/ADC quota
  projects may need to be allowlisted for `colaboratory.googleapis.com` and that custom
  OAuth clients can get HTTP 403. Confirm this with Google before shipping.
- Terms: use each user's own account, with the official API only. No account sharing,
  pooling, resale or reverse-engineered endpoints. The Colab FAQ restricts free/no-unit
  runtimes from SSH, remote-desktop and worker-style use; paid plans with compute units
  remove those restrictions. We do not build a harness on free accounts.

### Design

- **Settings → Bases → Add a Base → Google Colab (beta).** "Connect Google account"
  opens the system browser (OAuth + PKCE, loopback redirect). MARS never sees the Google
  password. Tokens live in the OS keychain; Disconnect deletes them and stops our access.
- The Base card shows: the signed-in email, **what Google says this account can run**
  (eligible runtime specs), a **Start Colab Base** button, and this plain line:
  *"Availability and compute units are managed by Google. MARS cannot see your remaining
  compute units."* A link opens Google's Colab page.
- Start is always a click. MARS never starts a Colab runtime at launch or in the
  background. One Colab Base per account at first. Idle auto-stop (15 / 30 / 60 minutes,
  default 30) and a **Stop cloud Bases** kill switch.
- While running, the Colab Base appears in **Run on**, in the sidebar Bases list and in
  the Mission Map. Drones can use it with an approval gate and time limit.
- What a user can do with it: run Python code and small jobs with output saved as
  artifacts; upload and download workspace files with explicit approval; later (G3–G4)
  run LoRA training jobs from `@mars/training` and specialist serving on vLLM.
- Status labels are exact: "Starting…", "Ready — T4 GPU" (only if the API reports it),
  "No GPU capacity right now", "Stopped", "Account not eligible". No fake progress bars,
  no fake meter.

### Phases

| Phase | Scope | Exit check |
| --- | --- | --- |
| **G0** (spike first) | Command-line spike with the official Colab API: sign in, `runtimespecs.list`, create a runtime, connect through `connectionInfo`, run `nvidia-smi`, stop. | Works from our Google Cloud project on a normal AI-plan account; the AI-plan Colab benefit is honored through the API (not only the web); allowlist and quota needs are known. If any of this fails, park the feature and report why. This gate runs before any G1 promise. |
| **G1** (Wave 2) | Desktop account UI, eligibility list, connect/disconnect, Bases card (demo with a fake Colab API in tests). | Fake-server tests; tokens never in logs or state; disconnect removes access. |
| **G2** (Wave 2) | Host client: start/stop, code run with output, file transfer, idle stop, limits, audit. | Fake API end-to-end; a lost start is not retried; stop always works. |
| **G3** (Wave 3) | Rover tools on the Colab Base (run, upload, download, list) with approvals; map node. | Offline tests with fake Jupyter; approval gate test. |
| **G4** (later) | Training and specialist bridge: `@mars/training` and vLLM on the Colab Base. | Offline tests; one live plumbing run when a GPU is available. |

**Are we ready?** The UI and harness are normal work. The open items are on Google's
side: the allowlist/quota check, the beta API, the web-only wording and the entitlement
gap. G0 answers those before we make the feature a promise. Start with G0. If it fails,
the rest of Bases still works and the Colab Base waits.

---

## 7. Order of work

Waves are order, not dates. Each wave ends with tests, screenshots for UI, and a doc.

| Wave | Name | Contents |
| --- | --- | --- |
| **1** | Names and windows | New names in UI copy and docs; Rovers R0 and Drones D0 (demo Rover, Drone list, Stop all); View tools V0 (presets, cards, undo, switch); Mission Map M0 (demo graph, replay); Bases B0 (screens + protocol doc); Colab G0 spike beside the rest. All demo-visible and testable now. |
| **2** | First real connections | Desktop ↔ host bridge X0–X1; Rovers R1, Drones D1 (real delegated children in the tree); View V1 (contract + tools); Mission Map M1 (live projection); Bases B1–B2 (worker, join check, files, execute, local consent); Skydive S0–S1 (session engine + desktop surface); Colab G1–G2 if G0 passes. |
| **3** | Anywhere | Bases B3–B4 (relay, installers, Run on picker, parallel Bases); Map M2 (Bases layer, Fleet view); Colab G3; View V2; Rovers R2–R3, Drones D2; bridge X2; Skydive S2 (real screen, input and overlay drivers); approval inbox; Outpost search. |
| **4** | Fleet | Schedules and triggers, Fleet alerts, richer cards (V3), Colab training G4, shared Outposts, Drones D3, Skydive S3 (live loop with a Rover), and the highest-value items marked Later in §8. |

### Rovers and Drones (`R` and `D` phases)

| Phase | Scope | Exit check |
| --- | --- | --- |
| **R0** (Wave 1) | Rust desktop: Rover model (name, icon, model, tools, approval defaults, view style); Rover picker on New Outpost; the Outpost header shows its Rover; demo Rovers. | Shots and state tests; a new Outpost starts with its Rover's defaults. |
| **R1** (Wave 2) | Host Rover config (`mars.rovers/v1`) in host state. Tools and approval defaults map onto the existing task launch options. No new loop. | Offline tests; new Outposts get the defaults; existing Outposts keep their snapshot. |
| **D0** (Wave 1) | Rust desktop: Drones list in the Outpost and in the board preset; Stop all (demo). | Shots and state tests. |
| **D1** (Wave 2) | Drone tree from real delegated child sessions: status, link to the brief, stop. Read-only projection over existing data. | A delegated child session shows under its Outpost; stop calls the existing cancel path. |
| **R2** (Wave 3) | Rover library (starter Rovers), Save as Rover, Rover handoff. | A saved Rover reproduces its model, tools, defaults and view style. |
| **R3** (Wave 3) | Rover memory (visible and editable), Rover inbox for results that need you. | Every stored Rover fact can be seen, edited and deleted. |
| **D2** (Wave 3) | Drone briefs, per-Drone budget and time caps, promote a Drone to an Outpost, parallel Drones on Bases. | Two Drones run on two Bases; budget holds come from the shared Outpost budget. |
| **D3** (Wave 4) | Drone to Drone messages, Drone replay on the Mission Map. | Bounded handoffs; no runaway chatter. |

### Desktop ↔ host bridge (`X` phases)

The bridge is how the Rust desktop talks to the local workbench host. It follows the
existing client rules: loopback bind only, bearer token, no `Origin` header, strict
schemas from `packages/contracts` mirrored with a schema-hash test, no remote binding.
The token lives in the OS keychain (or a 0600 connection file) and never in logs, state or
error text.

| Phase | Scope | Exit check |
| --- | --- | --- |
| **X0** (Wave 2) | Loopback RPC client; read the token; `workbench.describe`; read methods (`tasks.list/inspect/events/artifact/diff`); schema version check. | The desktop lists real Outposts from the local host; the token never appears in logs. |
| **X1** (Wave 2) | Mutations the new features need (create/start/steer/cancel); event stream with a resume cursor. | An Outpost is created and watched end to end against the local host. |
| **X2** (Wave 3) | Failure states and reconnect: host offline, token rejected, version mismatch, host restarted. Each says what to do next. | Kill and restart tests; stale data is never shown as live. |

Wave 1 needs no live service. Waves 2–3 depend on X0–X1 and, for the relay, a hosting
decision.

### Skydive (`S` phases)

Skydive is live computer use like ChatGPT Skydive (screen stream, input control, voice,
overlays, confirmations, instant Stop). Full design, safety rules and architecture are in
§4A and [SKYDIVE.md](SKYDIVE.md). The phase table in §4A decides the order; in short:

| Phase | Wave | Scope | Exit check |
| --- | --- | --- | --- |
| **S0** | 2 | Session engine core in Rust (`skydive.rs`): consent, state machine, frame mailbox, action guard, confirmations, overlays, rate limits, audit, approved-action queue. | Offline tests for the engine safety rules; no OS capture/input; audio and input watcher are S2–S3. |
| **S1** | 2 | Desktop Skydive surface: consent, session bar, confirmation card, overlay preview, Stop/Esc Esc/Pause/Resume, instruction log. | State tests and golden shots; no fake live feed. |
| **S2** | 3 | Real OS capture, input and overlay drivers; permission flow; screen-lock stop; action speed. | Real Mac and Windows run: live frames, scripted click/type, overlays, Stop and Esc twice; frames never on disk. |
| **S3** | 4 | Live model loop with a Rover: streaming screen + voice/typed input, tool calls as ActionRequests, teaching and acting modes. | One real task end to end with confirmations, interrupt and resume. |
| **S4** | later | Voice streaming, speed presets, custom instructions, multi-app polish, benchmark. | Benchmark recorded; safety tests green. |

---

## 8. The big feature list

Horizons are targets and match the wave numbers: **Now** = Waves 1–2, **Next** = Wave 3,
**Later** = Wave 4 or after, **Beyond** = moonshot or needs a new service or team. Where a
phase table exists (§3–§7), the phase table decides the order.
Sizes: S (< 1 day), M (2–4 days), L (1–2 weeks), XL (> 2 weeks). Sizes are rough relative
effort, not dates.
Markers: **(exists)** = the repo has a backend with offline tests; the UI or live wiring
is the work. **(partly exists)** = some pieces exist, others do not.

The main workstreams are detailed with phases in §3–§7. They are not repeated here, so
there is one place to update them.

| Main workstream | Phases and exit checks | Waves |
| --- | --- | --- |
| **Rovers and Drones** (names §1) | §7, R and D phases | R0/D0 Wave 1 · R1/D1 Wave 2 · R2–R3/D2 Wave 3 · D3 later |
| **View tools** (layout, cards, undo, consent) | §3 | V0 Wave 1 · V1 Wave 2 · V2 Wave 3 · V3 later |
| **Mission Map** (map, replay, Fleet, alerts) | §4 | M0 Wave 1 · M1 Wave 2 · M2 Wave 3 · M3 later |
| **Skydive** (live computer use: screen stream, input, voice, overlays, confirmations) | §4A, S phases | S0–S1 Wave 2 · S2 Wave 3 · S3 Wave 4 · S4 later |
| **Bases** (one-line attach, folders, execute, relay, installers) | §5 | B0 Wave 1 · B1–B2 Wave 2 · B3–B4 Wave 3 · B5 later |
| **Colab Base** (Google sign-in, eligibility, start/stop, code run, tools, training) | §6 | G0 Wave 1 · G1–G2 Wave 2 · G3 Wave 3 · G4 later |

### A. Names and identity

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 1 | Rovers / Outposts / Drones / Bases in the UI | One clear vocabulary everywhere. | Now | S |
| 2 | "New names" onboarding line | One screen explains the four words on first run. | Now | S |
| 3 | Create a Rover | Name, icon, model, tools, memory, view style and approvals. | Now | L |
| 4 | Rover library | Starter Rovers: Scout (research), Fixer (code), Scribe (writing), Keeper (ops). | Next | M |
| 5 | "Save as Rover" from an Outpost | Turn a setup that worked into a reusable bot. | Next | M |
| 6 | Rover avatars and colors | Recognizable Rovers in the sidebar, map and Drones. | Later | S |
| 7 | Outpost templates | Bug fix, research brief, review, release notes. | Next | M |

### B. Rovers

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 8 | Per-Rover tool permissions and approval defaults | A Rover that only reads cannot write by accident. | Now | M |
| 9 | Per-Rover model, effort and fallback list | Each Rover has its own brain and a cheap backup. | Next | S |
| 10 | Rover memory | Private notes plus shared team memory; visible and editable. | Next | L |
| 11 | Rover handoff | Pass an Outpost or artifact to another Rover with a short brief. | Next | M |
| 12 | Rover inbox | Results that need you: approvals, questions, finished drafts. | Next | M |
| 13 | Rover skills | Attach skills from the store; suggest one when it fits. (exists) | Later | M |
| 14 | Rover schedules | "Every Monday 9:00, write my release notes." | Later | M |
| 15 | Rover triggers | Watch a folder, repo or feed and start an Outpost. | Later | L |
| 16 | Rover voice | Push-to-talk talk with the Rover; text stays the source. | Later | L |
| 17 | Rover report card | Last N Outposts: verified, failed, cost, time. | Later | M |
| 18 | Share a Rover | Export a Rover bundle; import shows a permission diff first. | Later | M |

### C. Outposts

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 19 | Outpost search | Find text in messages, artifacts and files across Outposts. | Next | M |
| 20 | Outpost recap card | A short "where we are / next" card the Rover keeps current. | Next | M |
| 21 | Approval inbox | Every pending decision across Outposts and Drones in one list. | Next | M |
| 22 | Outpost export | Markdown/PDF bundle with messages, artifacts and receipts. | Next | M |
| 23 | Outpost tabs | Chat / files / map as tabs inside one Outpost. | Later | M |
| 24 | Fork an Outpost | Try another path from a chosen message. | Later | M |
| 25 | Unread and attention states | Quiet badges; one summary in the title bar. | Next | S |
| 26 | Keep this Outpost forever | Exempt one Outpost from the history limit. | Later | S |
| 27 | Shared Outpost snapshot | Read-only link or file of an Outpost. | Later | M |
| 28 | Multi-window Outposts | Two Outposts side by side on two screens. | Later | M |
| 29 | Quick launcher | A hotkey opens a small "ask a Rover" box from anywhere. | Later | M |
| 30 | Slash commands | `/plan`, `/review`, `/map`, `/run-on`, `/drone`. | Next | S |

### D. Drones

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 31 | Drone tree under the Outpost | See each helper, its status, cost and result. | Now | M |
| 32 | Parallel Drones | Research, code and tests at the same time. | Next | L |
| 33 | Drone brief | The exact job text shown to the user in plain words. | Next | S |
| 34 | Drone budget and time caps | Shared Outpost budget; each Drone has a ceiling. | Next | M |
| 35 | Promote a Drone to an Outpost | A helper that grew into its own job. | Next | M |
| 36 | Stop all Drones | Stop now, or finish the current step then stop. | Now | S |
| 37 | Drone to Drone messages | Bounded handoffs; no runaway chatter. | Later | L |
| 38 | Drone replay | Replay one Drone's steps on the Mission Map. | Later | S |

### E. Models, context and cost

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 39 | Model picker in the desktop | Per Outpost, with the Rover default and fallbacks. | Next | S |
| 40 | Auto routing with a reason | "Picked the free route because…" in plain words. | Next | M |
| 41 | Context meter and one-click compact | See how full the window is before it overflows. | Next | M |
| 42 | Cost ledger and caps | Per Outpost, Rover and Base; alerts before a cap. | Next | M |
| 43 | Local model health | Ollama now; llama.cpp later; hardware check. (partly exists) | Next | S |
| 44 | Image and screenshot input | Ask about a picture or a screen. | Next | M |
| 45 | Provider health page | Quotas, rate limits, retry state; no secrets. | Next | S |
| 46 | Keys in the OS keychain | Add, replace and test a key safely. | Next | M |
| 47 | Paid consent per Outpost | Price preview; consent never global. | Next | M |
| 48 | Side-by-side model compare | Ask two models the same question. | Later | M |
| 49 | Response cache toggle | Reuse repeated questions on request. | Later | M |
| 50 | Specialist answers, labeled | "Answered by your specialist." (exists) | Later | M |

### F. Tools and integrations

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 51 | MCP server manager | Add, allow per Rover, health, revoke. | Next | L |
| 52 | Browser worker, live view | A Rover browses with a guard; you see the page and action. (exists) | Later | M |
| 53 | Screen and video watch | "Look at this" with a recorded check. (exists) | Later | M |
| 54 | Terminal panel per Outpost | History, approval state and output in one place. | Next | M |
| 55 | Git panel | Branch, diff, commit (approval), open PR (explicit approval). | Next | L |
| 56 | GitHub issues as Outposts | Import an issue; link the PR back. | Next | L |
| 57 | Open in editor | Hand a file and a line to VS Code or the system editor. | Later | M |
| 58 | Drag-and-drop files | Add files, folders or screenshots to an Outpost. | Next | S |
| 59 | Calendar, mail and docs connectors | With per-Rover grants and the integration gate. | Later | L |
| 60 | Push and email notifications | Phone push; a morning digest. | Later | M |
| 61 | Signed webhooks | "Outpost finished" → POST to your URL. | Later | M |
| 62 | `mars` CLI parity | Every new feature has a CLI path. | Next | M |
| 63 | Data viewer | CSV, JSON, SQLite tables and small charts. | Next | M |
| 64 | Document writer | Markdown and PDF export; later Word. | Next | M |

### G. Memory, skills and knowledge

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 65 | Visible memory | See, edit and delete what MARS remembers. (exists) | Next | M |
| 66 | Memory proposal review | Accept or reject with a diff. (exists) | Next | S |
| 67 | Skills library | Installed, drafts, proposals, undo. (exists) | Next | M |
| 68 | Project conventions viewer | AGENTS.md, CLAUDE.md and skills found in a project. (exists) | Next | S |
| 69 | "Remember this" / "Forget this" | One-click control from chat. | Next | S |
| 70 | Outpost recaps kept over time | A short history of where the work stood. | Next | M |
| 71 | Cross-Outpost recall with sources | "Where did I see this?" with citations. | Later | M |
| 72 | Learning digest | A short weekly summary of suggested memories and skills; accept or reject only. | Later | S |
| 73 | Project knowledge graph | Ask about code structure. (exists) | Later | M |

### H. Verification, safety and trust

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 74 | Dry-run mode | Plan only, no tools, no changes. | Next | S |
| 75 | Permission receipts | Why a gate opened, what changed, by which tool. | Next | S |
| 76 | Sandbox chooser with honest labels | Docker, Base or Colab; what isolation is real. | Next | M |
| 77 | Secret scanner before remote runs | Block keys and tokens before they reach a Base or Colab. | Next | M |
| 78 | Untrusted-content labels | Mark web, file and Base text; ignore instructions inside it. | Next | L |
| 79 | Kill switch | Stop all Rovers, Drones and Bases; revoke tokens. | Next | M |
| 80 | Audit log export | JSONL of every action and approval. | Later | S |
| 81 | Sandboxed link opening | Open links from chat in a safe viewer. | Later | M |
| 82 | Signed receipt sharing | Share a verified receipt that anyone can check. (partly exists) | Later | M |
| 83 | Two-device approval | A second device confirms a dangerous action. | Beyond | L |

### I. Automation and orchestration

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 84 | Schedules for Outposts | Run a Rover or template on a cron. | Later | M |
| 85 | Triggers | File changed, git push, webhook, mail. | Later | L |
| 86 | Watchdog | Retry a failed Drone once with a new approach. | Later | M |
| 87 | Batch mode | Same prompt over many files or issues, with a results table. | Later | L |
| 88 | Workflow cards | Steps as cards, no code. | Beyond | XL |
| 89 | Team chat to Outpost | Turn a channel decision into an Outpost. (exists as fixtures) | Later | M |

### J. Collaboration

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 90 | Handoff notes | What I tried, what is left, for the next person or Rover. | Next | S |
| 91 | Comments with @Rover | Talk on a diff or artifact; a Rover can act on request. | Later | M |
| 92 | Shared Outposts with roles | View, comment, approve. | Beyond | XL |
| 93 | Rovers in team channels | Mention a Rover in a channel; it works in an Outpost. | Beyond | XL |
| 94 | Shared Bases | Team computers with scoped permissions. | Beyond | XL |

### K. Desktop feel and accessibility

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 95 | Settings search and per-setting reset | Find a control; go back to the default. | Next | S |
| 96 | Keyboard path for every new feature | Commands in the palette; no mouse-only action. | Now | M |
| 97 | Screen-reader labels and focus order | Cards, map, Bases and view changes are announced. | Next | L |
| 98 | High-contrast theme | A third theme with stricter contrast. | Later | M |
| 99 | Localization framework | Strings extracted; right-to-left support. | Later | L |
| 100 | Reduce data options | Motion, transparency and sound in one place. | Now | S |
| 101 | Menu bar extra / tray | Status, attention count, quick "New Outpost". | Later | M |
| 102 | Native notifications with actions | Open, Approve, Stop. | Next | M |
| 103 | Multi-window and state restore | Reopen exactly where you were. | Later | M |
| 104 | Onboarding for the new features | One short tour of View tools, Map and Bases. | Next | S |
| 105 | In-app help deep links | "Learn more" opens the right doc. | Later | S |
| 106 | Settings import and export | Move your setup to another computer. | Later | M |

### L. Platform, reliability and performance

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 107 | Desktop ↔ host bridge | Live data in the Rust desktop; the unlock for everything live. | Now | L |
| 108 | Offline mode | Read cached Outposts and artifacts; queue new ones. | Later | M |
| 109 | Encrypted backup and restore | Move state between computers safely. | Later | M |
| 110 | Diagnostics in the app | `mars doctor` results with clear next steps. | Next | M |
| 111 | Windows parity | Paths, worker, sandbox, installer. | Next | XL |
| 112 | Linux polish | Packaging, Wayland, tray. | Later | M |
| 113 | Performance budgets | Cold start under 1 s; map 60 fps at 500 nodes; 60 fps streaming. | Now | M |
| 114 | Opt-in crash reports | Preview before send; off by default. | Next | S |
| 115 | Feature flags per feature | Beta channel for new features. | Next | M |

### M. Training, specialists and evaluation

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 116 | Dataset from verified Outposts | Build a training set from verified patches. (exists) | Later | M |
| 117 | Train a specialist on a GPU Base | LoRA job from the UI. (partly exists) | Later | L |
| 118 | Adapter vs base verdict | A plain-language evaluation result. (exists) | Later | M |
| 119 | Prompt optimization job | GEPA from the UI. (exists) | Beyond | M |
| 120 | Benchmark runs | Harbor / Terminal-Bench from the UI. (exists) | Beyond | M |
| 121 | Harness evolution archive | Versions, champion history, rollback. (exists) | Beyond | L |

### N. Enterprise and self-hosting

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 122 | Self-hosted relay and team server | Keep all traffic in your own network. | Beyond | L |
| 123 | Single sign-on and roles | Teams with approval policies. | Beyond | XL |
| 124 | Retention and data-residency controls | Choose where data lives and how long. | Beyond | XL |
| 125 | Compliance audit export | Evidence for auditors. | Beyond | XL |

### O. Fun and identity

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 126 | Mission patches | A small collectible badge for verified Outposts. | Later | S |
| 127 | Base name suggestions | Mars place names for new Bases. | Next | S |
| 128 | Optional mission-control ambience | Off by default; quiet. | Beyond | S |

### P. Skydive (live computer use, like ChatGPT Skydive)

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 129 | Skydive session engine (consent, confirmations, overlays, rate limits, audit, action queue). | Safe, testable core rules before any OS access. (exists, S0) | Now | M |
| 130 | Skydive desktop surface (consent card, session bar, confirmation card, overlay preview, Stop, Esc Esc, Pause/Resume). | See and control the session honestly before drivers exist. (exists, S1) | Now | M |
| 131 | Screen capture driver and live frame stream (macOS 26+, then Windows). | The model sees the screen continuously, like live video. | Next | L |
| 132 | Input driver with user-input priority, approved-action queue and Esc twice. | The agent clicks, types and scrolls while you stay in control. | Next | L |
| 133 | Always-on-top overlay window (Ring, Arrow, Box, Label; dismiss; session bar). | Point at controls and answer on screen without covering Stop. | Next | M |
| 134 | Live model loop with a Rover (streaming frames, voice and typed input, tool calls). | Real Skydive tasks end to end in MARS. | Later | XL |
| 135 | Push-to-talk voice, mute control, typed input parity. | Talk or type, switch at any time. | Later | L |
| 136 | Confirm before send, share, pay, delete, install, run command or account change. | Outward and destructive steps always wait for you. (engine exists) | Now | M |
| 137 | Action speed: Deliberate, Balanced, Fast. | Slow down to follow or speed up to finish. | Later | S |
| 138 | Skydive custom instructions. | "Use Apple Mail for email" and similar preferences. | Later | S |
| 139 | Teaching mode (point and explain without using input). | Learn a tool while Skydive annotates the screen. | Next | M |
| 140 | Skydive flows on the Mission Map and session replay (no frames). | See what Skydive did, step by step, after the fact. | Later | M |

---

## 9. Non-goals for now

- Skydive means live computer use only (§4A). Do not embed the open-source network
  analyzer (skydive-project/skydive) or add its optional bridge.
- Do not watch the screen, record frames or listen to the microphone unless a Skydive
  session is on with explicit per-session consent. Never retain frames or audio.
- Do not let Skydive send, share, pay, delete, install or run a command without a fresh
  user approval. Never type into secure input fields or control password managers.
- Do not use unofficial Colab endpoints, browser-session scraping, account pools or shared
  accounts. Official API, own account, or nothing.
- Do not let an agent change the theme, text size, permissions, checks or verdicts.
- Do not render agent-authored HTML, CSS or JavaScript in the app.
- Do not give a Base the whole disk by default, and never run worker commands as root.
- Do not accept a Base connection that did not pass the host-key pin check from the join
  line.
- Do not start cloud GPU runtimes automatically or hide their cost or limits.
- Do not show a compute-unit meter or an AI-plan tier the API cannot verify.

---

## 10. Risks and open questions

**Risks**

| Risk | Answer |
| --- | --- |
| View tools flicker or hide evidence. | Fixed primitives, one transition per reply, no hiding of messages or gates, undo, golden shots. |
| Remote code execution on a Base is the highest-risk feature. | Reuse the verified remote-workspace contract; host-key pin in the join line; folder consent on the Base; least-privilege folders; kill switch; audits; no root. |
| A fake host on a local network tricks a new Base. | The join line pins the host identity key; the worker checks it before sending the secret; the safety phrase is checked before any access; a changed host key needs a new pairing. |
| Relay becomes a hosted service to run and pay for. | Decide in Q4. Direct/LAN plus user tunnels work in B1–B2; the relay is a later option. |
| Colab API allowlist, quota or web-only benefits block third-party clients. | G0 spike first, before any promise; it includes whether AI-plan Colab benefits work through the API; park cleanly if blocked. |
| "Google AI plan GPU" is not guaranteed or visible. | Gate on API eligibility; honest labels; no balance meter; link to Google. |
| Map becomes unreadable at scale. | Stable layered layout, clusters, filters, a real benchmark in M0. |
| Scope is large. | Waves, small PRs, and a strict "demo first, live after the bridge" order. |
| Skydive controls the wrong app or clicks the wrong control. | Deterministic bounds in the engine; user input pauses the agent (S2 watcher); Stop always works (button, Esc twice also while paused); fresh confirmation before outward or destructive steps; blocked apps and secure fields; queued and approved actions are re-checked against context and the time limit before the driver sees them. |
| Screen frames or audio leak or are retained. | Frames live in one in-memory mailbox and are never serialized, logged, audited or persisted; tests assert bytes are absent from Debug, serde and audit; the UI labels the capture state. |
| OS screen-capture or accessibility permission is refused or differs by OS. | S2 adds a per-OS permission flow; without permission Skydive stays in preview mode and says so. |

**Questions for you (answer in the approval):**

1. **Skydive (answered 1 January 2027):** you meant ChatGPT Skydive: live screen
   vision, voice or typing, cursor and keyboard control, overlays, interrupt and stop.
   The plan is rewritten in §4A. Mission Map stays as its own feature (§4), and the
   open-source network analyzer is removed from the plan.
2. **Names:** Rover = bot, Outpost = top-level session, Drone = sub-session, Base =
   computer or Colab GPU. Is an "Outpost" only the top-level session, with "Drone" for
   every sub-session? (That is how the plan uses them.)
3. **View default:** I recommend "Let this Rover adapt the view" **on** for new Outposts,
   with the header chip, one-click undo and a setting to default it off. Or should it
   default off?
4. **Bases network:** Is a hosted MARS relay acceptable for "one line on any computer"
   across the internet? Or do we start with same-network plus your own tunnel (WireGuard,
   Tailscale, SSH) and decide the relay later?
5. **Colab G0:** Do you have a Google Cloud project I can use for the OAuth client and
   Colab API enablement when we get there? G0 cannot run without one.
6. **Base folder default:** the plan grants only the folder where the command ran, and
   any more folders need a yes on that computer. Good?
7. **"Bases" covers Colab:** a Colab GPU is a kind of Base (Colab Base). Good?
8. **Other GPU clouds:** keep "other GPU clouds with your own key" in the Beyond list, or
   cut it?

---

## 11. Approval checklist

- [x] Names: Rovers, Outposts, Drones, Bases, Mission Map — as defined in §1.
- [x] View tools: scope, tools, limits and the quality bar in §3.
- [x] Mission Map: native build, no embedded network analyzer (§4).
- [x] Skydive: live computer use like ChatGPT Skydive, staged S0–S4 with safety rules (§4A).
- [x] Bases: one-time join key, host-key pin, folder consent, direct first then relay (§5).
- [x] Colab Base: official API, G0 spike first, honest labels (§6).
- [x] Order of work: Waves 1–4 and the R/D/X phase tables (§7).
- [x] Feature list: mark anything to cut, raise or move (§8).
- [x] Answers to the questions in §10.

When you approve, work starts with Wave 1: names in the UI, Rovers R0 and Drones D0,
View tools V0, Mission Map M0, Bases screens and protocol doc, and the Colab G0 spike
beside them.

---

## 12. Sources

Checked 1 January 2027.

- Skydive (live computer use): [Meet Skydive](https://openai.com/index/meet-skydive)
  (14 December 2026; Windows update 18 December 2026),
  [Using Skydive on Mac and Windows](https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows),
  [Skydive — ChatGPT Learn](https://learn.chatgpt.com/docs/features/skydive),
  [ChatGPT release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes),
  [GPT-6.1 Terra system card, Skydive appendix](https://deploymentsafety.openai.com/gpt-6-1-terra/skydive).
- Skydive (open-source network analyzer, no longer part of the plan):
  [repository](https://github.com/skydive-project/skydive) (Apache-2.0).
- Google Colab in Google AI plans:
  [Google Developers Blog, 22 September 2026](https://developers.googleblog.com/colab-is-now-part-of-your-google-ai-plan),
  [Google AI plans](https://one.google.com/about/google-ai-plans),
  [Google AI Plus benefits](https://support.google.com/googleone/answer/16882689),
  [Google AI Pro benefits](https://support.google.com/googleone/answer/14534406),
  [Google One benefit restrictions](https://support.google.com/googleone/answer/16105039),
  [Colab FAQ](https://research.google.com/colaboratory/faq.html).
- Colab API:
  [REST reference (v1beta)](https://developers.google.com/colab/api/reference/rest),
  [runtimes.create](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes/create),
  [runtimespecs.list](https://developers.google.com/colab/api/reference/rest/v1beta/runtimespecs/list),
  [getSubscription](https://developers.google.com/colab/api/reference/rest/v1beta/TopLevel/getSubscription),
  [hosted MCP reference](https://developers.google.com/colab/api/reference/mcp),
  [announcement, 16 November 2026](https://medium.com/google-colab/the-google-colab-api-and-mcp-endpoint-for-developers-and-agents-65cfef497056),
  [official Colab CLI](https://github.com/googlecolab/google-colab-cli).
- Google sign-in and terms:
  [OAuth for desktop apps](https://developers.google.com/identity/protocols/oauth2/native-app),
  [OAuth scopes](https://developers.google.com/identity/protocols/oauth2/scopes),
  [Colab Additional Terms](https://research.google.com/colaboratory/tos_v6.html).
- Repo sources: `SECURITY_MODEL.md`, `documentation/REMOTE_WORKSPACE.md`,
  `documentation/MASTER_SPECIFICATION.md`, `apps/desktop/README.md`,
  `documentation/desktop-rs/UX_PRINCIPLES.md`.
