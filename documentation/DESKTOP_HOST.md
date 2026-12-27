# DesktopHost contract for Tauri v2

**Draft for David's sign-off.** This specifies renderer behavior and an adapter
boundary, not a Tauri scaffold. The Electron inventory is from canonical
`main` at `08726b234b943eccb3f4f7f9398aa61664a605ad`.

There are **13 contextBridge globals, 22 invoke channels, and 6 push events**.
The initial 10/17/6 estimate is not the source inventory: 10 globals describes
the **macOS managed primary window** (6 base + 4 managed), where there is no
`marsMenu`. Other managed primary windows expose 11. The managed primary
window accounts for 14 channel definitions (13 reachable from its preload on
macOS); the separate `settings.html` and `account.html` preloads account for
7 and 1 more channels, respectively, not 3. Count channels once even when
multiplexed across methods or actions.

## Window and authority model

| Trusted webview | Legacy preload | DesktopHost authority |
| --- | --- | --- |
| Primary, `mars-shell://app/index.html` | `preload.ts` for attached/dev; `managed.ts` imports it and adds managed APIs | Base APIs; managed APIs only when available. Linux/Windows managed windows expose themed menu actions; macOS uses the native menu. |
| Settings, `mars-shell://app/settings.html` | `settings.ts` | Only model settings; the primary window may ask the host to open settings, not invoke credential commands itself. |
| Login, `mars-shell://app/account.html` | `account.ts` | Only local login/enrollment for the lifetime of that prompt. |

Electron's primary `trustedSender` checks exact WebContents and main-frame
identity plus trusted scheme, host, and path. Menu and extensions additionally
require the exact URL. Settings' current handler checks the actual settings
window and exact URL; login checks the actual modal, exact URL, main frame
and pending state. Do not treat a URL supplied in args as authority.

Tauri v2 must set explicit, non-overlapping capabilities for the authorized
local webview labels, narrow command permissions per view, and check the
calling webview and lifecycle in Rust. Do not grant remote navigations,
subframes, arbitrary local pages or untrusted rendered content native
authority. Restrict navigation/window creation and prevent untrusted subframes
from accessing the bridge; label-based ACLs alone are not an origin or
main-frame check. Resolve project/account identity from host state, never from
a renderer-supplied path. Route events only to authorized target webviews.
Do not expose generic invoke, listen, shell, filesystem or SQL interfaces.

## TypeScript and adapter rules

The normative public signatures are in
[`apps/shell/src/shared/desktop-host.ts`](../apps/shell/src/shared/desktop-host.ts).
`DesktopHost` is the primary aggregate: `runtime: "electron" | "tauri"`,
six base APIs, optional `onIdeEdit`, and individually optional managed
APIs. Absence denotes lack of capability, not a no-op function that claims to
succeed. `DesktopHostWindowApis` discriminates `primary`, `settings`
(`modelSettings`), and `login` (`login`); secondary windows do not receive
a primary object. Existing schema/type names in the tables are exact
references, relative to [shell source](../apps/shell/src/) unless specified;
these definitions also govern nested field bounds. Keep adapter-specific
command names and serialization outside the shared type-only module.

- JSON omits absent optional fields. Tauri uses JSON `null` on the wire for
  a top-level absent result where the TS contract is `undefined`: assistant
  setup, refused/malformed diagnostics, and void acknowledgements. Decode
  these per command only; preserve real `null` such as no account, successful
  login, unavailable cloud state due to account/lifecycle gating, key
  removal input, and a process exit code with no exit status. No blanket
  recursive null conversion.
- Normalize legacy account sign-out's return to `void` after dispatch.
  Type diagnostics as possibly `undefined` and cloud as possibly `null`
  (current handlers can return these although their legacy interfaces do not).
  A valid menu call acknowledges dispatch, not asynchronous completion.
- Keep wire results and request discriminants correlated to their method.
  Reject malformed replies instead of casting them. Electron adapter maps
  the existing globals and wraps `onWorkbenchChanged`'s void subscription;
  Tauri binds the same host contract to scoped commands/listeners.

## Invokes and validation

Channel names describe Electron exactly; a Tauri command can have a different
transport name. Every command without an explicit cancellation path below has
no caller abort signal. A lost webview or timed-out reply is not a guarantee
that a side effect was undone.

### Base primary: six globals, seven channels

| Electron global → host API | Invoke | Request → result; validation and legacy behavior |
| --- | --- | --- |
| `marsWorkbench` → `workbench` | `mars-shell:rpc` | Strict plain `{method:M,params:ParamsFor<M>}` → `BridgeResult<ResultFor<M>>`. Both schemas are keyed by method in `main/protocol.ts`, derived from [Workbench protocol](../packages/workbench/src/protocol.ts) and contracts. Renderer `tasks.export` explicitly omits `review_destination`. Host checks allowlist, strictly validated params/reply, scoped identity, artifacts and export integrity. Wrong sender/envelope/method → `refused`; malformed params or uncaught adapter error → `protocol`. Arrays for task/event/skill/folder lists are capped at 10,000 at the shell boundary. Transport limits reply to 4 MiB + 64 KiB and times out after 15 s, or 120 s for `tasks.gitHandoff`, `tasks.combine`, `tasks.changes`. An HTTP timeout stops waiting, not necessarily the work; `tasks.cancel` is a separate task mutation. |
| `marsAssistant.request` → `assistant.request` | `mars-shell:assistant` | `AssistantRequest` → `AssistantResult` (both in `shared/assistant.ts`). Strict `load` and `settings` take only `action`; `send`/ `interact` add 64-lowercase-hex workspace, UUID session `id`, optional UUID `turnId`, optional provider ID of 1–64 chars, integer `seenMessages` 0–100 and `consent:true`. `send` adds trimmed text 1–8,000 chars; `interact` adds `{messageIndex,action}` with integer index 0–99 and strict `ActionSchema` in `gen-ui/registry.ts`. Requires matching workspace, history and selected provider; one active reply and at most 120,000 input content chars. Managed `settings` opens model settings; attached replies with environment setup guidance. The provider timeout is 60 s; managed project/model changes and desktop close abort the turn, sandbox-only changes do not. Attached mode has no managed lifetime signal. No renderer cancel command. A partial stream is not committed history. |
| `marsAssistant.setup` → `assistant.setup` | `mars-shell:assistant-setup` | No args → `SetupSummary \| undefined`, local journal `{milestones,issues}` without history. Refused or failed read returns `undefined`. |
| `marsTeamChat` → `teamChat` | `mars-shell:team-chat` | Strict plain `{method:M,params:TeamChatParams[M]}` → `TeamResult<TeamChatResults[M]>`. Strict per-method schemas in `main/team-chat-bridge.ts` and [Team schemas](../packages/team-chat/src/schemas.ts); send body max 4,000 chars / 8 references, bridge search query max 512 chars, code search 1–256 trimmed chars, optional repo ID max 64 matching `[A-Za-z0-9_.-]+`. Wrong sender or method is `forbidden`, malformed input `invalid`, uncaught failure `unavailable`. Live authenticated service does not allow renderer viewer switching. No renderer cancellation. |
| `marsPatchHandoff.save` → `patchHandoff.save` | `mars-shell:patch-handoff` | `ParamsFor<"tasks.export">` → `PatchHandoffResult`: `{status:"saved",folder}`, `{status:"cancelled"}`, or `{status:"blocked",reason}`. Strict renderer export schema, native folder picker, one handoff at a time, receipt plus artifact digest verification, pinned bridge; picker dismissal cancels before writes. Refusal, stale/invalid verification and I/O problems block. Clean up partial output on failure; no cancel once writing starts. |
| `marsIde.call` → `ide.call` | `mars-shell:ide` | `IdeRequest` → `IdeResult` in `shared/ide.ts`. Strict actions: `workspace`, `list`, `read`, `save`, `previewRewind`, `find`, `changes`, `diff`, `run`, `stop`, `copy`. All except `workspace` require a 64-lowercase-hex workspace ID; relative path max 4,096 chars, hash 64-lowercase-hex, text max 524,288 chars at IPC and file I/O bounded to 512 KiB, find query 1–200 chars, command 1–4,096 trimmed chars. No IDE context in the managed demo or attached mode. `run` requires native confirmation and is bounded to 30 s / 128 KiB; decline is an IDE failure. `stop` targets only a running command for the current workspace (does not dismiss pending confirmation). Workspace invalidation stops work; closure disposes IDE. A stopped run can return `{ok:true,kind:"run",output,exitCode,stopped:true}`; stale context can instead yield a failure. |
| `marsPilotDiagnostics.request` → `pilotDiagnostics.request` | `mars-shell:pilot-diagnostics` | `"preview" \| "enable" \| "disable" \| {send:string}` → `PilotDiagnosticsState \| undefined`. The object must be plain, contain only `send` and be ≤2,048 chars in that string. Response `{enabled,available,preview?,message?}`; refusal/invalid → `undefined`. Exact preview review required, one active send, 10 s timeout; disable revokes consent and aborts in-flight send, not already-received data. |

The Workbench multiplexed methods are `workbench.describe`;
`tasks.{list,inspect,events,artifact,diff,changes,verification,evidence,journal,create,combine,start,resume,steer,cancel,export,gitHandoff}`;
`models.list`; `skills.list`;
`folders.{list,create,update,reorder,delete,assign_session}`.
`tasks.events` is pull, not push. The Team methods are
`team.{state,open,send,markRead,setPinned,setReaction,resolveReference,search,searchCode,switchViewer}`;
their exact mapped requests/replies are in `shared/team-chat.ts`.

### Managed primary: five additional globals, seven channels

| Electron global → host API | Invoke | Request → result; validation and legacy behavior |
| --- | --- | --- |
| `marsWelcome.claim` → `welcome.claim` | `mars:claim-welcome-intro` | No args → boolean. One in-memory claim when profile marker is pending; false on refusal or ineligibility. |
| `marsWelcome.present` → `welcome.present` | `mars:present-welcome-intro` | No args → void. Waits for the welcome window to be paint-ready on startup, guards a stale window/watchdog and rearms the playback watchdog. Inactive/refused is a no-op. |
| `marsWelcome.finish` → `welcome.finish` | `mars:finish-welcome-intro` | No args → void. Ends intro and best-effort renames `welcome-intro.pending` to `welcome-intro.seen` if claimed; refused is a no-op. Welcome subscriptions are push-only. |
| `marsMenu.act` → `menu.act` | `mars-shell:desktop-menu` | A `MenuAction` string from `shared/menu.ts` → void in Electron (legacy declared `Promise<unknown>`). Legacy preload ignores unsupported strings; direct main invoke throws on wrong sender or action. Native picker decline leaves project unchanged; dispatch does not wait for the picker. |
| `marsExtensions` → `extensions` | `mars-shell:extensions` | Strict `{action:"list"}` → `ExtensionView[]`, or `{action:"install"\|"remove",id:string}` with known catalog ID → `"installed"` / `"removed"` respectively, or `"cancelled"\|"unavailable"`. Catalog and types in `runtime/extension-catalog.ts`, strict inputs in `runtime/extension-wire.ts`. Wrong sender and invalid input throw; list can throw without a local project. Install/remove need native confirmation, serialize review, recheck project identity, and return cancelled on decline. The invoking renderer refreshes explicitly; these invokes do not send the extensions event. |
| `marsAccount` → `account` | `mars:account` | `"current"\|"enroll"\|"signOut"`. Current/enroll → name or null. Enroll waits for native modal only when no active account, enrollment or enrolled registry; closing the modal returns null, load failure can reject. Sign-out requests quit/relaunch subject to prevented unload; legacy handler returns name/null even for sign-out or unrecognized action, normalized to void for sign-out only. Wrong sender → null. |
| `marsCloud.request` → `cloud.request` | `mars:session-sync` | `CloudRequest` → `CloudState \| null` (`shared/cloud.ts`). Strict action-only `status/sync/disconnect/cancelOAuth/deleteHistory/resume`; `oauth` adds a supported provider and 64-lowercase-hex workspace; `email` adds trimmed valid email ≤254 chars; `verify` adds workspace and 6–10 digit code. Wrong sender, no local account or shutdown → null; config/open failures → `phase:"unavailable"`; malformed or busy requests return a state/message. Status/cancel bypass busy. `cancelOAuth` aborts pending pre-accept OAuth, not sync or an accepted binding; browser callback timeout 180 s, API calls 12 s. Recheck workspace/lifetime before applying, and require native confirmation for link/history actions. Declined consent does not bind/delete/resume. |

The menu allowlist is `open-project`, `open-demo`,
`open-verification-example`, `setup-verification`, `model-settings`,
`close-window`, `undo`, `redo`, `cut`, `copy`, `paste`, `select-all`,
and `replay-intro`.

### Secondary windows: two globals, eight channels

`marsModelSettings` → `modelSettings`. The renderer receives only key
metadata/booleans, never secret values. New keys must match the provider's
format (generic pattern for custom providers) and be 1–512 characters.
`DesktopModelSettings`,
`ModelSettingsState`, `ModelSettingsResult`, and `CustomProviderInput` live in
`shared/desktop-model.ts`; runtime validators live in `main/model-key.ts`
and `main/desktop.ts`.

| Method | Invoke | Request → result; validation and legacy behavior |
| --- | --- | --- |
| `hasKey` | `mars-shell:desktop-model:has-key` | Optional provider ID → boolean. Defaults to OpenRouter; false for invalid/refused; recognizes removable legacy OpenRouter ciphertext, even if unreadable. |
| `setKey` | `mars-shell:desktop-model` | **Two positional args:** `(key: string \| null, providerId?: string)` → `ModelSettingsResult`. Null clears; defaults to OpenRouter; validates provider-specific key format and length. Preserves a locked multi-provider store; can return unavailable instead of claiming a clear. |
| `openKeyPage` | `mars-shell:desktop-model:key-page` | Optional provider ID → boolean. Fixed built-in external URL only, defaults to OpenRouter; false on invalid/refused; OS open can reject. |
| `listProviders` | `mars-shell:desktop-model:list` | No args → `{providers:ProviderKeySummary[],activeChatProvider:string,secureStorageAvailable:boolean}`. Wrong sender gets empty list, OpenRouter ID, secure storage false. |
| `setActiveChatProvider` | `mars-shell:desktop-model:set-active` | Provider ID → boolean. Requires configured in-memory key; model lifecycle refresh without stopping current Workbench. |
| `addCustomProvider` | `mars-shell:desktop-model:add-custom` | `CustomProviderInput` → `ModelSettingsResult`. Trim label (1–60), normalize unique ID (1–48; no built-in collision), kind `openai-compatible\|anthropic`, trimmed model (1–160), URL ≤256 using HTTPS or loopback HTTP only with no URL credentials, validated API key. Without secure storage, saves nonsecret metadata only and returns `session`. |
| `removeCustomProvider` | `mars-shell:desktop-model:remove-custom` | Exact existing custom provider ID → `ModelSettingsResult`. Refused/invalid/unavailable or cleared; resets active provider if needed. |

`ModelSettingsResult = "refused" | "invalid" | "unavailable" | "cleared" |
"saved" | "session"`. A settings write does not expose a caller cancel
handle; model/project lifecycle changes can abort other operations instead.

`marsLogin` → `login` is `{enrolling:boolean,submit(...)}`.
`enrolling` is a readonly snapshot from the modal's `--mars-enroll` flag,
not an invoke. `submit(action:string,name:string,password:string)` invokes
**`mars:sign-in`** with strict `{action,name,password}`: accepts
`create|login`, username 1–40 trimmed ASCII letters/digits/underscore/dot/
hyphen, and password 12–256 chars. Returns `string|null`: user-safe error
text on invalid input/refusal/storage failure or `null` on success.
Pending submission blocks modal close; normal close cancels the parent
prompt. Electron removes the handler when closed, and the login webview may
not observe its successful acknowledgement because success destroys it.

## Errors

Preserve domain results as resolved values: Workbench
`{ok:true,result}|{ok:false,error:{kind,message}}`, Team
`{ok:true,value}|{ok:false,code}`, Assistant and IDE
`{ok:false,error:string,...}` with their typed success branches, patch
handoff `status`, settings/extension result strings, welcome booleans,
diagnostics/cloud state, and login error text. The specific discriminants and
fields come from the referenced types; cancellation or user decline is not a
transport error.

When there is no domain reply (lost transport, authorization rejection at the
transport boundary, invalid response or unexpected exception), reject the
promise with `DesktopHostTransportError`:
`{kind:"desktop_host_transport",code:"unavailable"|"refused"|"invalid_response"|"internal",message:string}`.
Use fixed safe messages by code; never forward raw Rust/OS error text, stacks,
paths from OS errors, provider bodies, or secret material. Preserve a channel's
documented domain refusal/sentinel when returned instead of turning it into a
rejection.

## Push events and subscriptions

| Event | Payload | Issuance and legacy recipient |
| --- | --- | --- |
| `mars-shell:assistant-delta` | `{turnId:string,text:string}`, UUID and text ≤32,000 | Redacted chunks in provider order to the invoking frame only, with a valid turn ID. Legacy `onDelta` validates before callback and supplies removal. |
| `mars-shell:workbench-changed` | None | After host swaps bridge on model or sandbox change; project change reloads instead. Legacy `onWorkbenchChanged` returns void and keeps the subscription for the preload lifetime. |
| `mars-shell:ide-edit` | `"undo"\|"redo"` | Native shortcuts/themed menu; Electron preload routes to bubbling `mars-ide-edit` for the focused editor, otherwise browser editing. No public Electron listener handle. If `onIdeEdit` is present, adapter delivers the intent once; do not also apply fallback editing for that same intent. |
| `mars:help-replay-intro` | None | Help/menu action; emitted only when host begins replay (not when it refuses). `welcome.onReplay`. |
| `mars:help-recorded-sample` | None | Native macOS Help action. `welcome.onSample`. |
| `mars-shell:extensions-changed` | None | Native menu install/remove emits after non-cancelled outcome, including unavailable, before showing the result dialog. `extensions.onChanged`; refresh invalidation, not proof of success. |

The adapter guarantees per-turn FIFO and **no delta callback after that
turn's request settles**. Register before submitting the turn, correlate by
`turnId`, and use the returned result as authoritative; a failed or stale
turn can have already streamed text. A host must stop emitting before its
terminal result; an adapter must suppress obsolete/in-flight deliveries that
race settlement. Do not assume a total order across channels, turns or
webviews. No replay or retained backlog for subscribers that register late.

Every subscription returns an **idempotent synchronous** `() => void`
disposer for that callback only. Disposal immediately suppresses queued
deliveries and releases the underlying listener if and when async Tauri
`listen()` resolves; do not let registration-after-disposal leak a
listener. Buffer command dispatch until the required listener is ready
where a request can emit immediately. Tear down subscriptions on navigation
or webview closure as well as renderer disposal. The Electron adapter must
wrap the legacy void-returning `onWorkbenchChanged`: install one underlying
listener per preload lifetime and remove independently registered callbacks
from its own fan-out set. It cannot retroactively remove Electron's underlying
listener through that API. The Tauri adapter owns native unregistration.

## Credentials and keychain migration

- Electron `safeStorage` protects `local-workbench/provider-keys.bin`
  (encrypted versioned provider-key map) and legacy `openrouter-key.bin`.
  Custom provider and active-model preferences are nonsecret JSON. Linux
  `basic_text` is not secure storage. Rust must use a distinct Tauri
  bundle/keychain namespace and per-profile/provider identities, not assume
  it can decrypt `safeStorage` ciphertext. Baseline migration is user
  re-entry. If the OS store is unavailable/locked, use only an explicitly
  session-only credential; do not overwrite unreadable existing secrets.
- Electron `cloud-account.json` can hold a base64 `safeStorage` ciphertext
  of the refresh token alongside origin, owner, workspace and generation.
  The access token is in memory. Baseline is cloud reauthorization, not
  copying a ciphertext or unbinding owner/workspace. Without secure
  storage, no durable refresh token.
- `desktop-accounts.json` contains versioned per-user salted scrypt password
  verifiers, not recoverable passwords and not provider/keychain entries.
  Re-enroll unless a separately reviewed verifier/profile import is
  approved; never export or infer the password. Do not migrate launch
  environment or Workbench/Team bearer tokens as desktop credentials.
- Only allow an optional **user-authorized native in-memory transfer** if a
  compatible trusted OS-backed mechanism is proven. Never export plaintext
  through files, archives, logs, clipboard or renderer DTOs. Do not modify
  or delete Electron credentials. Failed transfer falls back to re-entry/
  reauthorization, not weaker persistence.

## Rust-owned assistant history and profile isolation

Rust owns SQLite connections, schema/migrations, transactional local turns,
redaction, and cloud merge. The renderer only receives typed
`AssistantSession` / `AssistantResult` / `CloudState` DTOs; no paths,
raw SQL, file handles, database rows or credentials. Workbench task storage
remains owned by the Workbench service.

Electron's baseline is `<profile>/assistant-history/<sha256(workspace)>.sqlite`;
managed workspace is its source path, attached workspace is
`JSON.stringify(connection.scope)`. The compatible logical schema is:

```sql
CREATE TABLE IF NOT EXISTS chats (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_forks (copy_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_masks (digest TEXT PRIMARY KEY, masked TEXT NOT NULL);
```

`chat_masks` is created by cloud sync; store only masked data, not raw
credentials. `chats.data` is strict session JSON; return `forkedFrom` via
the fork table, not in stored/synced session JSON. Read `seq DESC`; missing
DB/table means empty, corruption is a failure without overwrite. Use
`PRAGMA busy_timeout=2000` and `BEGIN IMMEDIATE` for writes, with private
filesystem access. Commit the complete scrubbed turn only if message count
and prior immutable prefix still match; retain that prefix, append new
messages atomically and reject stale drafts with reload guidance.
Enforce 100 local conversations and 100 messages per conversation; enforce
50 merged conversations for cloud sync. Preserve longer compatible
prefixes and fork divergent offline changes rather than dropping one.
Redact known secrets on output and before persisting new content. Never
open the live Electron SQLite DB: even a history read can trigger hot-journal
recovery and write to the profile. Any optional import uses a consistent,
offline snapshot or supported host export, validated and imported into the
Tauri copy, including fork/mask metadata as appropriate.

Use a distinct, canonicalized **Tauri-only writable profile root** under
OS app data, keyed by the Tauri bundle identity, with separate app state,
data, webview/session data, account directories and instance lock. Use an
independent attached area keyed by the resolved connection path; preserve
account isolation within each applicable profile. Host-controlled children
include SQLite, cloud bindings, setup/welcome, managed workbench state,
verification state and `layout.json`. Do not write the Electron
`~/.mars/shell/layout.json`, verification fallback state under
`~/.mars/accounts/…`, or `~/.mars/desktop-workbench`. Resolve symlinks/
canonical existing ancestors and reject roots or fallback paths that alias
or overlap Electron's managed, attached, account or external fallback state.
If no safe private verification path exists under isolated state, disable
verification rather than falling back to Electron's. Attaching to an
external Workbench connection reads its descriptor and invokes its service;
it does not claim ownership of that service's profile.

## David's sign-off

- [ ] Confirm the 13/22/6 inventory, window capability split, and app/menu
  availability are the adapter baseline.
- [ ] Confirm result/error normalization and lifecycle behavior, especially
  nullable cloud, absent diagnostics, sign-out dispatch and login closure.
- [ ] Confirm listener readiness, per-turn ordering, unsubscribe races and
  native edit-intent delivery before prototype implementation.
- [ ] Confirm isolated profile/keychain identity, credential re-entry and
  reauthorization, and whether any offline history import belongs in v1.
