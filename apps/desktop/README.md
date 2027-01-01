# MARS Desktop (Rust)

Native Rust rebuild of the MARS desktop UI, built with `egui` / `eframe` and a headless
software renderer (`egui_cpu`) for pixel-checked screenshots. The layout and polish take
cues from the Claude desktop app; the visual identity is the **MARS theme**: deep navy,
ember orange and signal blue, with Manrope, Inter, Barlow Condensed and IBM Plex Mono.

The app runs on bundled demo data today. Live model calls, keychain storage and installer
downloads are modelled in the UI and state machine but do not leave the machine.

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
- **Chats** — composer with model menu, effort control and attachments; streaming replies;
  markdown, code blocks, tables and diff rendering; message actions; chat menus.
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
- **Settings** — 9 tabs of settings with a user-chosen customization level (below).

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
- Privacy & data: Save drafts automatically (stored); Keep chat history (changes act:
  older chats are removed from the list).
- About & updates: Download updates automatically (stored).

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

`docs/screenshots/` holds 50 renders at 1440×900, produced by the real UI code through
`mars-desktop-shots`:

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

Example: `docs/screenshots/27-settings-simple.png`,
`docs/screenshots/28-settings-everything.png`,
`docs/screenshots/21-settings-appearance.png`.

## Layout

```
src/
  main.rs          eframe entry point (gui feature)
  app.rs           MarsApp, draw_all, title bar, sidebar, menus, shortcuts
  state.rs         AppState, Action, SettingChange, apply_setting, demo flows
  model.rs         data model, Settings, DetailLevel, models, demo data
  theme.rs         palettes, fonts, radius, spacing, contrast tests
  widgets.rs       buttons, toggles, segmented controls, shadows, tips
  overlays.rs      command palette, dialogs, toasts
  icons.rs         icon set (generated outlines in icons_generated.rs)
  markdown.rs      markdown, code blocks, tables, diff rendering
  update.rs        update state machine
  views/           home, agent, library (artifacts/customize/team), settings, sheets
  bin/shots.rs     headless screenshot generator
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
