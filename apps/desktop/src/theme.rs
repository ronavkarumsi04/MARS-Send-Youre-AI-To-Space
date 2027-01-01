//! MARS design tokens, rebuilt in Rust for the desktop client.
//!
//! Colour values come from the MARS Shell token table (`apps/shell/src/renderer/shell.css`):
//! deep navy surfaces, slate-blue borders, cream text, an ember-orange brand accent
//! and a secondary signal blue. Contrast is guarded by unit tests (WCAG 2.2 AA).

use egui::{Color32, FontFamily, FontId};

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------

/// `rgb(0xD97757)` -> `Color32`.
pub const fn rgb(hex: u32) -> Color32 {
    Color32::from_rgb((hex >> 16) as u8, (hex >> 8) as u8, hex as u8)
}

/// Apply alpha to an opaque color.
pub fn alpha(c: Color32, a: f32) -> Color32 {
    Color32::from_rgba_unmultiplied(c.r(), c.g(), c.b(), (a.clamp(0.0, 1.0) * 255.0).round() as u8)
}

/// Multiply an existing alpha by `a` (`0..=1`). Works for translucent tokens
/// such as `bg_hover`, where [`alpha`] would replace the token's own alpha.
pub fn with_alpha(c: Color32, a: f32) -> Color32 {
    Color32::from_rgba_unmultiplied(c.r(), c.g(), c.b(), ((c.a() as f32) * a.clamp(0.0, 1.0)).round() as u8)
}

/// Linear blend between two colors (`t` in `0..=1`).
pub fn mix(a: Color32, b: Color32, t: f32) -> Color32 {
    let t = t.clamp(0.0, 1.0);
    let f = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
    Color32::from_rgba_unmultiplied(f(a.r(), b.r()), f(a.g(), b.g()), f(a.b(), b.b()), f(a.a(), b.a()))
}

/// WCAG relative luminance.
pub fn luminance(c: Color32) -> f32 {
    let lin = |v: u8| {
        let s = v as f32 / 255.0;
        if s <= 0.04045 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * lin(c.r()) + 0.7152 * lin(c.g()) + 0.0722 * lin(c.b())
}

/// WCAG contrast ratio between two opaque colors.
pub fn contrast_ratio(a: Color32, b: Color32) -> f32 {
    let (la, lb) = (luminance(a), luminance(b));
    let (hi, lo) = if la > lb { (la, lb) } else { (lb, la) };
    (hi + 0.05) / (lo + 0.05)
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Palette {
    pub dark: bool,
    // Surfaces (CDS surface ladder, warm grays — never stark black or white)
    pub bg_sidebar: Color32,
    pub bg_main: Color32,
    pub bg_card: Color32,
    pub bg_elevated: Color32,
    pub bg_popover: Color32,
    pub bg_input: Color32,
    pub bg_user_bubble: Color32,
    pub bg_code: Color32,
    pub bg_code_header: Color32,
    pub bg_inline_code: Color32,
    pub bg_hover: Color32,
    pub bg_active: Color32,
    pub bg_selected: Color32,
    pub bg_table_head: Color32,
    // Text
    pub text_primary: Color32,
    pub text_secondary: Color32,
    pub text_muted: Color32,
    pub text_placeholder: Color32,
    pub text_disabled: Color32,
    pub text_link: Color32,
    pub text_on_brand: Color32,
    // Lines
    pub border: Color32,
    pub border_strong: Color32,
    pub border_faint: Color32,
    pub divider: Color32,
    // Brand / accent
    pub clay: Color32,
    pub clay_soft: Color32,
    pub brand: Color32,
    pub brand_hover: Color32,
    pub brand_active: Color32,
    pub accent: Color32,
    pub focus_ring: Color32,
    pub selection: Color32,
    // Semantic
    pub success: Color32,
    pub success_bg: Color32,
    pub warning: Color32,
    pub warning_bg: Color32,
    pub danger: Color32,
    pub danger_hover: Color32,
    pub danger_bg: Color32,
    pub danger_border: Color32,
    pub info: Color32,
    pub info_bg: Color32,
    pub neutral_bg: Color32,
    // Effects
    pub shadow: Color32,
    pub backdrop: Color32,
    pub scrollbar: Color32,
    pub scrollbar_hover: Color32,
    pub tooltip_bg: Color32,
    pub tooltip_text: Color32,
    pub tooltip_border: Color32,
    // Traffic lights
    pub traffic_red: Color32,
    pub traffic_yellow: Color32,
    pub traffic_green: Color32,
    pub traffic_inactive: Color32,
    pub traffic_glyph: Color32,
    // Diff + syntax
    pub diff_add_bg: Color32,
    pub diff_add_num_bg: Color32,
    pub diff_add_text: Color32,
    pub diff_del_bg: Color32,
    pub diff_del_num_bg: Color32,
    pub diff_del_text: Color32,
    pub diff_ctx_text: Color32,
    pub syn_keyword: Color32,
    pub syn_string: Color32,
    pub syn_number: Color32,
    pub syn_comment: Color32,
    pub syn_function: Color32,
    pub syn_type: Color32,
    pub syn_punct: Color32,
    pub syn_text: Color32,
    /// Avatar / icon surfaces (muted editorial tones).
    pub avatars: [Color32; 6],
}

impl Palette {
    /// MARS daylight theme: cool white panels, deep orbit-navy ink and the
    /// ember accent from the MARS Shell token table.
    pub fn light() -> Self {
        let border = Color32::from_rgba_unmultiplied(14, 26, 46, 30);
        let border_strong = Color32::from_rgba_unmultiplied(14, 26, 46, 62);
        Self {
            dark: false,
            bg_sidebar: rgb(0xF4F6FB),
            bg_main: rgb(0xFFFFFF),
            bg_card: rgb(0xFFFFFF),
            bg_elevated: rgb(0xFFFFFF),
            bg_popover: rgb(0xFFFFFF),
            bg_input: rgb(0xFFFFFF),
            bg_user_bubble: rgb(0xEEF3FB),
            bg_code: rgb(0x0B1220),
            bg_code_header: rgb(0x111C30),
            bg_inline_code: Color32::from_rgba_unmultiplied(14, 26, 46, 16),
            bg_hover: Color32::from_rgba_unmultiplied(14, 26, 46, 13),
            bg_active: Color32::from_rgba_unmultiplied(14, 26, 46, 24),
            bg_selected: rgb(0xE8EEF9),
            bg_table_head: rgb(0xF5F7FB),
            text_primary: rgb(0x0E1A2E),
            text_secondary: rgb(0x3D4A60),
            text_muted: rgb(0x5E6C84),
            text_placeholder: rgb(0x5F6D85),
            text_disabled: rgb(0xA6B1C2),
            text_link: rgb(0x1F5FBF),
            text_on_brand: rgb(0xFFFFFF),
            border,
            border_strong,
            border_faint: Color32::from_rgba_unmultiplied(14, 26, 46, 16),
            divider: Color32::from_rgba_unmultiplied(14, 26, 46, 24),
            clay: rgb(0xB84B15),
            clay_soft: rgb(0xFDF0E7),
            brand: rgb(0xC2531A),
            brand_hover: rgb(0xA94510),
            brand_active: rgb(0x8F3A0D),
            accent: rgb(0x2B63C4),
            focus_ring: rgb(0x2B63C4),
            selection: Color32::from_rgba_unmultiplied(0x2B, 0x63, 0xC4, 56),
            success: rgb(0x146B42),
            success_bg: rgb(0xE8F5EE),
            warning: rgb(0x8A5600),
            warning_bg: rgb(0xFCF2DF),
            danger: rgb(0xB3261E),
            danger_hover: rgb(0x961C15),
            danger_bg: rgb(0xFBEBE9),
            danger_border: Color32::from_rgba_unmultiplied(179, 38, 30, 70),
            info: rgb(0x1F5FBF),
            info_bg: rgb(0xE9F1FC),
            neutral_bg: rgb(0xEDF1F8),
            shadow: Color32::from_rgba_unmultiplied(7, 15, 32, 26),
            backdrop: Color32::from_rgba_unmultiplied(7, 13, 26, 150),
            scrollbar: Color32::from_rgba_unmultiplied(14, 26, 46, 50),
            scrollbar_hover: Color32::from_rgba_unmultiplied(14, 26, 46, 100),
            tooltip_bg: rgb(0x0E1A2E),
            tooltip_text: rgb(0xECE6DC),
            tooltip_border: Color32::from_rgba_unmultiplied(255, 255, 255, 24),
            traffic_red: rgb(0xFF5F57),
            traffic_yellow: rgb(0xFEBC2E),
            traffic_green: rgb(0x28C840),
            traffic_inactive: rgb(0xD5DBE6),
            traffic_glyph: rgb(0x47506A),
            diff_add_bg: rgb(0xE6F5EC),
            diff_add_num_bg: rgb(0xCFEBDD),
            diff_add_text: rgb(0x0E5132),
            diff_del_bg: rgb(0xFCEAE8),
            diff_del_num_bg: rgb(0xF6D3CF),
            diff_del_text: rgb(0x8A1B1B),
            diff_ctx_text: rgb(0x2C3A4F),
            syn_keyword: rgb(0x569CD6),
            syn_string: rgb(0xCE9178),
            syn_number: rgb(0xB5CEA8),
            syn_comment: rgb(0x6A9955),
            syn_function: rgb(0xDCDCAA),
            syn_type: rgb(0x4EC9B0),
            syn_punct: rgb(0xC8D0DC),
            syn_text: rgb(0xD4D4D4),
            avatars: [rgb(0xC2531A), rgb(0x2F6FC4), rgb(0x1F7F79), rgb(0x6E52A8), rgb(0xA97A1E), rgb(0xB23E5A)],
        }
    }

    /// MARS night theme, taken from the MARS Shell dark token table:
    /// deep navy workspace, slate-blue borders, cream text and ember orange.
    pub fn dark() -> Self {
        let border = Color32::from_rgba_unmultiplied(74, 95, 128, 110);
        let border_strong = rgb(0x3A4E72);
        Self {
            dark: true,
            bg_sidebar: rgb(0x0B1220),
            bg_main: rgb(0x070B14),
            bg_card: rgb(0x0D1626),
            bg_elevated: rgb(0x121C30),
            bg_popover: rgb(0x121C30),
            bg_input: rgb(0x0C1322),
            bg_user_bubble: rgb(0x14203A),
            bg_code: rgb(0x05080F),
            bg_code_header: rgb(0x0C1424),
            bg_inline_code: Color32::from_rgba_unmultiplied(236, 230, 220, 20),
            bg_hover: Color32::from_rgba_unmultiplied(236, 230, 220, 16),
            bg_active: Color32::from_rgba_unmultiplied(236, 230, 220, 30),
            bg_selected: rgb(0x1A2740),
            bg_table_head: rgb(0x0C1424),
            text_primary: rgb(0xECE6DC),
            text_secondary: rgb(0xC3CBD9),
            text_muted: rgb(0x93A0B5),
            text_placeholder: rgb(0x8492A8),
            text_disabled: rgb(0x4E5A70),
            text_link: rgb(0x6FAEFF),
            text_on_brand: rgb(0x070B14),
            border,
            border_strong,
            border_faint: Color32::from_rgba_unmultiplied(74, 95, 128, 52),
            divider: Color32::from_rgba_unmultiplied(74, 95, 128, 72),
            clay: rgb(0xF07A2A),
            clay_soft: rgb(0x2A1B16),
            brand: rgb(0xF07A2A),
            brand_hover: rgb(0xFF8C3D),
            brand_active: rgb(0xC2531A),
            accent: rgb(0x5B9CF0),
            focus_ring: rgb(0x5B9CF0),
            selection: Color32::from_rgba_unmultiplied(0xF0, 0x7A, 0x2A, 64),
            success: rgb(0x7FD1A6),
            success_bg: rgb(0x12302A),
            warning: rgb(0xF5B860),
            warning_bg: rgb(0x33260F),
            danger: rgb(0xFF8A8A),
            danger_hover: rgb(0xFFA3A3),
            danger_bg: rgb(0x361A20),
            danger_border: Color32::from_rgba_unmultiplied(255, 138, 138, 90),
            info: rgb(0x6FB0FF),
            info_bg: rgb(0x12223B),
            neutral_bg: rgb(0x16223A),
            shadow: Color32::from_rgba_unmultiplied(0, 0, 0, 140),
            backdrop: Color32::from_rgba_unmultiplied(2, 6, 14, 190),
            scrollbar: Color32::from_rgba_unmultiplied(154, 166, 184, 64),
            scrollbar_hover: Color32::from_rgba_unmultiplied(154, 166, 184, 120),
            tooltip_bg: rgb(0x1A2840),
            tooltip_text: rgb(0xECE6DC),
            tooltip_border: Color32::from_rgba_unmultiplied(91, 156, 240, 80),
            traffic_red: rgb(0xFF5F57),
            traffic_yellow: rgb(0xFEBC2E),
            traffic_green: rgb(0x28C840),
            traffic_inactive: rgb(0x32405A),
            traffic_glyph: rgb(0x0B1220),
            diff_add_bg: rgb(0x0F2A22),
            diff_add_num_bg: rgb(0x163A2E),
            diff_add_text: rgb(0xA9E7C6),
            diff_del_bg: rgb(0x33171B),
            diff_del_num_bg: rgb(0x451E23),
            diff_del_text: rgb(0xFFB4B0),
            diff_ctx_text: rgb(0xC7D0DE),
            syn_keyword: rgb(0x569CD6),
            syn_string: rgb(0xCE9178),
            syn_number: rgb(0xB5CEA8),
            syn_comment: rgb(0x7E9C7A),
            syn_function: rgb(0xDCDCAA),
            syn_type: rgb(0x4EC9B0),
            syn_punct: rgb(0xC8D0DC),
            syn_text: rgb(0xD4D4D4),
            avatars: [rgb(0xE2733A), rgb(0x4C86D9), rgb(0x2F8F8A), rgb(0x8A6BC2), rgb(0xC99A3B), rgb(0xC25B72)],
        }
    }

    /// Blend a translucent border/fill token over a background so it can be used
    /// where an opaque color is needed (egui shapes do not auto-composite).
    pub fn over(&self, fg: Color32, bg: Color32) -> Color32 {
        let t = fg.a() as f32 / 255.0;
        let bg = if bg.a() == 255 { bg } else { self.composite(bg) };
        Color32::from_rgb(
            (fg.r() as f32 * t + bg.r() as f32 * (1.0 - t)).round() as u8,
            (fg.g() as f32 * t + bg.g() as f32 * (1.0 - t)).round() as u8,
            (fg.b() as f32 * t + bg.b() as f32 * (1.0 - t)).round() as u8,
        )
    }

    fn composite(&self, c: Color32) -> Color32 {
        let t = c.a() as f32 / 255.0;
        let bg = self.bg_main;
        Color32::from_rgb(
            (c.r() as f32 * t + bg.r() as f32 * (1.0 - t)).round() as u8,
            (c.g() as f32 * t + bg.g() as f32 * (1.0 - t)).round() as u8,
            (c.b() as f32 * t + bg.b() as f32 * (1.0 - t)).round() as u8,
        )
    }
}

// ---------------------------------------------------------------------------
// Theme resolution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemePref {
    Light,
    Dark,
    System,
}

impl Default for ThemePref {
    fn default() -> Self {
        ThemePref::Dark
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Theme {
    pub pal: Palette,
    pub pref: ThemePref,
}

impl Theme {
    pub fn new(pref: ThemePref, system_dark: bool) -> Self {
        let dark = match pref {
            ThemePref::Light => false,
            ThemePref::Dark => true,
            ThemePref::System => system_dark,
        };
        Self { pal: if dark { Palette::dark() } else { Palette::light() }, pref }
    }
    pub fn dark(&self) -> bool {
        self.pal.dark
    }
}

// ---------------------------------------------------------------------------
// Typography
// ---------------------------------------------------------------------------

pub const FONT_UI: &str = "mars-ui";
pub const FONT_MEDIUM: &str = "mars-medium";
pub const FONT_ITALIC: &str = "mars-italic";
pub const FONT_SEMIBOLD: &str = "mars-semibold";
pub const FONT_BOLD: &str = "mars-bold";
pub const FONT_SERIF: &str = "mars-serif";
pub const FONT_SERIF_ITALIC: &str = "mars-serif-italic";
pub const FONT_SERIF_TEXT: &str = "mars-serif-text";
pub const FONT_MONO: &str = "mars-mono";
pub const FONT_NUM: &str = "mars-num";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Weight {
    Regular,
    Medium,
    SemiBold,
    Bold,
}

pub fn family(weight: Weight) -> FontFamily {
    match weight {
        Weight::Regular => FontFamily::Name(FONT_UI.into()),
        Weight::Medium => FontFamily::Name(FONT_MEDIUM.into()),
        Weight::SemiBold => FontFamily::Name(FONT_SEMIBOLD.into()),
        Weight::Bold => FontFamily::Name(FONT_BOLD.into()),
    }
}

pub fn font(weight: Weight, size: f32) -> FontId {
    FontId::new(size, family(weight))
}

pub fn italic(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name(FONT_ITALIC.into()))
}

pub fn serif(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name(FONT_SERIF.into()))
}

pub fn serif_italic(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name(FONT_SERIF_ITALIC.into()))
}

pub fn serif_text(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name(FONT_SERIF_TEXT.into()))
}

pub fn mono(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name(FONT_MONO.into()))
}

/// Condensed numeric face used for counters, badges and metrics (Barlow Condensed SemiBold).
pub fn num(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name(FONT_NUM.into()))
}

/// Register bundled OFL fonts with egui. Called once at startup.
pub fn install_fonts(ctx: &egui::Context) {
    use egui::{FontData, FontDefinitions};
    let mut fonts = FontDefinitions::default();
    let add = |fonts: &mut FontDefinitions, name: &str, bytes: &'static [u8]| {
        fonts.font_data.insert(name.to_owned(), std::sync::Arc::new(FontData::from_static(bytes)));
    };
    add(&mut fonts, "inter_regular", include_bytes!("../assets/fonts/Inter-Regular.ttf"));
    add(&mut fonts, "inter_medium", include_bytes!("../assets/fonts/Inter-Medium.ttf"));
    add(&mut fonts, "inter_italic", include_bytes!("../assets/fonts/Inter-Italic.ttf"));
    add(&mut fonts, "inter_semibold", include_bytes!("../assets/fonts/Inter-SemiBold.ttf"));
    add(&mut fonts, "inter_bold", include_bytes!("../assets/fonts/Inter-Bold.ttf"));
    add(&mut fonts, "manrope_semibold", include_bytes!("../assets/fonts/Manrope-SemiBold.ttf"));
    add(&mut fonts, "manrope_extrabold", include_bytes!("../assets/fonts/Manrope-ExtraBold.ttf"));
    add(&mut fonts, "barlow_semibold", include_bytes!("../assets/fonts/BarlowCondensed-SemiBold.ttf"));
    add(&mut fonts, "plex_mono", include_bytes!("../assets/fonts/IBMPlexMono-Regular.ttf"));
    add(&mut fonts, "plex_mono_medium", include_bytes!("../assets/fonts/IBMPlexMono-Medium.ttf"));
    add(&mut fonts, "noto_emoji", include_bytes!("../assets/fonts/NotoEmoji.ttf"));

    let fallbacks: Vec<String> = ["inter_regular", "plex_mono", "noto_emoji"].iter().map(|s| s.to_string()).collect();
    let with_tail = |head: &[&str]| -> Vec<String> {
        let mut v: Vec<String> = head.iter().map(|s| s.to_string()).collect();
        for f in &fallbacks {
            if !v.contains(f) {
                v.push(f.clone());
            }
        }
        v
    };
    let fams = &mut fonts.families;
    fams.insert(FontFamily::Proportional, with_tail(&["inter_regular", "inter_medium"]));
    fams.insert(FontFamily::Monospace, with_tail(&["plex_mono", "plex_mono_medium"]));
    fams.insert(FontFamily::Name(FONT_UI.into()), with_tail(&["inter_regular", "inter_medium"]));
    fams.insert(FontFamily::Name(FONT_MEDIUM.into()), with_tail(&["inter_medium", "inter_regular"]));
    fams.insert(FontFamily::Name(FONT_SEMIBOLD.into()), with_tail(&["inter_semibold", "inter_medium", "inter_regular"]));
    fams.insert(FontFamily::Name(FONT_ITALIC.into()), with_tail(&["inter_italic", "inter_regular"]));
    fams.insert(FontFamily::Name(FONT_BOLD.into()), with_tail(&["inter_bold", "inter_semibold", "inter_regular"]));
    fams.insert(FontFamily::Name(FONT_SERIF.into()), with_tail(&["manrope_semibold", "manrope_extrabold", "inter_semibold"]));
    fams.insert(FontFamily::Name(FONT_SERIF_ITALIC.into()), with_tail(&["manrope_extrabold", "manrope_semibold", "inter_bold"]));
    fams.insert(FontFamily::Name(FONT_SERIF_TEXT.into()), with_tail(&["manrope_semibold", "inter_semibold"]));
    fams.insert(FontFamily::Name(FONT_NUM.into()), with_tail(&["barlow_semibold", "inter_semibold"]));
    fams.insert(FontFamily::Name(FONT_MONO.into()), with_tail(&["plex_mono", "plex_mono_medium"]));
    ctx.set_fonts(fonts);
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

pub mod radius {
    pub const XS: u8 = 4;
    pub const SM: u8 = 6;
    pub const MD: u8 = 8;
    pub const PANEL: u8 = 10;
    pub const CARD: u8 = 12;
    pub const DIALOG: u8 = 16;
    pub const BUBBLE: u8 = 18;
    pub const COMPOSER: u8 = 20;
    pub const PILL: u8 = 255;
}

pub mod space {
    pub const XXS: f32 = 2.0;
    pub const XS: f32 = 4.0;
    pub const SM: f32 = 8.0;
    pub const MD: f32 = 12.0;
    pub const LG: f32 = 16.0;
    pub const XL: f32 = 20.0;
    pub const XXL: f32 = 24.0;
    pub const XXXL: f32 = 32.0;
}

pub mod layout {
    pub const TITLEBAR_H: f32 = 44.0;
    pub const SIDEBAR_W: f32 = 264.0;
    pub const SIDEBAR_MIN: f32 = 224.0;
    pub const SIDEBAR_MAX: f32 = 360.0;
    pub const SIDEBAR_COLLAPSED_W: f32 = 52.0;
    pub const RIGHT_PANE_W: f32 = 400.0;
    pub const RIGHT_PANE_MIN: f32 = 320.0;
    pub const RIGHT_PANE_MAX: f32 = 640.0;
    pub const CHAT_MAX_W: f32 = 720.0;
    pub const ROW_H: f32 = 32.0;
}

// ---------------------------------------------------------------------------
// Motion
// ---------------------------------------------------------------------------

pub mod motion {
    /// CDS duration tokens (seconds).
    pub const DUR_INSTANT: f32 = 0.07;
    pub const DUR_SNAP: f32 = 0.12;
    pub const DUR_BASE: f32 = 0.2;
    pub const DUR_SHEET: f32 = 0.3;
    pub const DUR_SLOW: f32 = 0.45;

    pub fn ease_out_cubic(t: f32) -> f32 {
        let t = t.clamp(0.0, 1.0);
        1.0 - (1.0 - t).powi(3)
    }
    pub fn ease_in_cubic(t: f32) -> f32 {
        let t = t.clamp(0.0, 1.0);
        t * t * t
    }
    pub fn ease_in_out(t: f32) -> f32 {
        let t = t.clamp(0.0, 1.0);
        if t < 0.5 { 4.0 * t * t * t } else { 1.0 - (-2.0 * t + 2.0).powi(3) / 2.0 }
    }
    pub fn ease_out_back(t: f32) -> f32 {
        let t = t.clamp(0.0, 1.0);
        let c1 = 1.70158;
        let c3 = c1 + 1.0;
        1.0 + c3 * (t - 1.0).powi(3) + c1 * (t - 1.0).powi(2)
    }

    /// Evaluate a CSS-style cubic-bezier timing function.
    pub fn cubic_bezier(x1: f32, y1: f32, x2: f32, y2: f32, x: f32) -> f32 {
        let x = x.clamp(0.0, 1.0);
        let bez = |t: f32, a: f32, b: f32| {
            let u = 1.0 - t;
            3.0 * u * u * t * a + 3.0 * u * t * t * b + t * t * t
        };
        // Bisection on the x-curve; 18 iterations gives sub-pixel accuracy.
        let (mut lo, mut hi) = (0.0f32, 1.0f32);
        let mut t = x;
        for _ in 0..18 {
            t = 0.5 * (lo + hi);
            if bez(t, x1, x2) < x { lo = t; } else { hi = t; }
        }
        bez(t, y1, y2)
    }

    /// `--cds-ease-swift`: cubic-bezier(.16, 1, .3, 1)
    pub fn ease_swift(x: f32) -> f32 { cubic_bezier(0.16, 1.0, 0.3, 1.0, x) }
    /// `--cds-ease-enter`: cubic-bezier(.22, 1, .36, 1)
    pub fn ease_enter(x: f32) -> f32 { cubic_bezier(0.22, 1.0, 0.36, 1.0, x) }
    /// `--cds-ease-pop`: cubic-bezier(.34, 1.56, .64, 1)
    pub fn ease_pop(x: f32) -> f32 { cubic_bezier(0.34, 1.56, 0.64, 1.0, x) }

    /// Second-order spring presets extracted from Claude Desktop (`open-claude-ui`).
    #[derive(Debug, Clone, Copy)]
    pub struct Spring {
        pub stiffness: f32,
        pub damping: f32,
        pub mass: f32,
    }

    pub const SPRING_BOUNCY: Spring = Spring { stiffness: 600.0, damping: 30.0, mass: 1.0 };
    pub const SPRING_SNAPPY: Spring = Spring { stiffness: 320.0, damping: 28.0, mass: 1.0 };
    pub const SPRING_GENTLE: Spring = Spring { stiffness: 380.0, damping: 18.0, mass: 1.0 };
    pub const SPRING_HEAVY_SNAP: Spring = Spring { stiffness: 1200.0, damping: 80.0, mass: 0.1 };

    impl Spring {
        /// Damping ratio ζ (1 = critically damped).
        pub fn zeta(&self) -> f32 {
            self.damping / (2.0 * (self.stiffness * self.mass).sqrt())
        }
        /// Advance a 1-D spring toward `target` by `dt` seconds (semi-implicit Euler, sub-stepped).
        pub fn step(&self, x: &mut f32, v: &mut f32, target: f32, dt: f32) {
            let dt = dt.clamp(0.0, 0.1);
            // Explicit integration is stable only for small `omega * h` and
            // `(c / m) * h`. Pick a fixed step small enough for stiff presets
            // such as HEAVY_SNAP (mass 0.1), then floor it so 60 fps frames
            // always take 1..N equal sub-steps.
            let omega = (self.stiffness / self.mass).sqrt().max(1e-3);
            let decay = self.damping / (2.0 * self.mass);
            let h_max = 0.004f32.min(0.5 / omega).min(if decay > 0.0 { 0.5 / decay } else { 0.004 });
            let steps = ((dt / h_max).ceil() as usize).max(1);
            let h = dt / steps as f32;
            for _ in 0..steps {
                let a = (-self.stiffness * (*x - target) - self.damping * *v) / self.mass;
                *v += a * h;
                *x += *v * h;
            }
        }
        pub fn settled(x: f32, v: f32, target: f32) -> bool {
            (x - target).abs() < 0.002 && v.abs() < 0.02
        }
    }
}

// ---------------------------------------------------------------------------
// Tests: token contrast guardrails (run with `cargo test`)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn check_palette(p: &Palette, label: &str) {
        let surfaces = [
            ("sidebar", p.bg_sidebar),
            ("main", p.bg_main),
            ("card", p.bg_card),
            ("elevated", p.bg_elevated),
            ("popover", p.bg_popover),
        ];
        for (name, s) in surfaces {
            let r = contrast_ratio(p.text_primary, s);
            assert!(r >= 7.0, "{label}: primary text on {name} contrast {r:.2} < 7");
            let r = contrast_ratio(p.text_secondary, s);
            assert!(r >= 4.5, "{label}: secondary text on {name} contrast {r:.2} < 4.5");
        }
        // Muted text sits on the main surfaces (captions, timestamps).
        for s in [p.bg_sidebar, p.bg_main, p.bg_card] {
            let r = contrast_ratio(p.text_muted, s);
            assert!(r >= 4.5, "{label}: muted text contrast {r:.2} < 4.5");
            let r = contrast_ratio(p.text_placeholder, s);
            assert!(r >= 4.5, "{label}: placeholder contrast {r:.2} < 4.5");
        }
        // Brand button text, semantic text and tooltips.
        let r = contrast_ratio(p.text_on_brand, p.brand);
        assert!(r >= 4.5, "{label}: on-brand contrast {r:.2} < 4.5");
        for (name, c, bg) in [
            ("success", p.success, p.success_bg),
            ("warning", p.warning, p.warning_bg),
            ("danger", p.danger, p.danger_bg),
            ("info", p.info, p.info_bg),
            ("tooltip", p.tooltip_text, p.tooltip_bg),
            ("user bubble", p.text_primary, p.bg_user_bubble),
            ("diff add", p.diff_add_text, p.diff_add_bg),
            ("diff del", p.diff_del_text, p.diff_del_bg),
        ] {
            let r = contrast_ratio(c, bg);
            assert!(r >= 4.5, "{label}: {name} contrast {r:.2} < 4.5");
        }
        // Non-text contrast (WCAG 1.4.11, 3:1) for the clay accent and syntax colors.
        let r = contrast_ratio(p.clay, p.bg_main);
        assert!(r >= 3.0, "{label}: clay accent on main contrast {r:.2} < 3");
        for (name, c) in [
            ("syn_keyword", p.syn_keyword),
            ("syn_string", p.syn_string),
            ("syn_number", p.syn_number),
            ("syn_function", p.syn_function),
            ("syn_text", p.syn_text),
        ] {
            let r = contrast_ratio(c, p.bg_code);
            assert!(r >= 4.0, "{label}: {name} on code contrast {r:.2} < 4");
        }
        // Focus ring visibility on both app surfaces.
        for s in [p.bg_sidebar, p.bg_main, p.bg_popover] {
            let r = contrast_ratio(p.focus_ring, s);
            assert!(r >= 3.0, "{label}: focus ring contrast {r:.2} < 3");
        }
    }

    #[test]
    fn light_palette_meets_contrast_guardrails() {
        check_palette(&Palette::light(), "light");
    }

    #[test]
    fn dark_palette_meets_contrast_guardrails() {
        check_palette(&Palette::dark(), "dark");
    }

    #[test]
    fn theme_pref_resolves_system() {
        assert!(!Theme::new(ThemePref::System, false).dark());
        assert!(Theme::new(ThemePref::System, true).dark());
        assert!(Theme::new(ThemePref::Dark, false).dark());
        assert!(!Theme::new(ThemePref::Light, true).dark());
    }

    #[test]
    fn springs_settle() {
        for s in [motion::SPRING_BOUNCY, motion::SPRING_SNAPPY, motion::SPRING_GENTLE, motion::SPRING_HEAVY_SNAP] {
            let (mut x, mut v) = (0.0f32, 0.0f32);
            let mut t = 0.0;
            while !motion::Spring::settled(x, v, 1.0) && t < 5.0 {
                s.step(&mut x, &mut v, 1.0, 1.0 / 60.0);
                t += 1.0 / 60.0;
                assert!(x.is_finite());
            }
            assert!(motion::Spring::settled(x, v, 1.0), "spring did not settle: zeta {}", s.zeta());
            assert!((x - 1.0).abs() < 0.01, "spring settled off-target at {x}");
        }
    }

    #[test]
    fn bouncy_preset_overshoots_and_heavy_is_overdamped() {
        assert!(motion::SPRING_BOUNCY.zeta() < 0.7);
        assert!(motion::SPRING_HEAVY_SNAP.zeta() > 1.5);
        let (mut x, mut v) = (0.0f32, 0.0f32);
        let mut peak = 0.0f32;
        for _ in 0..120 {
            motion::SPRING_BOUNCY.step(&mut x, &mut v, 1.0, 1.0 / 60.0);
            peak = peak.max(x);
        }
        assert!(peak > 1.03, "bouncy spring should overshoot, peak {peak}");
    }

    #[test]
    fn easing_curves_bounded() {
        for f in [motion::ease_swift, motion::ease_enter, motion::ease_out_cubic] {
            assert!((f(0.0)).abs() < 1e-3);
            assert!((f(1.0) - 1.0).abs() < 1e-3);
            let mid = f(0.5);
            assert!(mid > 0.5 && mid < 1.0, "ease-out mid = {mid}");
        }
    }
}
