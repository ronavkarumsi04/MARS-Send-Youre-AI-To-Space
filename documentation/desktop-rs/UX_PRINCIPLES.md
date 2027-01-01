# MARS Desktop: UX Principles

How the Rust desktop UI (`apps/desktop`) behaves and why. Pair with
`DESIGN_SYSTEM.md` for visual tokens and `apps/desktop/README.md` for build steps.

## 1. Calm by default, capable on request

MARS is a workbench, not a control panel. The first screen answers one question: what do
you want to do now? The composer and suggestion cards sit at the centre; power controls
(model, effort, approvals, checks, sandbox) are one click away but never block the
common path.

- The default detail level for settings is **Balanced**: all everyday controls are
  visible without hunting, while advanced defaults stay behind **Everything**.
- Each level has a plain description of what it shows. Changing level never loses saved
  values; it only hides or shows controls.
- When a tab hides controls, a quiet note says so and offers one button to raise the
  level. The note appears only on tabs that really hide rows at the current level. No dead
  ends and no "advanced" mazes.

## 2. The user chooses how much customization they want

| Level | Person it serves | Promise |
| --- | --- | --- |
| Simple | Wants MARS to stay out of the way | One short list per tab: theme, text size, default model, checks, notifications. |
| Balanced | Everyday use | Reading, models, checks, approvals for new tasks, notifications. |
| Everything | Wants full control | Advanced appearance, routing, sandbox and local-data controls. |

The level appears in two places: the Settings header (`Detail` segmented control, always
reachable) and the top of General (`How much control do you want?`). The Keyboard tab is
never trimmed. Privacy & data hides its Local data group at Simple and the history limit
at Balanced; About & updates adds one automatic-download control at Everything.

## 3. Trust is visible

- Every agent task works on a private workspace copy. Your checkout is never touched.
- Read, Write and Execute approvals are separate gates with clear labels. Defaults for new
  tasks are opt-in controls in Settings, not hidden behaviour.
- Verification runs offline in a pinned sandbox image with networking disabled; the
  sandbox card states plainly whether Docker answers and the pinned image is present.
- Paid models need explicit selection; free-first routing is the default. Free and local
  routes never cost money, and the UI says so where the choice is made.
- Destructive actions use a confirmation dialog that names the object and the
  consequence, with the safe action focused.

## 4. One step from anywhere

- `Ctrl/Cmd+K` opens the command palette for every view, chat, setting tab and action.
- `Ctrl/Cmd+/` opens the shortcut sheet; the Keyboard tab lists the same keys.
- `Ctrl/Cmd+B` toggles the sidebar, `Cmd/Ctrl+1..5` switches views, `Esc` closes the top
  layer, `Cmd/Ctrl+,` opens Settings, `Cmd/Ctrl+Shift+L` toggles theme.
- Focus rings appear for keyboard use only, not after clicks.
- Counts, dates and shortcuts use compact numerals so scan paths stay short.

## 5. State is never a dead end

- Empty, loading, running, pending, failed and completed states each have their own copy
  and next action.
- An update can fail and offer Retry without installing; installing is a separate step
  that asks first. A failed setup shows the cause and a retry path. A crash screen offers
  reload and a copyable report.
- Toasts pause their timer while hovered and keep an action button (Open, Undo, View)
  when one exists.
- Background work (streaming replies, task steps, downloads) shows progress in place and
  stays readable with reduced motion.

## 6. Two themes, one identity

- Dark (MARS night) is the default; Light (MARS daylight) is a first-class peer with
  tested contrast, not an inverted afterthought. Match system follows the OS.
- Ember orange marks action and selection, signal blue marks focus and links, green and
  amber are reserved for state. Colour is never the only carrier of meaning: labels and
  icons always accompany it.
- Text is never pure black or pure white; the warm `#ECE6DC` ink and navy `#0E1A2E` ink
  keep long sessions comfortable.

## 7. Density with air

- Cards use consistent 12 px radius, 1 px borders and 16 px inner padding; the modal
  content column fades at its lower edge to signal scroll.
- Motion is short and functional (under 0.25 s). `Reduce motion` shortens it; the thinking
  indicator still turns while work is active.
- Text size scales the whole interface like browser zoom so layouts tested at Default hold
  at Small and Large.

## 8. Plain words

- Active voice, sentence case, no jargon in primary surfaces. Buttons name the result
  ("Show everything", "Check again", "Send test notification"), not the mechanism.
- Local mods are labelled "Local mod" in their description so people know why they exist
  beside standard settings.
- Errors say what happened and what to do next; they never blame the user.
