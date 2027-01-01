# MARS Desktop: Design System

Source of truth for the Rust desktop UI in `apps/desktop`. The tokens live in
`apps/desktop/src/theme.rs`; both palettes are guarded by contrast tests
(`cargo test --no-default-features --lib`). The MARS web shell palette in
`apps/shell/src/renderer/shell.css` is the reference for brand colour.

## 1. Colour

### MARS night (dark, default)

| Token | Value | Use |
| --- | --- | --- |
| `bg_sidebar` | `#0B1220` | Sidebar, settings nav |
| `bg_main` | `#070B14` | Page background |
| `bg_card` | `#0D1626` | Cards, message rows, panels |
| `bg_popover` / `bg_elevated` | `#121C30` | Menus, popovers, elevated surfaces |
| `bg_input` | `#0C1322` | Inputs, composer |
| `bg_selected` | `#1A2740` | Selected rows, active nav |
| `bg_code` | `#0B1220` | Code blocks |
| `brand` / `clay` | `#F07A2A` | Primary actions, active accents |
| `brand_hover` | `#FF8C3D` | Hover on brand |
| `text_on_brand` | `#070B14` | Text and icons on orange |
| `text_primary` | `#ECE6DC` | Headings and body |
| `text_secondary` | `#C3CBD9` | Supporting text |
| `text_muted` | `#93A0B5` | Meta, captions |
| `focus` | `#5B9CF0` | Focus rings, links |
| `success` | `#7FD1A6` | Verified, ready |
| `warning` | `#F5B860` | Pending, attention |
| `error` | `#FF8A8A` | Failure, destructive text |
| `border` | `#22304A` | Hairlines, dividers |
| `border_strong` | `#4A5F80` | Hover borders |

### MARS daylight (light)

| Token | Value | Use |
| --- | --- | --- |
| `bg_sidebar` | `#F4F6FB` | Sidebar, settings nav |
| `bg_main` | `#FFFFFF` | Page background |
| `text_primary` | `#0E1A2E` | Headings and body (navy ink) |
| `brand` | `#C2531A` | Primary actions, white text on top |
| `clay` | `#B84B15` | Dark-mode-equivalent brand fill |
| `focus` | `#2B63C4` | Focus rings, links |
| `bg_code` | `#0B1220` | Code blocks (dark in both themes) |

Light surfaces use white cards on a cool `#F4F6FB` canvas. Text on brand is white in
daylight and `#070B14` at night.

### Contrast rules

- Primary text ≥ 7:1 on main, sidebar, card, elevated and selected surfaces.
- Secondary, muted and placeholder text ≥ 4.5:1; text on brand ≥ 4.5:1.
- Semantic text pairs (success, warning, error) ≥ 4.5:1; clay on main ≥ 3:1.
- Focus ring ≥ 3:1; syntax tokens on code background ≥ 4:1.

## 2. Typography

| Role | Family | Where |
| --- | --- | --- |
| Display (`FONT_SERIF`, `FONT_SERIF_ITALIC`, `FONT_SERIF_TEXT`) | Manrope SemiBold / ExtraBold | Page titles, greeting, sheet headlines, wordmark-adjacent headings |
| Interface | Inter Regular / Medium / SemiBold / Bold / Italic | Body, labels, buttons, menus |
| Numerals (`FONT_NUM`, `theme::num(size)`) | Barlow Condensed SemiBold | Count badges, task counts, percents, unread badges |
| Code | IBM Plex Mono Regular / Medium | Code blocks, inline code, diffs, shortcut keys |
| Emoji | Noto Emoji | Emoji fallback |

Manrope and Inter use static instances, so text weight does not depend on variable-font
axes. All font files and OFL licence texts are in `apps/desktop/assets/fonts/`.

Type scale (logical pixels at 100% zoom): 11–11.5 meta and captions, 12.5–13 secondary
body, 13.5–14 body and controls, 15 row titles, 17–20 section and dialog titles, 26–34
page display.

## 3. Space, radius, elevation

- Spacing steps: 4, 8, 12, 14, 16, 20, 26, 32. Settings rows use 16 px horizontal padding
  and 64 px minimum height; section labels sit 18–20 px above their group.
- Radius: 8–9 (small controls, nav pills), 10–12 (inputs, compact panels), 14 (settings
  cards and grouped rows), 18 (settings sheet), 16–20 (other modals, sheets, composer,
  bubbles), pill (segmented tracks, badges, toggles).
- Shadows: `widgets::soft_shadow` uses a 14-layer falloff (alpha factor 0.155, exponent
  1.9). Modals, sheets, composer and popovers each use a reduced layer count and alpha so
  depth reads without a dark halo in either theme.
- Scrims: `pal.backdrop.with_alpha(factor)` (alpha 150 light, 190 dark). Never use
  `alpha()` on a token that already carries alpha; `with_alpha` multiplies it.

## 4. Components

- **Buttons** — primary (brand fill, `text_on_brand`) and danger get a soft accent glow
  shadow and a 1 px inner top sheen; press shrinks the button by about 2%. Secondary uses
  a white (light) or 5% lifted (dark) surface with `border` that strengthens on hover.
  Ghost is text only. Sizes sm (30 px), md (36 px), lg. Every button supports a tooltip
  via `widgets::tip`.
- **Segmented control** — pill track (black 6% light, white 7.5% dark) with a hairline
  rim, a sliding white/elevated thumb with a two-layer shadow and 0.5 px edge, SemiBold
  selected label, and a faint hover pill under unselected options. Thumb travel eases
  over 0.22 s. Used for theme, detail level, chat width, text size, effort, history
  retention and other small choices. `choice_row` measures the widest label (SemiBold
  12.5) and gives each segment that width plus 18 px of padding, with a 196 px floor, so
  4-option rows such as "Open on launch" grow instead of crowding. Explicit widths use
  `choice_row_w`.
- **Toggles** — 38×22 pill with a hairline inner edge; the 17 px white knob (radius 8.5)
  has a tight contact shadow plus a soft drop, grows up to 0.5 px on hover and springs
  between ends in 0.2 s. The whole row is the hit target. The pointer shows a hand
  cursor over switches and segmented options.
- **Choice row** — title + description on the left, segmented control on the right; the
  card tint animates on row hover (0.12 s).
- **Settings cards** — radius 14, white in daylight with a 6% ink hairline, `bg_card` at
  night with a 6.5% light hairline; they sit on the grouped canvas (§8).
- **Badges** — small pills for Free / Paid / Local, counts and status. Numerals use
  `theme::num`.
- **Modals and sheets** — centred panels over a dimmed app. Settings is a 980×~680 sheet
  with 18 px corners, a two-part soft shadow, a 220 px sidebar-tinted nav with 9 px
  selection pills, a 60 px header and a 760 px content column that fades at the bottom
  edge.
- **Menus and palette** — `bg_popover` with 1 px border and soft shadow; selected row in
  `bg_selected`; keyboard hint chips in Plex Mono.

## 5. Icons and brand

- Icons are 1.5–1.75 px outline strokes in `currentColor`, painted through `icons.rs`
  (`Icon::*` enums, generated outlines in `icons_generated.rs`; generator in
  `scripts/gen_icons.py`).
- Brand mark: 30 px orange rounded tile (radius 9) with an "M" glyph in `text_on_brand`
  (`app::sidebar::logo_tile`). It appears in the sidebar header, About sheet, settings
  About tab and onboarding art.
- Onboarding art: navy starfield, ember planet with an "M", signal-blue satellite.

## 6. Motion

- Hover and thumb transitions: 0.12–0.18 s ease; toasts and sheets fade/slide in under
  0.25 s. `reduce_motion` shortens them. The thinking asterisk still turns while work is
  active.

## 7. Apple-inspired craft: clarity, deference, depth

The Rust UI borrows craft principles from Apple's Human Interface Guidelines, applied to
the MARS identity:

- **Clarity** — one clear title per surface, short labels, generous 18 px card padding and
  a 64 px minimum row height. Section headers are small (12 px SemiBold) and muted so the
  rows carry the content.
- **Deference** — chrome steps back so content leads: settings cards float on a quiet
  grouped canvas (cool gray about `#EAECF2` in daylight, page navy at night) instead of
  being outlined boxes; borders become hairlines (6% ink or 6.5% light); icons are
  monoline. Nothing decorative competes with text.
- **Depth** — layers are expressed with light and soft shadows, not heavy strokes:
  sheets use a wide 54 px ambient shadow plus a 14 px contact shadow, segmented thumbs
  and switch knobs carry their own small shadows, filled buttons glow faintly in the
  brand colour. Motion is short (0.12–0.22 s) and eased; thumbs slide, rows tint on
  hover, switches spring and knobs grow slightly under the pointer.
- **Tactile controls** — every control answers the pointer before the click, gives a
  small press response, shows a focus ring only for keyboard use (buttons, switches and
  every segmented option) and keeps a hit target at least 30 px tall (rows are 64 px).
- **Restraint** — two themes, one accent (ember), one signal colour (blue for focus and
  links), and state colours only for state. No extra gradients, no pure black or pure
  white text.

## 8. Settings detail levels

`DetailLevel` (`Simple`, `Balanced`, `Complete`) controls how many settings each tab
renders. The UI shows the level as a segmented control in the Settings header and as the
first row in General. Helpers in `views/settings.rs`: `show(c, DetailLevel::X)` gates
rows, `simple_tab` returns the curated essentials for Simple, and `depth_footer` adds a
note with a one-click upgrade when controls are hidden. Labels: Simple, Balanced,
Everything.
