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

Shortcuts, Privacy & data and About & updates always show their full content. Tabs that
hide controls at the current level show a short note with a one-click button to raise the
level.

Settings persist as JSON (`Settings` in `src/model.rs`, `#[serde(default)]` so older files
load with defaults). New controls added in this pass:

- Appearance: Text size (Small / Default / Large; scales the whole interface), Show
  timestamps, Interface sounds (Everything).
- Models: Free-first routing, Stream replies and Default effort (Everything).
- Agent & sandbox: Start with Write approved, Start with Execute approved, Re-check the
  sandbox at launch and Keep failed task copies (Everything).
- Notifications: Play a sound.
- Privacy & data: Save drafts automatically, Keep chat history (Everything).
- About & updates: Download updates automatically (Everything).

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

See `documentation/desktop-rs/DESIGN_SYSTEM.md` for tokens, type scale, radii, shadows and
component rules, and `documentation/desktop-rs/UX_PRINCIPLES.md` for interaction
principles.

## Screenshots

`docs/screenshots/` holds 49 renders at 1440×900, produced by the real UI code through
`mars-desktop-shots`:

| Area | Files |
| --- | --- |
| Home and chat | `01-home-light` … `06-chat-streaming` |
| Overlays | `07-palette`, `08-palette-query`, `09-menu-app`, `10-menu-chat`, `11-dialog-delete`, `13-toasts` |
| Sidebar | `12-sidebar-collapsed` |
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
