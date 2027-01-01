# MARS product plan: Rovers, Outposts, Drones, Bases and the Mission Map

**Status:** Draft for approval · 1 January 2027 · No app code changed by this plan.

This is the mega plan. It gives the new names, four big features, the order of work, and a large list of features for now and later. Read it, then approve it or mark what to change (§11).

Short answers to the three questions in the request:

- **Are we ready to build a Skydive-like feature?** Yes, if we build a MARS-native
  Mission Map. No, if we embed the open-source Skydive analyzer: it is a server/network
  operations tool with a heavy stack and a slow release cadence, and it solves a different
  problem (§4).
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
in the OS keychain, same schemas). That bridge is Wave 2 and is the unlock for every live
feature in this plan.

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

| Card | Shows | Limits |
| --- | --- | --- |
| `plan` | Checklist with todo / doing / done. | 30 items, 120 chars each. |
| `steps` | Timeline of Outpost events. | 50 events. |
| `files` | Changed files and +/- counts; a diff opens in the preview card. | 200 files. |
| `preview` | One host-verified artifact (markdown, code, JSON, patch; later image, PDF, table). | One artifact. |
| `checks` | Required host checks, state and duration. | 20 checks; log opens in the normal inspector. |
| `table` | Small typed table. | 50 rows × 6 columns. |
| `chart` | Bar or line chart from typed numbers. | 40 points. |
| `note` | Short text. | 500 chars. |
| `links` | Links to artifacts or internal routes only. | 12 links. |

The first card components already exist as the Generative UI registry in the Electron
shell (`PlanChecklist`, `CommandPreview`, `VerificationSummary`, `FileChangeSummary`).
The Rust desktop gets one renderer for the same typed cards.

**Tools (working names):**

| Tool | Type | What it does |
| --- | --- | --- |
| `mars_view_read` | Read | Returns the current preset, open slots, card registry and limits. |
| `mars_view_layout` | Write | Sets the preset and the order of cards in the panel. |
| `mars_view_pin` | Write | Adds or replaces one card by kind and typed data. |
| `mars_view_unpin` | Write | Removes one card. |
| `mars_view_open` | Write | Opens a named artifact in the preview. |
| `mars_view_reset` | Write | Returns the Outpost to the user's default view. |

All view writes are Outpost-scoped. They need no file approval, but each one is recorded
in the Outpost event log with a plain summary ("Rover pinned the plan and opened the
diff"). Limit: 4 changes per reply, coalesced into one transition. One undo step per
reply.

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

## 4. Mission Map: a Skydive-style view of MARS work

**Which Skydive I mean.** The open-source
[skydive-project/skydive](https://github.com/skydive-project/skydive): a real-time
network topology and protocol analyzer (Apache-2.0). Agents on each host collect network
nodes and packet flows; an analyzer stores them (Elasticsearch) and serves a live graph
that you query with Gremlin ([docs](https://skydive.network/documentation)). Its latest
tagged release is v0.28.0 (August 2021); the repository is not archived but moves slowly.
If you meant a different product, say so; the recommendation below does not depend on it.

### Should we embed Skydive?

**No.** Three reasons:

1. **Wrong stack for a desktop app.** It needs an analyzer, an agent per host, etcd,
   Elasticsearch, libpcap and elevated privileges. That is an operator stack, and the
   desktop app should not carry it.
2. **Wrong layer.** It maps interfaces, bridges, namespaces and packets (L2–L4). Our users
   want to see what Rovers and Drones are doing, which Base ran what, and where a result
   came from. That is a graph of work, not a graph of packets.
3. **Maintenance.** Its release cadence is slow. Adopting it means owning fixes and a Go
   code base beside our Rust desktop and TypeScript host.

**What we take from it:** the best ideas. A live graph of nodes and edges; "flows" recorded
on every edge; history; time travel; a query surface; a clear visual language. We build
those natively for MARS.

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
| **M4** (beyond) | Optional bridge: show a user-run Skydive server's network topology as a separate layer (read-only, via its API). | Only if users ask for network debugging. |

**Are we ready?** For M0–M3, yes: the event journal, the task store and the provider
contract already exist. The hard parts are legibility and layout stability, and the plan
answers both. For embedding upstream Skydive, no, and we should not try.

---

## 5. Bases: attach any computer with one line

**The goal.** Make "run this on my other computer" as easy as pasting one line in a
terminal. A Base is a worker node: a small MARS worker process on that computer that lets
Outposts and Drones read and write granted folders and run approved commands there, as if
the agent ran locally. The Outpost's brain and state stay in the MARS host. A new Outpost
or Drone can choose a Base the way it chooses a model.

### The command and the key

The example key in the request (`2081mars7163example9key9284`) is readable and short.
That is not safe for remote control. The real key is generated, high entropy and
one-time:

```text
> mars worker start mars-join-7kq2-x9fd-3mzp-8rtw
```

- The join key has at least 128 bits of randomness, is grouped for reading, expires after
  15 minutes and works once. After the exchange the worker gets its own credential and
  the join key is burned. The desktop can cancel a key.
- If MARS is not installed on that computer, the desktop also shows a one-line bootstrap
  (downloads the signed worker, then starts it with the key):

  ```text
  curl -fsSL https://<mars-download-host>/worker.sh | sh -s -- mars-join-7kq2-x9fd-3mzp-8rtw
  ```

  The final domain and the signed binaries are part of B3 (below). Windows gets a
  PowerShell one-liner. The bootstrap script is served over TLS from one fixed host and
  only downloads and checks the worker; the worker binary's signature and digest are
  verified before it runs. A stricter path (download, check the published SHA-256, then
  run) is printed beside it.
- Both screens show a short safety phrase after the exchange ("amber-fox-42"). If the
  phrases differ, stop and revoke the Base.

### Pairing flow

1. Desktop: **Settings → Bases → Add a Base → Another computer**. The host creates a join
   key and shows the one line and a countdown.
2. On the other computer: run the line. The worker starts in the current folder and checks
   OS, architecture and its signed build.
3. The worker connects **outbound** to the host. Nothing listens on the other computer.
4. The desktop shows the Base as **Online**, with name, OS and the granted folder.
5. In an Outpost or new task, pick **Run on: Studio Mac**. Rovers and Drones get the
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
  local network with TLS. This works on the same Wi-Fi and for tests.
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
| **B0** (Wave 1) | Desktop Bases settings and Add-a-Base flow on demo data; protocol + threat-model doc. | Shots and state tests; protocol doc reviewed. |
| **B1** (Wave 2) | Host + worker, join key, direct connect; Read/Write/diff with hash-verified trees; audit log. | Two local processes attach; shared conformance suite passes; lost start is not retried. |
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
| Google AI Pro — $19.99 | 200 | Expanded accelerator access, longer runtimes |
| Google AI Ultra 5x — $99.99 | 1,000 | Premium GPU access, longer background runs |
| Google AI Ultra 20x — $199.99 | 2,000 | Same Ultra benefits |

Important limits, in Google's own documents: these are **shared managed Colab runtimes,
not a reserved GPU**. Accelerator type, capacity and machine lifetime can vary and are
not guaranteed. Compute units are not visible through the public API. The Colab benefits
do not apply to free trials, storage-only plans, or places where paid Colab is not
available.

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
  only the Colab tier (free / Pro / Pro+), not AI Pro or Ultra, and there is no
  compute-unit balance endpoint. So MARS must gate on **eligibility the API reports**
  (runtime specs and create) and must never claim "you are on Google AI Pro".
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
| **G0** (spike first) | Command-line spike with the official Colab API: sign in, `runtimespecs.list`, create a runtime, connect through `connectionInfo`, run `nvidia-smi`, stop. | Works from our Google Cloud project on a normal AI-plan account, or we park this feature and report why. This gate runs before any G1 promise. |
| **G1** (Wave 2) | Desktop account UI, eligibility list, connect/disconnect, Bases card (demo with a fake Colab API in tests). | Fake-server tests; tokens never in logs or state; disconnect removes access. |
| **G2** (Wave 2) | Host client: start/stop, code run with output, file transfer, idle stop, limits, audit. | Fake API end-to-end; a lost start is not retried; stop always works. |
| **G3** (Wave 3) | Rover tools on the Colab Base (run, upload, download, list) with approvals; map node. | Offline tests with fake Jupyter; approval gate test. |
| **G4** (later) | Training and specialist bridge: `@mars/training` and vLLM on the Colab Base. | Offline tests; one live plumbing run when a GPU is available. |

**Are we ready?** The UI and harness are normal work. The open item is Google's side:
the allowlist/quota check, the beta API, and the entitlement gap. G0 answers all three in
days, not weeks. Start with G0. If it fails, the rest of Bases still works and the Colab
Base waits.

---

## 7. Order of work

Waves are order, not dates. Each wave ends with tests, screenshots for UI, and a doc.

| Wave | Name | Contents |
| --- | --- | --- |
| **1** | Names and windows | New names in UI copy and docs; View tools V0 (presets, cards, undo, switch); Mission Map M0 (demo graph, replay); Bases B0 (screens + protocol doc); Colab G0 spike beside the rest. All demo-visible and testable now. |
| **2** | First real connections | Desktop ↔ host bridge; View V1 (contract + tools); Mission Map M1 (live projection); Bases B1–B2 (worker, join key, files, execute, local consent); Colab G1–G2 if G0 passes. |
| **3** | Anywhere | Bases B3–B4 (relay, installers, Run on picker, parallel Bases); Map M2 (Bases layer, Fleet view); Colab G3; View V2 (Rover preferences); approval inbox; Outpost search. |
| **4** | Fleet | Schedules and triggers, Fleet alerts, richer cards, training/serving on a Colab Base, shared Outposts, and the highest-value items from §8 marked Later. |

Wave 1 needs no live service. Waves 2–3 depend on the desktop ↔ host bridge and, for the
relay, a hosting decision.

---

## 8. The big feature list

Horizons: **Now** = Waves 1–2 · **Next** = Wave 3 · **Later** = after the four big
features work end to end · **Beyond** = moonshot or needs a new service or team.
Sizes: S (< 1 day), M (2–4 days), L (1–2 weeks), XL (> 2 weeks). Sizes are rough relative
effort, not dates. "(exists)" means the repo already has a backend for it, usually with
offline tests only; the work is to surface it in the Rust desktop or make it live.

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
| 9 | Per-Rover model, effort and fallback list | Each Rover has its own brain and cheap backup. | Next | S |
| 10 | Rover memory | Private notes plus shared team memory; visible and editable. | Next | L |
| 11 | Rover handoff | Pass an Outpost or artifact to another Rover with a short brief. | Next | M |
| 12 | Rover inbox | Results that need you: approvals, questions, finished drafts. | Next | M |
| 13 | Rover skills | Attach skills from the store; suggest one when it fits. (exists, needs UI) | Later | M |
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
| 31 | Drone tree under the Outpost | See each helper, its status, cost and result. | Next | M |
| 32 | Parallel Drones | Research, code and tests at the same time. | Next | L |
| 33 | Drone brief | The exact job text shown to the user in plain words. | Next | S |
| 34 | Drone budget and time caps | Shared Outpost budget; each Drone has a ceiling. | Next | M |
| 35 | Promote a Drone to an Outpost | A helper that grew into its own job. | Next | M |
| 36 | Stop all Drones | Stop now, or finish the current step then stop. | Now | S |
| 37 | Drone to Drone messages | Bounded handoffs; no runaway chatter. | Later | L |
| 38 | Drone replay | Replay one Drone's steps on the Mission Map. | Later | S |

### E. View tools and the interface

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 39 | View presets (chat, workbench, review, board, focus) | The Outpost fits the job. | Now | M |
| 40 | Pinned cards (9 kinds) | Plan, files, checks and more beside the chat. | Now | L |
| 41 | Undo, reset and the "View set by Rover" chip | The user stays in control. | Now | S |
| 42 | Per-Outpost "Let this Rover adapt the view" switch | Consent, visible and reversible. | Now | S |
| 43 | View change history | Who changed what, when, with a link to the event. | Now | S |
| 44 | Pin a reply or artifact by hand | The user can pin too. | Next | S |
| 45 | "Use this layout for this Rover" | Remember a layout the user likes. | Next | S |
| 46 | More cards: image, PDF, side-by-side diff, dataset, terminal | More jobs fit on screen. | Later | L |
| 47 | Board preset | Outpost kanban of tasks and Drones. | Later | M |
| 48 | Presentation walk | Turn an Outpost into a read-only slide walk. | Later | M |
| 49 | Content-fit widths | Wide diff or table opens in the review preset automatically. | Later | M |
| 50 | View tool tests and golden shots | Every preset stays pixel-checked. | Now | S |

### F. Mission Map (Skydive-style)

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 51 | Outpost map | Live graph of one Outpost: Rovers, Drones, tools, checks. | Now | L |
| 52 | Replay scrubber | Move through time and watch the Outpost again. | Now | L |
| 53 | Flow inspector | Click an edge: what, when, how long, tokens, cost. | Now | M |
| 54 | Filters and search | By Rover, Base, tool, status or label text. | Now | S |
| 55 | Live "Now" mode | Optional follow of current work, motion-safe. | Next | M |
| 56 | Fleet map | All Outposts, grouped by Base and Rover; clusters above 200 nodes. | Next | L |
| 57 | Map alerts | Stuck Drone, failed check, Base offline, budget near cap. | Later | M |
| 58 | Map export | PNG, SVG or JSON, redacted like events. | Later | S |
| 59 | Optional Skydive layer | Show a user-run Skydive server's network topology, read-only. | Beyond | L |
| 60 | Opt-in Base network metadata | Flow metadata from a Base; never packet payloads. | Beyond | XL |

### G. Bases

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 61 | Add a Base with one line and a one-time key | Attach a computer in a minute. | Now (UI) / Next | L |
| 62 | Bases settings | Status, OS, folders, policy, last seen, Revoke. | Now | M |
| 63 | Folder grants with local consent | The person at that computer says yes. | Next | M |
| 64 | Run on picker | Choose This computer, a Base or a Colab Base. | Next | M |
| 65 | Hash-verified remote files | Read, write, diff, checkpoints; the host never trusts the Base's word. | Next | L |
| 66 | Execute with desktop approval | Commands run only through the Execute gate. | Next | L |
| 67 | "Ask on this computer" mode | A second yes on the Base for sensitive actions. | Next | M |
| 68 | Stop everything on a Base | One button stops all commands and pauses the Base. | Next | S |
| 69 | Relay for any network | Outbound-only connection, end-to-end encrypted, self-host option. | Next | XL |
| 70 | Signed one-line installer | macOS, Linux, Windows worker builds. | Next | L |
| 71 | Parallel Bases | Two Drones, two computers, one Outpost. | Next | L |
| 72 | Base activity and audit | What ran there, when, by which Outpost. | Later | M |
| 73 | Docker sandbox on a Base | When Docker exists; honest "no OS isolation" otherwise. | Later | L |
| 74 | Copy between Bases | Explicit, approved, hash-checked file copy. | Later | M |
| 75 | SSH Base | Attach a server without installing a worker. | Beyond | L |
| 76 | See a Base's screen | Opt-in screen view through Watch. | Beyond | XL |

### H. Google Colab Base

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 77 | Google account connect (official OAuth) | A safe sign-in; tokens in the keychain. | Next | M |
| 78 | Eligibility view | What Google says this account can run. | Next | S |
| 79 | Start and stop Colab Base | A GPU Base in one click; idle auto-stop; kill switch. | Next | L |
| 80 | Run code and files on the Colab Base | Outputs and artifacts come back to the Outpost. | Next | L |
| 81 | Rover tools on the Colab Base | Run, upload, download, list, with approvals. | Later | M |
| 82 | One-click training job | `@mars/training` on the Colab Base. | Later | L |
| 83 | Specialist serving on the Colab Base | vLLM on a GPU Base. (exists, offline only) | Beyond | XL |
| 84 | GPU job queue and caps | Time and spend limits, honest status labels. | Later | M |
| 85 | Other GPU clouds with your own key | Same Base contract, other providers. | Beyond | XL |

### I. Models, context and cost

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 86 | Model picker in the desktop | Per Outpost, with the Rover default and fallbacks. | Next | S |
| 87 | Auto routing with a reason | "Picked the free route because…" shown in plain words. | Next | M |
| 88 | Context meter and one-click compact | See how full the window is before it overflows. | Next | M |
| 89 | Cost ledger and caps | Per Outpost, Rover and Base; alerts before a cap. | Next | M |
| 90 | Local model health | Ollama now; llama.cpp later; hardware check. (partly exists) | Next | S |
| 91 | Image and screenshot input | Ask about a picture or a screen. | Next | M |
| 92 | Provider health page | Quotas, rate limits, retry state; no secrets. | Next | S |
| 93 | Keys in the OS keychain | Add, replace and test a key safely. | Next | M |
| 94 | Paid consent per Outpost | Price preview; consent never global. | Next | M |
| 95 | Side-by-side model compare | Ask two models the same question. | Later | M |
| 96 | Response cache toggle | Reuse repeated questions on request. | Later | M |
| 97 | Specialist answers, labeled | "Answered by your specialist." (exists, offline only) | Later | M |

### J. Tools and integrations

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 98 | MCP server manager | Add, allow per Rover, health, revoke. | Next | L |
| 99 | Browser worker, live view | A Rover browses with a guard; you see the page and action. (exists, needs UI) | Later | M |
| 100 | Screen and video watch | "Look at this" with a recorded check. (exists, needs UI) | Later | M |
| 101 | Terminal panel per Outpost | History, approval state and output in one place. | Next | M |
| 102 | Git panel | Branch, diff, commit (approval), open PR (explicit approval). | Next | L |
| 103 | GitHub issues as Outposts | Import an issue; link the PR back. | Next | L |
| 104 | Open in VS Code | Jump to the exact file and line. (exists, needs UI) | Next | S |
| 105 | Drag-and-drop files | Add files, folders or screenshots to an Outpost. | Next | S |
| 106 | Calendar, mail and docs connectors | With per-Rover grants and the integration gate. | Later | L |
| 107 | Push and email notifications | Phone push; a morning digest. | Later | M |
| 108 | Signed webhooks | "Outpost finished" → POST to your URL. | Later | M |
| 109 | `mars` CLI parity | Every new feature has a CLI path. | Next | M |
| 110 | Data viewer | CSV, JSON, SQLite tables and small charts. | Next | M |
| 111 | Document writer | Markdown and PDF export; later Word. | Next | M |

### K. Memory, skills and knowledge

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 112 | Visible memory | See, edit and delete what MARS remembers. (exists, needs UI) | Next | M |
| 113 | Memory proposal review | Accept or reject with a diff. (exists, needs UI) | Next | S |
| 114 | Skills library | Installed, drafts, proposals, undo. (exists, needs UI) | Next | M |
| 115 | Project conventions viewer | AGENTS.md, CLAUDE.md and skills found in a project. (exists) | Next | S |
| 116 | "Remember this" / "Forget this" | One-click control from chat. | Next | S |
| 117 | Outpost recaps kept over time | A short history of where the work stood. | Next | M |
| 118 | Cross-Outpost recall with sources | "Where did I see this?" with citations. | Later | M |
| 119 | Weekly learning digest | Suggested skills and memories; proposals only. (exists, needs UI) | Later | M |
| 120 | Project knowledge graph | Ask about code structure. (exists, offline only) | Later | M |

### L. Verification, safety and trust

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 121 | Dry-run mode | Plan only, no tools, no changes. | Next | S |
| 122 | Permission receipts | Why a gate opened, what changed, by which tool. | Next | S |
| 123 | Sandbox chooser with honest labels | Docker, Base or Colab; what isolation is real. | Next | M |
| 124 | Secret scanner before remote runs | Block keys and tokens before they reach a Base or Colab. | Next | M |
| 125 | Untrusted-content labels | Mark web, file and Base text; ignore instructions inside it. | Next | L |
| 126 | Kill switch | Stop all Rovers, Drones and Bases; revoke tokens. | Next | M |
| 127 | Audit log export | JSONL of every action and approval. | Later | S |
| 128 | Sandboxed link opening | Open links from chat in a safe viewer. | Later | M |
| 129 | Signed receipt sharing | Share a verified receipt that anyone can check. (partly exists) | Later | M |
| 130 | Two-device approval | A second device confirms a dangerous action. | Beyond | L |

### M. Automation and orchestration

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 131 | Schedules for Outposts | Run a Rover or template on a cron. | Later | M |
| 132 | Triggers | File changed, git push, webhook, mail. | Later | L |
| 133 | Watchdog | Retry a failed Drone once with a new approach. | Later | M |
| 134 | Batch mode | Same prompt over many files or issues, with a results table. | Later | L |
| 135 | Workflow cards | Steps as cards, no code. | Beyond | XL |
| 136 | Team chat to Outpost | Turn a channel decision into an Outpost. (exists as fixtures) | Later | M |

### N. Collaboration

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 137 | Handoff notes | What I tried, what is left, for the next person or Rover. | Next | S |
| 138 | Comments with @Rover | Talk on a diff or artifact; a Rover can act on request. | Later | M |
| 139 | Shared Outposts with roles | View, comment, approve. | Beyond | XL |
| 140 | Rovers in team channels | Mention a Rover in a channel; it works in an Outpost. | Beyond | XL |
| 141 | Shared Bases | Team computers with scoped permissions. | Beyond | XL |

### O. Desktop feel and accessibility

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 142 | Settings search and per-setting reset | Find a control; go back to the default. | Next | S |
| 143 | Keyboard path for every new feature | Commands in the palette; no mouse-only action. | Now | M |
| 144 | Screen-reader labels and focus order | Cards, map, Bases and view changes are announced. | Next | L |
| 145 | High-contrast theme | A third theme with stricter contrast. | Later | M |
| 146 | Localization framework | Strings extracted; right-to-left support. | Later | L |
| 147 | Reduce data options | Motion, transparency and sound in one place. | Now | S |
| 148 | Menu bar extra / tray | Status, attention count, quick "New Outpost". | Later | M |
| 149 | Native notifications with actions | Open, Approve, Stop. | Next | M |
| 150 | Multi-window and state restore | Reopen exactly where you were. | Later | M |
| 151 | Onboarding for the new features | One short tour of View tools, Map and Bases. | Next | S |
| 152 | In-app help deep links | "Learn more" opens the right doc. | Later | S |
| 153 | Settings import and export | Move your setup to another computer. | Later | M |

### P. Platform, reliability and performance

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 154 | Desktop ↔ host bridge | Live data in the Rust desktop. The unlock for everything live. | Now | L |
| 155 | Offline mode | Read cached Outposts and artifacts; queue new ones. | Later | M |
| 156 | Encrypted backup and restore | Move state between computers safely. | Later | M |
| 157 | Diagnostics in the app | `mars doctor` results with clear next steps. | Next | M |
| 158 | Windows parity | Paths, worker, sandbox, installer. | Next | XL |
| 159 | Linux polish | Packaging, Wayland, tray. | Later | M |
| 160 | Performance budgets | Cold start under 1 s; map 60 fps at 500 nodes; 60 fps streaming. | Now | M |
| 161 | Opt-in crash reports | Preview before send; off by default. | Next | S |
| 162 | Feature flags per feature | Beta channel for new features. | Next | M |

### Q. Training, specialists and evaluation

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 163 | Dataset from verified Outposts | Build a training set from verified patches. (exists, offline only) | Later | M |
| 164 | Train a specialist on a GPU Base | LoRA job from the UI. (partly exists) | Later | L |
| 165 | Adapter vs base verdict | A plain-language evaluation result. (exists, offline only) | Later | M |
| 166 | Prompt optimization job | GEPA from the UI. (exists, offline only) | Beyond | M |
| 167 | Benchmark runs | Harbor / Terminal-Bench from the UI. (exists, offline only) | Beyond | M |
| 168 | Harness evolution archive | Versions, champion history, rollback. (exists, offline only) | Beyond | L |

### R. Enterprise and self-hosting

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 169 | Self-hosted relay and team server | Keep all traffic in your own network. | Beyond | L |
| 170 | Single sign-on and roles | Teams with approval policies. | Beyond | XL |
| 171 | Retention and data-residency controls | Choose where data lives and how long. | Beyond | XL |
| 172 | Compliance audit export | Evidence for auditors. | Beyond | XL |

### S. Fun and identity

| # | Feature | What it gives | When | Size |
| --- | --- | --- | --- | --- |
| 173 | Mission patches | A small collectible badge for verified Outposts. | Later | S |
| 174 | Base name suggestions | Mars place names for new Bases. | Next | S |
| 175 | Optional mission-control ambience | Off by default; quiet. | Beyond | S |

---

## 9. Non-goals for now

- Do not embed the upstream Skydive analyzer, Elasticsearch or etcd. An optional
  read-only bridge in M4 is the most we will do.
- Do not use unofficial Colab endpoints, browser-session scraping, account pools or shared
  accounts. Official API, own account, or nothing.
- Do not let an agent change the theme, text size, permissions, checks or verdicts.
- Do not render agent-authored HTML, CSS or JavaScript in the app.
- Do not give a Base the whole disk by default, and never run worker commands as root.
- Do not start cloud GPU runtimes automatically or hide their cost or limits.
- Do not show a compute-unit meter or an AI-plan tier the API cannot verify.

---

## 10. Risks and open questions

**Risks**

| Risk | Answer |
| --- | --- |
| View tools flicker or hide evidence. | Fixed primitives, one transition per reply, no hiding of messages or gates, undo, golden shots. |
| Remote code execution on a Base is the highest-risk feature. | Reuse the verified remote-workspace contract; local consent; least-privilege folders; kill switch; audits; no root. |
| Relay becomes a hosted service to run and pay for. | Decide in Q4. Direct/LAN plus user tunnels work in B1–B2; the relay is a later option. |
| Colab API allowlist or quota blocks third-party clients. | G0 spike first, before any promise; park cleanly if blocked. |
| "Google AI plan GPU" is not guaranteed or visible. | Gate on API eligibility; honest labels; no balance meter; link to Google. |
| Map becomes unreadable at scale. | Stable layered layout, clusters, filters, a real benchmark in M0. |
| Scope is large. | Waves, small PRs, and a strict "demo first, live after the bridge" order. |

**Questions for you (answer in the approval):**

1. **Skydive:** I read it as the open-source network topology/flow analyzer. Is that what
   you meant? Either way, do you agree with the native Mission Map and no embedded
   Skydive?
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

- [ ] Names: Rovers, Outposts, Drones, Bases, Mission Map — as defined in §1.
- [ ] View tools: scope, tools, limits and the quality bar in §3.
- [ ] Mission Map: native build, no embedded Skydive (§4).
- [ ] Bases: one-time join key, folder consent, direct first then relay (§5).
- [ ] Colab Base: official API, G0 spike first, honest labels (§6).
- [ ] Order of work: Waves 1–4 (§7).
- [ ] Feature list: mark anything to cut, raise or move (§8).
- [ ] Answers to the questions in §10.

When you approve, work starts with Wave 1: names in the UI, View tools V0, Mission Map
M0, Bases screens and protocol doc, and the Colab G0 spike beside them.

---

## 12. Sources

Checked 1 January 2027.

- Skydive: [repository](https://github.com/skydive-project/skydive) (Apache-2.0),
  [documentation](https://skydive.network/documentation),
  [releases](https://github.com/skydive-project/skydive/releases) (latest tag v0.28.0,
  17 August 2021).
- Google Colab in Google AI plans:
  [Google Developers Blog, 22 September 2026](https://developers.googleblog.com/colab-is-now-part-of-your-google-ai-plan),
  [Google AI plans](https://one.google.com/about/google-ai-plans),
  [Google AI Pro benefits](https://support.google.com/googleone/answer/14534406),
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
