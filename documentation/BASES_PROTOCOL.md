# Bases protocol and threat model (B0)

Status: design for phase **B0** (Wave 1). This document defines the contract for
remote Bases. It is written before the code, so B1 can build against one clear spec.

What is real today, in Wave 1:

- The Rust desktop shows **Settings → Bases** and the **Add a Base** sheet on demo data.
- The sheet lists three Bases: **This computer** (Online), **Studio Mac** (Offline) and
  **Colab Base** (Not connected).
- A user can change the policy, revoke a Base, open the add flow for **Another computer**
  or **Google Colab**, and press **Simulate pairing (demo)**. That button only flips demo
  state. It opens no socket.
- This document.

What is NOT built yet: no worker, no host client, no network code, no key generation, no
relay, no Google sign-in. Phases B1–B5 (and Colab G0–G4) are later waves. Where this
document says "the worker does X", it means B1 must make the worker do X.

Related: [ROADMAP.md](ROADMAP.md) §5 (Bases), §6 (Colab Base), §7 (waves, bridge X).

---

## 1. Purpose and scope

A **Base** is a computer that runs work for Rovers and Outposts. There are three kinds:

| Kind | Example | What runs there | Phase |
| --- | --- | --- | --- |
| This computer | the desktop's own machine | built-in local worker | now (demo only) |
| Computer | "Studio Mac" on the same Wi-Fi, later over a relay | `mars worker` under the logged-in user | B1–B4 |
| Google Colab | a Colab runtime from the user's Google account | worker inside an ephemeral VM | G0–G4 |

The Outpost's brain, history and approvals stay on the MARS host. A Base only holds a granted folder and a worker process. A Rover or Drone uses a Base the way it uses a local tool: it asks for Read, Write or Execute. The worker checks the policy on its own side and refuses anything not allowed.

B0 scope: the demo UI in `apps/desktop/src/views/bases.rs`, the state actions in `apps/desktop/src/state.rs`, and this protocol. B1 starts the real work.

---

## 2. Pairing flow (B1)

### 2.1 The join line

The desktop generates this line and copies it. The user never types keys by hand.

```text
mars worker start mars-join-7kq2-x9fd-3mzp-8rtw-6hvc-2nbx-4zpq-8mta \
  --host 192.168.1.20:7443 \
  --pin 9f3a-c21e-7b04-58ad-2e61-0c73-94bb-16df
```

| Part | Format | Size | Meaning |
| --- | --- | --- | --- |
| `mars-join-…` | prefix + 8 groups of 4 lowercase base32 chars (no `0 o 1 l i u`) | 32 chars = 160 bits (at least 128 bits) | one-time bearer secret from a CSPRNG |
| `--host` | `ip:port` or `name:port` | port 7443 by default | where the worker connects out; nothing listens on the Base |
| `--pin` | 8 groups of 4 lowercase hex chars | 32 hex = 128 bits | first 128 bits of SHA-256 over the host identity public key (Ed25519, DER/SPKI) |

Rules for the join key:

- One key, one Base, one use. Default lifetime: **15 minutes**. The host may set a shorter time. The desktop shows a countdown and can cancel the key.
- The host stores only `SHA-256(join_key)`, never the key itself.
- The key is burned the moment a valid `pair_request` is accepted. A second use fails with `join_key_used`, even if the first attempt later fails.
- Treat the key like a password until it is used. Any tool that logs it is a bug. The worker deletes it from memory right after the exchange.

### 2.2 The pin check comes first

The worker connects to `--host` and starts a TLS 1.3 handshake where the host presents
its long-lived **identity key** as its certificate. Before the worker sends the join key
or any other secret, it compares the certificate fingerprint with `--pin`.

- Match: continue to `pair_request`.
- Mismatch or no TLS: stop at once. Print "Host key does not match the pin. Nothing was
  shared." Send nothing. Exit non-zero.

The host makes its identity key on first run and shows its pin in **Settings → Bases**.
A Base remembers the host key it paired with. If the host key changes later, the Base
refuses to connect and shows "Host key changed. Pair this Base again." This is fail
closed; there is no "continue anyway" button.

### 2.3 Safety phrase

Both sides derive a short phrase from the exchange:

```text
phrase_seed = HKDF-SHA256(ikm = join_key || worker_ephemeral_pub || host_ephemeral_pub,
                          salt = "mars-base-safety-v1", info = base_name, len = 8 bytes)
phrase      = word(seed[0..2]) + "-" + word(seed[2..4]) + "-" + two_digits(seed[4])
```

Example: `amber-fox-42`. The word lists are fixed in the source (256 short words, no
homophones). The desktop shows the phrase. The worker prints the same phrase in its
terminal. The person at the Base must confirm that both screens match **before** any
folder is granted or any tool call is accepted. If the phrases differ, the worker stops
and tells the user to revoke the Base on the desktop.

### 2.4 Folder consent, one folder at a time

Nothing is shared by default. After the safety phrase is confirmed:

1. The worker offers the folder where the join command was run as the first candidate.
2. The worker prints the full path and asks in the terminal:

   ```text
   MARS (Ronav's desktop) asks to access ~/Projects. Scope: read and write. Allow? [y/N]
   ```

3. No answer or anything but `y` / `yes` means no grant. The worker sends
   `folder_denied`.
4. The desktop can ask for more folders later. Each request is another local prompt.
   There is no "allow all". The home directory and the whole disk are never default
   grants. A grant for `/` or `~` needs a typed confirmation on the Base.

### 2.5 Policy pick, then online

After at least one folder is granted, the desktop picks the policy for this Base. The
default is **Full, with approvals**. The worker applies it locally and acks. Only then
does the desktop show the Base as **Online**, with name, OS, folders, policy and worker
version.

### 2.6 Sequence diagram

```text
 Desktop (host)                         Network                         Worker (Base)
      |                                                                    |
      |  create join key (15 min, single use)                              |
      |  show line: mars-join-… --host … --pin …                           |
      |                                                                    | user pastes line
      |                                                                    | worker opens TCP 7443
      |<================ TLS 1.3; host cert = identity key ===============>|
      |                                                                    | check SHA-256(pubkey) == --pin
      |                                                                    |   mismatch -> exit, send nothing
      |<------------- pair_request {join_key, worker_pub, os, nonce} ------|
      |  check hash, expiry, unused; mark used (burn key)                  |
      |  issue per-Base client key + session_id                            |
      |-------------- pair_accept {base_id, client_cert, phrase} --------->|
      |  show safety phrase                [channel is encrypted]          | print safety phrase
      |                                                                    | user checks both screens, types y
      |<--------------------- safety_confirm {session_id} ----------------|
      | user clicks "They match" in the app                                |
      |-------------- folder_request {candidate: cwd} -------------------->|
      |                                                                    | terminal: "Allow access to ~/X?"
      |<------------- grant_folder {path, mode: ro|rw, allowed: true} -----|
      |-------------- set_policy {policy} -------------------------------->| apply locally, ack
      |  Base shows Online                                                 | heartbeat every 5 s
```

Until `safety_confirm` and the desktop-side match are both in, the host drops every
frame except pairing frames. Until a folder is granted, every file request fails with
`no_grant`.

---

## 3. Two threads, two principals

| Principal | Runs as | Holds | Is trusted to |
| --- | --- | --- | --- |
| Desktop app / user | the logged-in desktop user | host identity private key, per-Base pair records, join key until burned | decide approvals, set policy, revoke |
| Host worker | the logged-in OS user on the Base | per-Base client key, grant list, policy, audit log | enforce policy locally, refuse out-of-scope calls, stop |
| Rover / Drone | a request stream from the host | nothing on the Base | ask only; every request passes the worker policy gate |

Rules for the worker process:

- Never run as root or Administrator. If started elevated, print a warning and refuse `Full, with approvals` until restarted as the normal user.
- B1 installs no service, daemon or login item. The worker runs only while the command runs. `Ctrl+C`, closing the terminal, or `mars worker stop` ends it and cancels all pending requests. Local stop always wins.
- The worker trusts no path and no command from the host. It re-checks grants, policy, canonical paths and approval tokens before any side effect.

### 3.1 Key storage

| Secret | Where it lives | Never |
| --- | --- | --- |
| Host identity private key (Ed25519) | desktop OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service); fallback file mode 0600 | logs, telemetry, state export, crash reports |
| Join key | desktop memory + display only; host stores SHA-256 hash while unused | written to disk in clear, host logs |
| Per-Base client key | OS keychain on desktop; worker file `~/.mars/worker/keys/<base>.key` mode 0600, dir 0700 | logs, argv, environment |
| Worker config and grants | `~/.mars/worker/config.json` mode 0600 | shared folders, world-readable paths |
| Audit log | host `audit.jsonl`; copy on worker `~/.mars/worker/audit.jsonl` | secrets, env values |
| Colab OAuth tokens (G1+) | desktop OS keychain only | logs, state file, worker |

Secret values are zeroized after use. Error text names a field, never its value.

---

## 4. Transport (B2–B3)

### 4.1 Direct LAN first (B1–B2)

- The worker always dials out to `--host` on port **7443**. The Base opens no listening
  port. Same-machine tests use loopback `127.0.0.1`.
- TLS 1.3 only. The host certificate is the self-signed identity key; the worker pins it
  (`--pin` at pairing, stored fingerprint later). After pairing, the worker also presents
  its per-Base client certificate, so both sides authenticate (mutual TLS). A client key
  from a revoked Base is rejected at the handshake.
- No TLS 1.2 downgrade, no plain-text mode, no "accept invalid certificate" switch.
- mDNS discovery is optional and **off by default**. When enabled it only shows a hint
  in the UI ("Studio Mac found on this network"); pairing still needs the full line.
- One control stream per Base session. Multiple Drones on one Base share it with
  per-request ids.

### 4.2 Framing

- Every control frame: 4-byte big-endian length, then CBOR map. Max control frame is
  **1 MiB**. A larger or malformed frame is a protocol error and closes the channel.
- Every frame carries `type`, `seq` (u64, starts at 0 per session, +1 per frame),
  `req_id` where relevant, and `proto: "mars-base/1"`.
- File bodies are not control frames. They stream as chunks of 256 KiB with
  `{req_id, seq, offset, sha256, final}`. The receiver checks the running hash and the
  final size; a mismatch fails the request and changes nothing.
- Unknown `type` is a protocol error. Unknown extra fields are ignored. Enums with an
  unknown value fail closed.

### 4.3 Relay (B3)

For Bases outside the local network, a small MARS relay forwards bytes between host and
worker. The user can self-host it, and an existing WireGuard, Tailscale or SSH tunnel
stays supported without the relay.

- Both sides dial out to the relay over TLS. Host and worker run an end-to-end key
  exchange (X25519, per-Base long-term keys) inside that connection. The relay holds no
  Base key and cannot decrypt.
- The relay sees only: routing ids, connection times, frame sizes in fixed buckets
  (1 KiB, 16 KiB, 256 KiB, 1 MiB) and coarse time buckets. It sees no file names, paths,
  commands, output, or safety phrase.
- The relay cannot pair, approve, grant a folder or open a channel. A channel opens only
  with a host-signed ticket bound to the Base id and an expiry. Revoking a Base on the
  host makes the next ticket and the live channel fail at once.
- The join line carries the relay address in place of `--host` in B3. The pin check and
  the one-time join key are unchanged.

### 4.4 Heartbeat, reconnect, replay protection

- Heartbeat every 5 s each way (`{seq, ts}`). Three missed heartbeats mark the Base
  **Offline** in the UI.
- On reconnect the worker and host do a fresh TLS handshake with fresh ephemeral keys
  and a new `session_id`; counters start again at 0 for that session. Frames from an old
  session id are dropped.
- Within a session, `seq` must strictly increase. A repeated or lower `seq` is dropped
  and logged. Each frame also carries a random 128-bit `nonce` and a MAC under the
  session key (AEAD), so a captured frame cannot be replayed in a new session.
- **A lost command start is never retried.** If the channel drops after `exec_request`
  or `exec_approval` was sent and before a final `exec_output`, the host marks the
  request "outcome unknown", shows it to the user, and does not send it again. The
  worker's audit log tells the truth about what ran.

---

## 5. Permissions and approvals

### 5.1 Policies

| Policy (UI label) | Read granted folders | Write granted folders | Run commands | Notes |
| --- | --- | --- | --- | --- |
| Read only | yes | no | no | `fs_write` and `exec_request` are denied locally |
| Read and write | yes | yes, inside grants | no | every write checks path, size, expected hash |
| Full, with approvals (default) | yes | yes, inside grants | yes, each command needs desktop approval | optional "Ask on this computer" adds a local terminal yes |

The policy is enforced on the worker, not only on the host. A policy change is sent as
`set_policy`; the worker acks only after writing it to its own config.

### 5.2 Execute approval

Every Execute action asks first. The approval card shows:

- exact `argv` as a list (never a shell string; no shell by default),
- `cwd` (must be inside a granted folder or an approved temp dir),
- **env diff**: names added or changed; values are shown unless the name looks secret
  (`*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`), in which case the value is masked,
- `timeout_secs` (default 120, max 3600) and output cap (default 1 MiB stdout+stderr),
- Base name and policy in force.

Approval tokens are single-use, random 128-bit values bound to
`(session_id, request_hash)`, where `request_hash = SHA-256(canonical(argv, cwd, env_diff, timeout_secs, stdin_sha256))`.
The worker recomputes the hash and burns the token before spawn. A token reused, expired
(5 min), or valid for a different request is refused with `exec_denied`.

Limits enforced by the worker: wall time, output size (truncate with a clear marker), CPU and memory where the OS allows, no new interactive login, bounded stdin. The desktop has one button: **Stop everything on this Base**. Local `Ctrl+C` works always.

### 5.3 Files: path confinement

- Every path is canonicalized against the real filesystem before use. `..` outside a
  grant is refused. A symlink whose target resolves outside the granted folder is
  refused (`symlink_outside_grant`), including a symlink swapped in between check and
  use (open parent dir handle, then open relative name without following links).
- Writes name the file and require `expected_sha256` for replace or patch. A mismatch
  fails closed and changes nothing. Every change keeps the existing remote-workspace
  rules: revision fencing, tree hash check after each change, journaled restore,
  bounded diffs.
- Deny-list (always refused, even inside a grant, unless the user explicitly grants the
  path and confirms): `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, browser
  profiles, OS keychain files (`*.keychain*`, `Login Data`), and `.env*` files. Keys and
  worker config (`~/.mars/worker/keys`) are never in a grant.
- Device and special files are refused: `/dev`, `/proc` (except read-only stat where
  needed), named pipes, sockets, block devices, Windows `\\.\` paths, and anything that
  is not a regular file or directory.
- Secrets: the host scrubs key-shaped strings from output. The worker never sends
  environment variables unless the request asks for the diff. No file is read outside a
  grant "just to check".

---

## 6. Message types

All frames carry `proto`, `type`, `seq`, `nonce`. `req_id` is a random 64-bit id per
request. `W→H` is worker to host; `H→W` is host to worker.

| Type | Dir | Fields (summary) | Notes |
| --- | --- | --- | --- |
| `hello` | both | `proto, version, role, worker_version, os, arch, caps` | first frame after TLS; version mismatch closes the channel |
| `pair_request` | W→H | `join_key, worker_pub, nonce, device_name, os, arch, worker_version` | only over pinned TLS; host burns the key on accept |
| `pair_accept` | H→W | `base_id, session_id, client_cert, phrase_words` | host identity signature included; phrase shown on both screens |
| `safety_confirm` | W→H | `session_id, ok` | sent only after the person at the Base confirms the phrase; host also needs the desktop click |
| `folder_request` | H→W | `req_id, candidate_path` | worker prompts its terminal; never auto-grants |
| `grant_folder` | W→H | `req_id, allowed, path, mode: ro\|rw, grant_id` | `allowed:false` is `folder_denied`; path must be absolute and resolved |
| `revoke_grant` | H→W | `grant_id` | worker removes the folder from its config |
| `set_policy` | H→W | `base_id, policy` | worker acks with `policy_ack` after local write |
| `fs_list` | H→W | `req_id, grant_id, rel_path, depth` | reply `fs_result`; bounded entries (1000) |
| `fs_read` | H→W | `req_id, grant_id, rel_path, offset, len` | reply streams `file_chunk`, ends with `fs_result {sha256, size}` |
| `fs_write` | H→W | `req_id, grant_id, rel_path, mode, expected_sha256, size, body_chunks` | modes: create, replace, patch; reply `fs_result {sha256, tree_hash}` |
| `fs_result` | W→H | `req_id, ok, sha256, size, tree_hash, error?` | one error code per failure; no partial success |
| `exec_request` | H→W | `req_id, grant_id, argv, cwd, env_diff, timeout_secs, stdin_sha256` | intent only; worker checks policy and replies `exec_pending` or `exec_denied` |
| `exec_approval` | H→W | `req_id, request_hash, approval_token, approved_at, ask_local` | user said yes on desktop; single-use token; worker runs only after this |
| `exec_denied` | W→H | `req_id, reason, detail?` | policy, no grant, bad token, hash mismatch, local no |
| `exec_output` | W→H | `req_id, stream: stdout\|stderr, seq, data, done, exit_code?, cancelled?` | chunks bounded; final frame has `done:true` |
| `job_cancel` | H→W | `req_id, grace_secs` | SIGTERM then SIGKILL after grace; worker confirms in final `exec_output` |
| `heartbeat` | both | `seq, ts` | every 5 s; 3 missed marks Offline |
| `revoke` | both | `base_id, reason` | H→W normal; worker deletes the pair record and exits the channel. W→H means "this machine was revoked locally" |
| `error` | both | `req_id?, code, message` | `message` never contains secrets or paths outside grants |

`fs_list`, `fs_read` and `fs_write` are capped: at most 32 in-flight requests per Base,
1 MiB per control frame, 1 GiB per file, 4 GiB per session transferred.

---

## 7. Threat model

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| Stolen join line | 160-bit one-time key, 15-minute expiry, burns on first accept, host stores only its hash, worker deletes it after use; user can cancel | If an attacker uses the key before the real worker, the real worker sees `join_key_used`; the attacker still must pass the safety phrase check with the desktop user. User should revoke and make a new line |
| Eavesdropper on LAN | TLS 1.3 with pinned host key and mutual auth; no plain-text mode; relay is end-to-end encrypted | Traffic size and timing are visible on the LAN |
| Man-in-the-middle | Worker checks `--pin` before sending the join key; host key change blocks reconnect until re-pairing | First pairing depends on the pin coming from a trusted screen (the desktop shows it) |
| Replay of old frames | Per-session keys, strictly increasing `seq`, random nonce, AEAD; old session ids dropped | A captured frame inside the same live session is rejected; no forward secrecy after a key leak until re-pair |
| Malicious or compromised worker | Worker only gets what is granted; host verifies every file hash and tree hash; bounded output; policy re-checked on host; nothing auto-retried | A worker that lies about command output can mislead a Rover; approvals show the exact command so the user is the last gate |
| Rover prompt-injection | Rovers are requesters, not approvers; every Execute needs a desktop approval with argv, cwd, env diff; deny-lists; untrusted text labeled | A user who clicks Approve on a harmful command is still the final authority |
| Lost or stolen Base laptop | Worker key in OS keychain/0600 file; revoke from desktop kills channel and credential; worker runs only while the command runs in B1 | Files already read stay in the Outpost; local attacker with the unlocked OS account can read granted folders |
| Revoked Base still tries | Host rejects the client key at TLS; relay tickets fail; worker deletes pair record on `revoke` | If the Base is offline during revoke, it fails closed on next contact and the user must re-pair |
| Relay operator | E2E encryption, no keys on relay, host-signed channel tickets, size/time bucketing only, self-host option | Relay can deny service or count connections per routing id |
| Colab abuse | Own Google account only, official API only, no account pools, no password stored, explicit Start click, time limits, stop kill switch | Google's terms and quotas can change; shared capacity means no guaranteed GPU |

Non-goals for B1 (honest limits):

- No OS sandbox or container isolation by default. A run without Docker is labeled
  "no OS isolation" in the approval card. Docker sandbox is B5.
- No multi-user accounts or shared Bases. One desktop, one Base, one OS user.
- No internet exposure without TLS and the pin check. No plain-text remote mode.
- No Colab Base until the G0 spike passes (see §10).
- No automatic retry of a lost command start.

---

## 8. Revocation and lifecycle

Normal revoke (desktop: **Revoke access**, not offered for **This computer**):

1. The host cancels pending approvals and marks in-flight requests cancelled.
2. The host sends `revoke` and closes the channel. It deletes the Base's pair record
   (client key, grants copy, policy) from the OS keychain and state.
3. The worker deletes the desktop fingerprint and its per-Base client key, removes the
   grants from its config, and exits the channel. Local audit log keeps a revoke entry.
4. The desktop shows the Base as **Not connected**. Reconnecting needs a new join line.
5. If the Base is offline, the host still deletes its own record. The worker fails closed
   at the next contact because its client key is rejected.

Other lifecycle rules:

- **Key rotation.** The per-Base client key rotates on every pairing. The host identity
  key rotates only on explicit user action ("Replace host key"); every Base must be
  paired again, because every pin changes.
- **Join key expiry or cancel.** The desktop drops the hash; the line stops working at
  once. No Base state changes.
- **Audit log.** Both host and worker append a local JSONL record for every pair, grant,
  policy change, approval, denial, command start/exit, revoke and protocol error.
  Records hold time, Base id, action, request hash and decision. No secrets, no env
  values, no file contents. The desktop shows the host log under the Base's activity.
- **Stop everything.** One desktop action cancels all requests and sends `job_cancel`
  for each running command on that Base. Local `Ctrl+C` does the same without the host.

---

## 9. Phases B1–B5

| Phase | Deliverables | Exit criteria |
| --- | --- | --- |
| **B1** (Wave 2) | Host client + `mars worker` (Bun executable on macOS/Linux); join key, pin check, TLS 1.3 mutual auth; direct LAN; folder consent; Read only and Read and write; diff with hash-verified trees; audit log | Two local processes attach; shared conformance tests pass; wrong pin gives zero access; join key reuse fails; symlink escape and `..` escape are refused |
| **B2** (Wave 2) | Execute with per-command approvals, limits, local consent, pause and stop, heartbeat and reconnect, revocation | Fake-host tests; stop-everything test passes; a lost start is never retried; no secret appears in logs; worker refuses elevated start |
| **B3** (Wave 3) | Relay with end-to-end encryption and host-signed tickets; signed one-line installer (bootstrap script + checksum path); Windows worker | Relay test proves it sees ciphertext only; revoke cuts access at once; self-hosted relay works |
| **B4** (Wave 3) | **Run on** picker in the Outpost and task sheet; Drones on Bases; parallel Bases in one Outpost; Base layer on the Mission Map | Two Bases run two Drones in one Outpost; map shows both; picker remembers the Base per Outpost |
| **B5** (later) | Docker sandbox on a Base with honest labels; Base usage view; copy files between Bases; attach over SSH | Sandbox label matches reality; usage view matches audit log; no regression in B1–B4 tests |

Dependencies:

- **Bridge X0–X1** (Wave 2) must land first. The desktop gets live Outposts, tasks and
  approvals from the local host before a Base can serve them. B1 can be built and tested
  as host + worker processes with a CLI harness while X is in progress, but no UI path
  is "live" until X1.
- **Colab G0** (spike) is independent of B1–B2. G1–G2 need G0 to pass and reuse the B1
  worker policy code inside the Colab runtime.
- **B3 relay** needs a hosting and cost decision (ROADMAP §10, Q4). Direct LAN works
  without it.

---

## 10. Colab Base notes (G0–G2)

A Colab Base has kind **Colab**. It is not a computer the user owns; it is a runtime in
the user's Google account, reached through Google's official Colab API (v1beta) and
OAuth 2.0 authorization code + PKCE with the `colaboratory` scope. MARS never sees the
Google password. Tokens live in the desktop OS keychain. Disconnect deletes them.

Honest labels only: "Not connected", "Starting…", "Ready — T4 GPU" (only if the API
reports that accelerator), "No GPU capacity right now", "Stopped", "Account not
eligible", "Paused — GPU quota ended". No plan-tier badges invented by MARS.

Plan limits are set by Google (January 2027 US figures): Google AI Plus 50, AI Pro 200,
AI Ultra 5x 1,000, AI Ultra 20x 2,000 Colab compute units per month. These are shared
managed runtimes, not a reserved GPU. **No public API reports the user's Google AI plan
tier or the remaining compute units.** MARS must gate on eligibility the API reports
(`runtimespecs.list`, `runtimes.create`) and must never claim "you are on Google AI Pro"
or show a usage meter it cannot read. Availability, prices and benefits vary by country.

Gates:

- **G0 (spike, must run before any G1/G2 code):** from MARS's own Google Cloud project,
  sign in, call `runtimespecs.list`, create a runtime, connect through `connectionInfo`,
  run `nvidia-smi`, stop it. Confirm in a real account that the AI-plan Colab benefit is
  honored through the API (not only on the web), and record allowlist and quota needs.
  If G0 fails, park the feature and report why.
- **G1:** desktop account UI, eligibility list, connect/disconnect, Bases card, tested
  against a fake Colab API. Tokens never in logs or state; disconnect removes access.
- **G2:** host client: explicit Start/Stop, run code with output, file transfer with
  approval, idle auto-stop (15/30/60 min, default 30), time limits, audit log. A lost
  start is not retried. Stop always works.

Colab-specific rules: one Colab Base per account at first; Start is always a click, never
at launch or in the background; when the runtime ends, show **Not connected** and never
fake a reconnect. The VM disk is ephemeral: files are lost when the runtime ends unless
they are copied back to the host with approval; the UI says so before the first upload.
Only paid-plan eligibility is used; no free-account worker use. Use only the official
API; no reverse-engineered endpoints, account sharing or pooling.

---

## 11. Open questions for B1

- Worker packaging for B1: one signed binary per OS (macOS, Linux, Windows), and how the one-line `mars worker start` command reaches it.
- Worker build: confirm the Bun compiled binary (reuses `@mars/workspaces` policy code), its size and the macOS/Linux signing path.
- Host identity key: Ed25519 is assumed. Confirm the TLS library accepts it as a self-signed certificate, or use P-256 ECDSA with the same pin scheme.
- Control encoding: CBOR is assumed. If JSON stays for debugging, both sides keep the 1 MiB cap and strict enum checks.
- "Ask on this computer": B1 ships it opt-in per Base. Decide later whether shared machines should default to on.
- Relay hosting, abuse limits and cost (ROADMAP §10, Q4): out of scope for B1.
- `revoke_grant` on the Base: B1 logs it and prints a notice in the worker terminal. Decide later if a terminal prompt is required.
- Audit log: JSONL, local only, no upload. Retention and export format to confirm.

---

## 12. Implementation status (1 January 2027, Wave 2)

> **Join key correction.** The join key row in §2 was corrected to 8 groups of 4 base32
> chars = 32 chars = 160 bits. The earlier 5-group example carried only 100 bits and did
> not meet the 128-bit minimum. The code (`pairing.ts`), this doc, ROADMAP §5 and the
> Bases screen now use 32 chars.

| Part | Code | Tests | Status |
| --- | --- | --- | --- |
| Join key, pin, pairing, safety phrase, session seal, folder consent, revoke, audit scrub | `packages/workbench/src/bases/pairing.ts`, `types.ts`, `wordlist.ts` | `pairing.test.ts` (35) | In-process only |
| Worker file access, confinement, secret deny-list, hash tree, diff, snapshot/restore, audit | `packages/workbench/src/bases/worker.ts` | `worker.test.ts` (29) | In-process only |
| Execute approvals, limits, local consent, pause/stop, reconnect, startOnce | `packages/workbench/src/bases/execute.ts` | `execute.test.ts` (28) | In-process, injected runner |
| Shared conformance story | — | `conformance.test.ts` (12) | In-process, no sockets |

Built in Wave 2: the pairing, worker and execute modules and the conformance suite,
including live revocation (a revoked record stops an open workspace and session on the
next call and logs the denial). **Not built:** the direct two-process attach (pinned TLS
transport and worker CLI/daemon), the macOS and Linux worker builds, the relay, and
anything in B3–B5. B1 and B2 stay partial in
[WAVE2_GATE_LOG.md](WAVE2_GATE_LOG.md).
