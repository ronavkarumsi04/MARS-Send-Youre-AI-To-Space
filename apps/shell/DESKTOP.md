# MARS Desktop

The desktop opens a navy workspace with orange and blue accents: a narrow navigation rail,
Bots sidebar, Needs you queue, and session list. Settings, Customizations, Help,
and the local profile live at the bottom of the rail. This is a MARS-branded
rebuild based on Devin's public product reference, not a signed-in or pixel-verified
copy of Devin Next.

## Open and try it

Use Bun 1.4.4 and the repository's locked dependencies.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run --cwd apps/shell native:install
bun run --cwd apps/shell package
```

On Linux, install the generated `apps/shell/dist/installers/*.deb`, then open
**MARS** from the application launcher. On macOS, packaging on a Mac produces a
DMG for that Mac's architecture; open it and drag MARS into Applications.
The packaged app includes its own workbench and a demo project. Use the native
Project menu to open your own project or set up the verification sandbox.

For a browser preview of the **same renderer**, without packaging:

```sh
bun run --cwd apps/shell preview
```

Open port 4173. This preview can create bots, save/search session drafts, edit the
local profile, change themes, and install built-in workspace mods. It cannot run
agents, store model keys, install agent tools, or fabricate AI responses. Those
operations require the installed desktop app and its native bridge.

## Working with the app

- **Bots:** create a reusable name, description, instructions, and color. Bot
  instructions are included in sent requests. Deleting a bot keeps its sessions.
- **Sessions:** save a draft or send a request. Agent sessions use the existing
  task engine; Chat uses the existing assistant bridge. Sending a chat requires
  explicit consent to transmit its message/history to the model provider.
  Assistant output supports rich text and read-only fenced artifacts; user messages stay literal.
- **Permissions:** Read is selected initially; file edits and command execution
  are off. Choose host checks before starting a session. No checks means no
  verified result. The host enforces permissions, budgets, and verdicts.
- **Session details:** inspect changes and host checks. A completed task is not
  necessarily verified. Verified patches can be saved through the existing
  native patch handoff, which rechecks the candidate and patch digest.
- **Needs you:** model setup plus paused/failed tasks from the live workbench.
- **Mods:** Compact layout, Focus mode, and Midnight are local appearance mods.
  The Tools & skills library uses the existing verified native installer and
  permission dialog; it is not an arbitrary-code marketplace.
- **Settings:** connect/manage the OpenRouter key through the native key window.
  Keys are never written to renderer local storage.

Bots, profile, appearance, installed workspace-mod IDs, and local drafts use
`mars.desktop.v1` in local storage. Workbench task state and assistant chat history
remain host-managed. The new entry point does not import the retired workbench
screen/controller; those modules remain solely to preserve backend regression
coverage during the UI replacement. Team Chat is no longer a visible desktop
screen; its bridge/backend are retained.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl/⌘ K | Search sessions |
| Ctrl/⌘ N | New session |
| Ctrl/⌘ Enter | Send request |
| Escape | Close a dialog or the profile menu |
