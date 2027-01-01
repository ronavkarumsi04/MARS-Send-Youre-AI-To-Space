//! Hand-built widgets that implement the Claude Design System in egui:
//! buttons, fields, switches, segmented controls, pills, progress, spinners,
//! avatars and the painter helpers they share.

use std::sync::Arc;

use egui::text::LayoutJob;
use egui::{Align, Align2, Color32, CornerRadius, CursorIcon, FontId, Galley, Id, Margin, Painter, Pos2, Rect, Response, Sense, Stroke, StrokeKind, TextFormat, Ui, UiBuilder, Vec2};

use crate::icons::{self, Icon};
use crate::theme::{with_alpha, alpha, font, motion, radius, Weight};
use crate::theme::Theme;

// ---------------------------------------------------------------------------
// Painter helpers
// ---------------------------------------------------------------------------

pub trait Paint {
    /// Single-line text placed by anchor. Returns the text bounds.
    fn label_at(&self, pos: Pos2, anchor: Align2, text: &str, font: FontId, color: Color32) -> Rect;
    /// Wrapped text. Returns the laid out galley.
    fn wrapped(&self, text: &str, font: FontId, color: Color32, width: f32) -> Arc<Galley>;
    /// Measure single-line text.
    fn measure(&self, text: &str, font: FontId) -> Vec2;
    /// Truncate with an ellipsis to fit `max_w`.
    fn ellipsize(&self, text: &str, font: FontId, max_w: f32) -> String;
    /// Layered soft shadow (approximates a Gaussian penumbra without a blur pass).
    fn soft_shadow(&self, rect: Rect, corner: u8, blur: f32, offset_y: f32, color: Color32);
    /// Crisp 1px (device-aware) hairline around a rounded rect.
    fn hairline(&self, rect: Rect, corner: u8, color: Color32);
}

impl Paint for Painter {
    fn label_at(&self, pos: Pos2, anchor: Align2, text: &str, font: FontId, color: Color32) -> Rect {
        let g = self.layout_no_wrap(text.to_owned(), font, color);
        let rect = anchor.anchor_size(pos, g.size());
        self.galley(rect.min, g, color);
        rect
    }

    fn wrapped(&self, text: &str, font: FontId, color: Color32, width: f32) -> Arc<Galley> {
        self.layout(text.to_owned(), font, color, width)
    }

    fn measure(&self, text: &str, font: FontId) -> Vec2 {
        self.layout_no_wrap(text.to_owned(), font, Color32::PLACEHOLDER).size()
    }

    fn ellipsize(&self, text: &str, font: FontId, max_w: f32) -> String {
        if self.measure(text, font.clone()).x <= max_w {
            return text.to_string();
        }
        let chars: Vec<char> = text.chars().collect();
        let mut lo = 0usize;
        let mut hi = chars.len();
        while lo < hi {
            let mid = (lo + hi + 1) / 2;
            let candidate: String = chars[..mid].iter().collect::<String>() + "…";
            if self.measure(&candidate, font.clone()).x <= max_w {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        let mut out: String = chars[..lo].iter().collect();
        out = out.trim_end().to_string();
        out.push('…');
        out
    }

    fn soft_shadow(&self, rect: Rect, corner: u8, blur: f32, offset_y: f32, color: Color32) {
        // Fourteen overlapping layers keep large penumbras smooth instead of banded.
        let layers = 14;
        let base_a = color.a() as f32;
        let (r, g, b) = (color.r(), color.g(), color.b());
        // Outer (large, faint) to inner (tight, stronger).
        for i in (0..layers).rev() {
            let t = i as f32 / (layers - 1) as f32; // 0 = inner, 1 = outer
            let grow = blur * (t.powf(1.35));
            let a = base_a * (1.0 - t).powf(1.9) * 0.155;
            if a < 0.5 {
                continue;
            }
            let r2 = rect.expand(grow).translate(Vec2::new(0.0, offset_y * (0.35 + 0.65 * t)));
            let c = CornerRadius::same((corner as f32 + grow * 0.55).min(200.0) as u8);
            self.rect_filled(r2, c, Color32::from_rgba_unmultiplied(r, g, b, a.round().clamp(0.0, 255.0) as u8));
        }
    }

    fn hairline(&self, rect: Rect, corner: u8, color: Color32) {
        let w = if self.pixels_per_point() >= 2.0 { 0.5 } else { 1.0 };
        let r = rect.shrink(w * 0.5);
        self.rect_stroke(r, CornerRadius::same(corner), Stroke::new(w, color), StrokeKind::Inside);
    }
}

/// Vertical gradient mesh from `top` to `bottom` inside `rect`.
pub fn fade_rect(painter: &Painter, rect: Rect, top: Color32, bottom: Color32) {
    let mut mesh = egui::Mesh::default();
    mesh.colored_vertex(rect.left_top(), top);
    mesh.colored_vertex(rect.right_top(), top);
    mesh.colored_vertex(rect.left_bottom(), bottom);
    mesh.colored_vertex(rect.right_bottom(), bottom);
    mesh.add_triangle(0, 1, 2);
    mesh.add_triangle(1, 3, 2);
    painter.add(egui::Shape::mesh(mesh));
}

/// Fade the top and/or bottom edge of a scrolling region into the backdrop.
pub fn scroll_fade(painter: &Painter, rect: Rect, bg: Color32, top: bool, bottom: bool, size: f32) {
    let clear = Color32::from_rgba_unmultiplied(bg.r(), bg.g(), bg.b(), 0);
    if top {
        fade_rect(painter, Rect::from_min_size(rect.min, Vec2::new(rect.width(), size)), bg, clear);
    }
    if bottom {
        fade_rect(painter, Rect::from_min_max(Pos2::new(rect.left(), rect.bottom() - size), rect.max), clear, bg);
    }
}

/// Keyboard-focus visibility mode: true after a Tab key press, false after a pointer press.
pub fn set_kb_mode(ctx: &egui::Context, on: bool) {
    ctx.data_mut(|d| d.insert_temp(Id::new("mars.kb_mode"), on));
}
pub fn kb_mode(ctx: &egui::Context) -> bool {
    ctx.data(|d| d.get_temp::<bool>(Id::new("mars.kb_mode"))).unwrap_or(false)
}

pub fn focus_ring(painter: &Painter, rect: Rect, corner: u8, th: &Theme) {
    let r = rect.expand(2.0);
    painter.rect_stroke(r, CornerRadius::same(corner.saturating_add(2)), Stroke::new(1.5, th.pal.focus_ring), StrokeKind::Outside);
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BtnKind {
    Primary,
    Secondary,
    Ghost,
    Outline,
    Danger,
    DangerGhost,
    Link,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BtnSize {
    Xs,
    Sm,
    Md,
    Lg,
}

impl BtnSize {
    pub fn height(self) -> f32 {
        match self {
            BtnSize::Xs => 24.0,
            BtnSize::Sm => 28.0,
            BtnSize::Md => 34.0,
            BtnSize::Lg => 40.0,
        }
    }
    pub fn pad_x(self) -> f32 {
        match self {
            BtnSize::Xs => 8.0,
            BtnSize::Sm => 10.0,
            BtnSize::Md => 14.0,
            BtnSize::Lg => 18.0,
        }
    }
    pub fn radius(self) -> u8 {
        match self {
            BtnSize::Xs => 6,
            BtnSize::Sm => 8,
            BtnSize::Md => 10,
            BtnSize::Lg => 12,
        }
    }
    pub fn font(self) -> FontId {
        match self {
            BtnSize::Xs => font(Weight::Medium, 12.0),
            BtnSize::Sm => font(Weight::Medium, 12.5),
            BtnSize::Md => font(Weight::SemiBold, 13.5),
            BtnSize::Lg => font(Weight::SemiBold, 14.0),
        }
    }
    pub fn icon(self) -> f32 {
        match self {
            BtnSize::Xs => 13.0,
            BtnSize::Sm => 14.0,
            BtnSize::Md => 16.0,
            BtnSize::Lg => 17.0,
        }
    }
    pub fn gap(self) -> f32 {
        match self {
            BtnSize::Xs => 5.0,
            BtnSize::Sm => 6.0,
            _ => 7.0,
        }
    }
}

pub fn button_width(ui: &Ui, th: &Theme, kind: BtnKind, label: &str, icon: Option<Icon>, trailing: Option<Icon>, size: BtnSize) -> f32 {
    let _ = th;
    let p = ui.painter();
    let mut w = p.measure(label, size.font()).x;
    let mut extras = 0.0;
    if icon.is_some() {
        w += size.icon() + size.gap();
        extras += 1.0;
    }
    if trailing.is_some() {
        w += size.icon() + size.gap();
        extras += 1.0;
    }
    let _ = extras;
    w + size.pad_x() * 2.0
}

/// Paint a button into an explicit rect. Content is centered.
pub fn button_at(ui: &mut Ui, th: &Theme, rect: Rect, kind: BtnKind, label: &str, icon: Option<Icon>, trailing: Option<Icon>, size: BtnSize, disabled: bool, id_salt: impl std::hash::Hash + std::fmt::Debug) -> Response {
    let id = ui.id().with(("btn", id_salt));
    let resp = ui.interact(rect, id, if disabled { Sense::hover() } else { Sense::click() });
    let enabled = !disabled;
    let hover_t = if enabled { ui.ctx().animate_bool_with_time(id.with("hv"), resp.hovered(), 0.14) } else { 0.0 };
    let press_t = if enabled { ui.ctx().animate_bool_with_time(id.with("pr"), resp.is_pointer_button_down_on(), 0.07) } else { 0.0 };
    let p = ui.painter().clone();
    let pal = &th.pal;

    let danger_fill = if pal.dark { crate::theme::rgb(0xC8453F) } else { pal.danger };
    let danger_hover = if pal.dark { crate::theme::rgb(0xB03A35) } else { pal.danger_hover };

    // Press feedback: 2% scale (CDS `active:scale-[0.98]`).
    let shrink = press_t * (rect.height() * 0.025).min(1.2);
    let r = rect.shrink(shrink);

    let (mut fg, mut bg_fill, mut border) = match kind {
        BtnKind::Primary => (pal.text_on_brand, Some(pal.brand), None),
        BtnKind::Secondary => (pal.text_primary, Some(if pal.dark { crate::theme::mix(pal.bg_card, Color32::WHITE, 0.05) } else { pal.bg_card }), Some(pal.border)),
        BtnKind::Ghost | BtnKind::Link => (pal.text_primary, None, None),
        BtnKind::Outline => (pal.text_primary, None, Some(pal.border_strong)),
        BtnKind::Danger => (Color32::WHITE, Some(danger_fill), None),
        BtnKind::DangerGhost => (pal.danger, None, None),
    };
    let hover_fill = match kind {
        BtnKind::Primary => Some(pal.brand_hover),
        BtnKind::Secondary | BtnKind::Ghost | BtnKind::Outline | BtnKind::Link => Some(pal.bg_hover),
        BtnKind::Danger => Some(danger_hover),
        BtnKind::DangerGhost => Some(pal.danger_bg),
    };
    if !enabled {
        fg = pal.text_disabled;
        bg_fill = match kind {
            BtnKind::Primary => Some(pal.neutral_bg),
            BtnKind::Secondary => Some(pal.bg_card),
            BtnKind::Danger => Some(pal.neutral_bg),
            _ => None,
        };
        border = match kind {
            BtnKind::Secondary | BtnKind::Outline => Some(pal.border),
            _ => None,
        };
    }
    if enabled && matches!(kind, BtnKind::Primary | BtnKind::Danger) {
        // Soft accent glow under filled buttons (iOS-style tactile depth).
        let glow = if kind == BtnKind::Primary { pal.brand } else { danger_fill };
        p.soft_shadow(r, size.radius(), 9.0, 2.5, alpha(glow, if pal.dark { 0.34 } else { 0.24 }));
    }
    if let Some(fill) = bg_fill {
        let mut c = fill;
        if let Some(hf) = hover_fill {
            if enabled {
                c = crate::theme::mix(fill, hf, hover_t);
            }
        }
        p.rect_filled(r, size.radius(), c);
    } else if enabled && hover_t > 0.0 {
        if let Some(hf) = hover_fill {
            p.rect_filled(r, size.radius(), alpha(hf, hover_t));
        }
    }
    if bg_fill.is_some() && enabled && matches!(kind, BtnKind::Primary | BtnKind::Danger) {
        // Top sheen: a 1 px inner highlight that lifts the filled surface.
        p.rect_stroke(r.shrink(0.5), CornerRadius::same(size.radius()), Stroke::new(1.0, alpha(Color32::WHITE, 0.16)), StrokeKind::Inside);
    }
    if let Some(bc) = border {
        let bc = if resp.has_focus() && kb_mode(ui.ctx()) { pal.focus_ring } else if matches!(kind, BtnKind::Secondary | BtnKind::Outline) && enabled { crate::theme::mix(bc, pal.border_strong, hover_t) } else { bc };
        p.rect_stroke(r, CornerRadius::same(size.radius()), Stroke::new(1.0, bc), StrokeKind::Inside);
    }
    if kind == BtnKind::Link && enabled && hover_t > 0.0 {
        fg = crate::theme::mix(fg, pal.text_link, hover_t);
    }

    // Content.
    let f = size.font();
    let text_w = p.measure(label, f.clone()).x;
    let ic = size.icon();
    let gap = size.gap();
    let has_icon = icon.is_some();
    let has_trail = trailing.is_some();
    let total = text_w + if has_icon { ic + gap } else { 0.0 } + if has_trail { ic + gap } else { 0.0 };
    let mut x = r.center().x - total * 0.5;
    let cy = r.center().y;
    if let Some(i) = icon {
        icons::paint_at(ui, i, Pos2::new(x + ic * 0.5, cy), ic, fg);
        x += ic + gap;
    }
    p.label_at(Pos2::new(x, cy), Align2::LEFT_CENTER, label, f, fg);
    if kind == BtnKind::Link && enabled && hover_t > 0.5 {
        p.line_segment([Pos2::new(x, cy + 9.5), Pos2::new(x + text_w, cy + 9.5)], Stroke::new(1.0, alpha(fg, hover_t)));
    }
    x += text_w;
    if let Some(t) = trailing {
        x += gap;
        icons::paint_at(ui, t, Pos2::new(x + ic * 0.5, cy), ic, fg);
    }

    if resp.has_focus() && kb_mode(ui.ctx()) {
        focus_ring(&p, r, size.radius(), th);
    }
    resp
}

/// Allocate and paint a button with its natural width.
#[allow(clippy::too_many_arguments)]
pub fn button_full(ui: &mut Ui, th: &Theme, kind: BtnKind, label: &str, icon: Option<Icon>, trailing: Option<Icon>, size: BtnSize, disabled: bool, width: Option<f32>) -> Response {
    let natural = button_width(ui, th, kind, label, icon, trailing, size);
    let w = width.unwrap_or(natural);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(w, size.height()), Sense::hover());
    button_at(ui, th, rect, kind, label, icon, trailing, size, disabled, label)
}

pub fn button(ui: &mut Ui, th: &Theme, kind: BtnKind, label: &str, icon: Option<Icon>) -> Response {
    button_full(ui, th, kind, label, icon, None, BtnSize::Md, false, None)
}

pub fn button_sm(ui: &mut Ui, th: &Theme, kind: BtnKind, label: &str, icon: Option<Icon>) -> Response {
    button_full(ui, th, kind, label, icon, None, BtnSize::Sm, false, None)
}

/// Square icon button with hover fill.
pub fn icon_button_at(ui: &mut Ui, th: &Theme, rect: Rect, icon: Icon, size: f32, kind: BtnKind, active: bool, id_salt: impl std::hash::Hash + std::fmt::Debug) -> Response {
    let id = ui.id().with(("ibtn", id_salt));
    let resp = ui.interact(rect, id, Sense::click());
    let hover_t = ui.ctx().animate_bool_with_time(id.with("hv"), resp.hovered() || active, 0.12);
    let press_t = ui.ctx().animate_bool_with_time(id.with("pr"), resp.is_pointer_button_down_on(), 0.07);
    let pal = &th.pal;
    let r = rect.shrink(press_t * 0.8);
    if kind == BtnKind::Primary {
        let c = if active { pal.brand } else { pal.text_primary };
        let c = crate::theme::mix(c, pal.brand, hover_t * 0.4);
        ui.painter().rect_filled(r, 10.0, c);
    } else {
        let base = if active { pal.bg_active } else { with_alpha(pal.bg_hover, 0.0) };
        let target = if active { pal.bg_active } else { pal.bg_hover };
        ui.painter().rect_filled(r, 8.0, crate::theme::mix(base, target, hover_t));
    }
    let fg = match kind {
        BtnKind::Primary => pal.text_on_brand,
        BtnKind::DangerGhost => pal.danger,
        _ => {
            if active { pal.text_primary } else { pal.text_secondary }
        }
    };
    let fg = if kind == BtnKind::Ghost || kind == BtnKind::Link {
        crate::theme::mix(fg, pal.text_primary, hover_t)
    } else {
        fg
    };
    icons::paint_at(ui, icon, r.center(), size, fg);
    if resp.has_focus() && kb_mode(ui.ctx()) {
        focus_ring(ui.painter(), r, 8, th);
    }
    resp
}

pub fn icon_button(ui: &mut Ui, th: &Theme, icon: Icon, size: f32, id_salt: impl std::hash::Hash + std::fmt::Debug) -> Response {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(size + 14.0), Sense::hover());
    icon_button_at(ui, th, rect, icon, size, BtnKind::Ghost, false, id_salt)
}

/// Tooltip request helper: the overlay layer draws it after a short delay.
pub fn tip(st_tip: &mut Option<crate::state::TooltipState>, ui: &Ui, id: &str, rect: Rect, text: &str, shortcut: Option<&str>) {
    let hovered = ui.rect_contains_pointer(rect);
    let now = ui.input(|i| i.time);
    if hovered {
        match st_tip {
            Some(t) if t.id == id => {
                t.rect = rect;
            }
            _ => {
                *st_tip = Some(crate::state::TooltipState { rect, text: text.to_string(), shortcut: shortcut.map(|s| s.to_string()), since: now, id: id.to_string() });
            }
        }
    } else if st_tip.as_ref().map(|t| t.id == id).unwrap_or(false) {
        *st_tip = None;
    }
}

// ---------------------------------------------------------------------------
// Switch / segmented / checkbox
// ---------------------------------------------------------------------------

/// iOS-style switch (38 x 22). Returns a response whose click toggles.
pub fn switch(ui: &mut Ui, th: &Theme, on: bool, id_salt: impl std::hash::Hash + std::fmt::Debug) -> Response {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(38.0, 22.0), Sense::hover());
    switch_at(ui, th, rect, on, false, id_salt)
}

pub fn switch_at(ui: &mut Ui, th: &Theme, rect: Rect, on: bool, disabled: bool, id_salt: impl std::hash::Hash + std::fmt::Debug) -> Response {
    let id = ui.id().with(("switch", id_salt));
    let resp = ui.interact(rect, id, if disabled { Sense::hover() } else { Sense::click() });
    let pal = &th.pal;
    let t = ui.ctx().animate_bool_with_time(id.with("t"), on, 0.2);
    let ease = motion::ease_out_back(t);
    let track = rect.shrink2(Vec2::new(0.0, 1.0));
    let off = pal.over(pal.border_strong, pal.bg_card);
    let off = crate::theme::mix(off, pal.border_strong, 0.35);
    let on_c = if disabled { alpha(pal.brand, 0.45) } else { pal.brand };
    let fill = if disabled && !on { alpha(pal.border, 0.6) } else { crate::theme::mix(off, on_c, t) };
    let hover_t = if disabled { 0.0 } else { ui.ctx().animate_bool_with_time(id.with("hv"), resp.hovered(), 0.12) };
    if !disabled && resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let fill = if on { fill } else { crate::theme::mix(fill, pal.text_muted, hover_t * 0.25) };
    ui.painter().rect_filled(track, 11.0, fill);
    // Fine inner edge keeps the track crisp on both themes.
    ui.painter().rect_stroke(track, CornerRadius::same(11), Stroke::new(0.5, if pal.dark { alpha(Color32::WHITE, 0.08) } else { alpha(Color32::BLACK, 0.05) }), StrokeKind::Inside);
    // The knob grows a touch on hover, like a finger resting on it.
    let r = 8.5 + hover_t * if on { 0.3 } else { 0.5 };
    let x0 = track.left() + 11.0;
    let x1 = track.right() - 11.0;
    let cx = x0 + (x1 - x0) * ease.clamp(0.0, 1.08);
    let c = Pos2::new(cx, track.center().y);
    // Layered knob shadow: a tight contact shadow plus a soft drop.
    ui.painter().circle_filled(c + Vec2::new(0.0, 1.4), r + 1.0, alpha(Color32::BLACK, 0.13));
    ui.painter().circle_filled(c + Vec2::new(0.0, 0.5), r + 0.4, alpha(Color32::BLACK, 0.11));
    ui.painter().circle_filled(c, r, if disabled { pal.bg_main } else { Color32::WHITE });
    if resp.has_focus() && kb_mode(ui.ctx()) {
        focus_ring(ui.painter(), track, 11, th);
    }
    resp
}

/// Pill segmented control with an animated thumb. Returns the newly selected index.
pub fn segmented(ui: &mut Ui, th: &Theme, options: &[&str], selected: usize, id_salt: impl std::hash::Hash + std::fmt::Debug, width: Option<f32>) -> Option<usize> {
    let f = font(Weight::Medium, 12.5);
    let p = ui.painter().clone();
    let pad = 3.0;
    let seg_w: Vec<f32> = options.iter().map(|o| p.measure(o, f.clone()).x.max(36.0) + 22.0).collect();
    let natural: f32 = seg_w.iter().sum::<f32>() + pad * 2.0;
    let w = width.unwrap_or(natural);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(w, 30.0), Sense::hover());
    segmented_at(ui, th, rect, options, selected, id_salt)
}

pub fn segmented_at(ui: &mut Ui, th: &Theme, rect: Rect, options: &[&str], selected: usize, id_salt: impl std::hash::Hash + std::fmt::Debug) -> Option<usize> {
    let pal = &th.pal;
    let base = ui.id().with(("seg", id_salt));
    let pad = 2.5;
    let track = rect;
    let track_line = if pal.dark { alpha(Color32::WHITE, 0.05) } else { alpha(Color32::BLACK, 0.04) };
    ui.painter().rect_filled(track, radius::PILL, if pal.dark { alpha(Color32::WHITE, 0.075) } else { alpha(Color32::BLACK, 0.06) });
    ui.painter().rect_stroke(track, CornerRadius::same(radius::PILL), Stroke::new(1.0, track_line), StrokeKind::Inside);
    let n = options.len().max(1);
    let seg_w = (track.width() - pad * 2.0) / n as f32;
    let thumb_x = track.left() + pad + seg_w * selected as f32;
    let cx = ui.ctx().animate_value_with_time(base.with("thumb_x"), thumb_x, 0.22);
    let thumb = Rect::from_min_size(Pos2::new(cx, track.top() + pad), Vec2::new(seg_w, track.height() - pad * 2.0));
    let thumb_r = ((thumb.height() * 0.5).round() as u8).min(255);
    let thumb_bg = if pal.dark { rgb_mix(pal.bg_popover, Color32::WHITE, 0.06) } else { Color32::WHITE };
    ui.painter().soft_shadow(thumb, thumb_r, 10.0, 4.0, alpha(Color32::BLACK, if pal.dark { 100.0 } else { 36.0 }));
    ui.painter().soft_shadow(thumb, thumb_r, 6.0, 1.5, alpha(Color32::BLACK, if pal.dark { 70.0 } else { 22.0 }));
    ui.painter().rect_filled(thumb, radius::PILL, thumb_bg);
    let thumb_line = if pal.dark { alpha(Color32::WHITE, 0.10) } else { alpha(Color32::BLACK, 0.06) };
    ui.painter().rect_stroke(thumb, CornerRadius::same(radius::PILL), Stroke::new(0.5, thumb_line), StrokeKind::Inside);
    let mut clicked = None;
    for (i, opt) in options.iter().enumerate() {
        let r = Rect::from_min_size(Pos2::new(track.left() + pad + seg_w * i as f32, track.top() + pad), Vec2::new(seg_w, track.height() - pad * 2.0));
        let resp = ui.interact(r, base.with(i), Sense::click());
        if resp.clicked() {
            clicked = Some(i);
        }
        if resp.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if resp.has_focus() && kb_mode(ui.ctx()) {
            focus_ring(ui.painter(), r, 13, th);
        }
        let hover_t = ui.ctx().animate_bool_with_time(base.with(("h", i)), resp.hovered() && i != selected, 0.12);
        if hover_t > 0.0 && i != selected {
            ui.painter().rect_filled(r.shrink(2.0), radius::PILL, if pal.dark { alpha(Color32::WHITE, 0.05 * hover_t) } else { alpha(Color32::BLACK, 0.04 * hover_t) });
        }
        let color = if i == selected { pal.text_primary } else { crate::theme::mix(pal.text_secondary, pal.text_primary, hover_t * 0.7) };
        let f = if i == selected { font(Weight::SemiBold, 12.5) } else { font(Weight::Medium, 12.5) };
        ui.painter().label_at(r.center(), Align2::CENTER_CENTER, opt, f, color);
    }
    clicked
}

fn rgb_mix(a: Color32, b: Color32, t: f32) -> Color32 {
    crate::theme::mix(a, b, t)
}

/// Checkbox row: square box + label. Returns response for the whole row.
pub fn checkbox(ui: &mut Ui, th: &Theme, checked: bool, label: &str, id_salt: impl std::hash::Hash + std::fmt::Debug) -> Response {
    let f = font(Weight::Regular, 13.5);
    let w = ui.painter().measure(label, f.clone()).x;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(w + 26.0, 24.0), Sense::hover());
    let resp = ui.interact(rect, ui.id().with(("cb", id_salt)), Sense::click());
    let hover_t = ui.ctx().animate_bool_with_time(resp.id.with("hv"), resp.hovered(), 0.12);
    let pal = &th.pal;
    let box_r = Rect::from_min_size(Pos2::new(rect.left(), rect.center().y - 8.0), Vec2::splat(16.0));
    let fill = if checked { crate::theme::mix(pal.brand, pal.brand_hover, hover_t) } else { crate::theme::mix(pal.bg_card, pal.bg_hover, hover_t) };
    ui.painter().rect_filled(box_r, 5.0, fill);
    if !checked {
        ui.painter().rect_stroke(box_r.shrink(0.5), CornerRadius::same(5), Stroke::new(1.0, pal.border_strong), StrokeKind::Inside);
    }
    if checked {
        icons::paint_at(ui, Icon::Check, box_r.center(), 12.0, Color32::WHITE);
    }
    ui.painter().label_at(Pos2::new(box_r.right() + 9.0, rect.center().y), Align2::LEFT_CENTER, label, f, pal.text_primary);
    resp
}

// ---------------------------------------------------------------------------
// Text fields
// ---------------------------------------------------------------------------

pub struct FieldOpts<'a> {
    pub id_salt: &'a str,
    pub placeholder: &'a str,
    pub leading: Option<Icon>,
    pub trailing: Option<Icon>,
    pub password: bool,
    pub error: bool,
    pub height: f32,
    pub font_size: f32,
    pub fill: Option<Color32>,
}

impl<'a> FieldOpts<'a> {
    pub fn new(id_salt: &'a str, placeholder: &'a str) -> Self {
        Self { id_salt, placeholder, leading: None, trailing: None, password: false, error: false, height: 36.0, font_size: 14.0, fill: None }
    }
    pub fn leading(mut self, icon: Icon) -> Self {
        self.leading = Some(icon);
        self
    }
    pub fn trailing(mut self, icon: Icon) -> Self {
        self.trailing = Some(icon);
        self
    }
    pub fn password(mut self, on: bool) -> Self {
        self.password = on;
        self
    }
    pub fn error(mut self, on: bool) -> Self {
        self.error = on;
        self
    }
    pub fn height(mut self, h: f32) -> Self {
        self.height = h;
        self
    }
    pub fn fill(mut self, c: Color32) -> Self {
        self.fill = Some(c);
        self
    }
}

pub struct FieldOut {
    pub rect: Rect,
    pub edit: Response,
    pub trailing_clicked: bool,
    pub focused: bool,
}

/// Single-line text field with a drawn frame, focus ring and optional icons.
pub fn text_field(ui: &mut Ui, th: &Theme, value: &mut String, opts: FieldOpts) -> FieldOut {
    let width = ui.available_width().max(80.0);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, opts.height), Sense::hover());
    text_field_at(ui, th, rect, value, opts)
}

pub fn text_field_at(ui: &mut Ui, th: &Theme, rect: Rect, value: &mut String, opts: FieldOpts) -> FieldOut {
    let pal = &th.pal;
    let id = ui.id().with(("field", opts.id_salt));
    let focused = ui.memory(|m| m.has_focus(id));
    let hover_t = ui.ctx().animate_bool_with_time(id.with("hv"), ui.rect_contains_pointer(rect), 0.12);
    let fill = opts.fill.unwrap_or(pal.bg_input);
    let border = if opts.error {
        pal.danger
    } else if focused {
        pal.clay
    } else {
        pal.over(pal.border_strong, crate::theme::mix(fill, pal.bg_hover, hover_t * 0.4))
    };
    if focused || opts.error {
        ui.painter().rect_stroke(rect.expand(2.0), CornerRadius::same(12), Stroke::new(2.0, alpha(if opts.error { pal.danger } else { pal.clay }, 0.28)), StrokeKind::Outside);
    }
    ui.painter().rect_filled(rect, 10.0, fill);
    ui.painter().rect_stroke(rect.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, border), StrokeKind::Inside);

    let pad_l = if opts.leading.is_some() { 34.0 } else { 11.0 };
    let pad_r = if opts.trailing.is_some() { 36.0 } else { 11.0 };
    if let Some(ic) = opts.leading {
        icons::paint_at(ui, ic, Pos2::new(rect.left() + 19.0, rect.center().y), 16.0, if focused { pal.text_secondary } else { pal.text_muted });
    }
    // Clicking anywhere in the frame focuses the field.
    let bg_click = ui.interact(rect, id.with("click"), Sense::click());
    if bg_click.clicked() {
        ui.memory_mut(|m| m.request_focus(id));
    }
    let inner = Rect::from_min_max(Pos2::new(rect.left() + pad_l, rect.top()), Pos2::new(rect.right() - pad_r, rect.bottom()));
    let text_font = font(Weight::Regular, opts.font_size);
    let mut edit = egui::TextEdit::singleline(value)
        .id(id)
        .frame(egui::Frame::NONE)
        .font(text_font.clone())
        .text_color(pal.text_primary)
        .vertical_align(Align::Center)
        .desired_width(inner.width())
        .margin(Margin::symmetric(0, 0))
        .hint_text(egui::RichText::new(opts.placeholder).font(text_font).color(pal.text_placeholder));
    if opts.password {
        edit = edit.password(true);
    }
    let edit_rect = Rect::from_min_size(Pos2::new(inner.left(), rect.center().y - 11.0), Vec2::new(inner.width(), 22.0));
    let resp = ui.put(edit_rect, edit);
    // Make the full field height clickable for focus/caret.
    if bg_click.clicked() {
        ui.memory_mut(|m| m.request_focus(id));
    }
    let mut trailing_clicked = false;
    if let Some(t) = opts.trailing {
        let tr = Rect::from_center_size(Pos2::new(rect.right() - 19.0, rect.center().y), Vec2::splat(24.0));
        let tresp = ui.interact(tr, id.with("trail"), Sense::click());
        let thv = ui.ctx().animate_bool_with_time(id.with("thv"), tresp.hovered(), 0.12);
        ui.painter().rect_filled(tr, 6.0, with_alpha(pal.bg_hover, thv));
        icons::paint_at(ui, t, tr.center(), 16.0, crate::theme::mix(pal.text_muted, pal.text_primary, thv));
        trailing_clicked = tresp.clicked();
    }
    FieldOut { rect, edit: resp, trailing_clicked, focused }
}

/// Frame-less multi-line editor used inside the composer.
pub fn plain_multiline(ui: &mut Ui, th: &Theme, value: &mut String, id_salt: &str, width: f32, font_size: f32, placeholder: &str, min_rows: usize) -> Response {
    let pal = &th.pal;
    let f = font(Weight::Regular, font_size);
    let galley = ui.painter().layout(value.clone(), f.clone(), pal.text_primary, width);
    let row_h = font_size * 1.5;
    let rows = ((galley.size().y / row_h).ceil() as usize).max(min_rows);
    let edit = egui::TextEdit::multiline(value)
        .id(ui.id().with(("ml", id_salt)))
        .frame(egui::Frame::NONE)
        .font(f.clone())
        .text_color(pal.text_primary)
        .desired_width(width)
        .desired_rows(rows)
        .margin(Margin::symmetric(0, 0))
        .hint_text(egui::RichText::new(placeholder).font(f).color(pal.text_placeholder));
    ui.put(Rect::from_min_size(ui.cursor().min, Vec2::new(width, rows as f32 * row_h)), edit)
}

// ---------------------------------------------------------------------------
// Pills, badges, kbd, avatars
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PillTone {
    Neutral,
    Brand,
    Success,
    Warning,
    Danger,
    Info,
    Outline,
}

pub fn pill_colors(th: &Theme, tone: PillTone) -> (Color32, Color32) {
    let p = &th.pal;
    match tone {
        PillTone::Neutral => (p.neutral_bg, p.text_secondary),
        PillTone::Brand => (p.clay_soft, if p.dark { p.clay } else { p.brand }),
        PillTone::Success => (p.success_bg, p.success),
        PillTone::Warning => (p.warning_bg, p.warning),
        PillTone::Danger => (p.danger_bg, p.danger),
        PillTone::Info => (p.info_bg, p.info),
        PillTone::Outline => (Color32::TRANSPARENT, p.text_secondary),
    }
}

pub fn pill_width(ui: &Ui, label: &str, icon: Option<Icon>, dot: bool, size: f32) -> f32 {
    let f = font(Weight::Medium, size);
    let mut w = ui.painter().measure(label, f).x + 16.0;
    if icon.is_some() {
        w += size + 5.0;
    }
    if dot {
        w += 6.0 + 6.0;
    }
    w
}

/// Draw a pill; returns its rect.
#[allow(clippy::too_many_arguments)]
pub fn pill_at(ui: &Ui, th: &Theme, pos: Pos2, anchor: Align2, label: &str, tone: PillTone, icon: Option<Icon>, dot: bool, size: f32) -> Rect {
    let (bg, fg) = pill_colors(th, tone);
    let f = font(Weight::Medium, size);
    let h = size + 12.0;
    let w = pill_width(ui, label, icon, dot, size);
    let rect = anchor.anchor_size(pos, Vec2::new(w, h));
    let p = ui.painter();
    if tone == PillTone::Outline {
        p.rect_stroke(rect.shrink(0.5), CornerRadius::same(radius::PILL), Stroke::new(1.0, th.pal.border_strong), StrokeKind::Inside);
    } else {
        p.rect_filled(rect, radius::PILL, bg);
    }
    let mut x = rect.left() + 8.0;
    if dot {
        p.circle_filled(Pos2::new(x + 3.0, rect.center().y), 3.0, fg);
        x += 12.0;
    }
    if let Some(i) = icon {
        icons::paint_at(ui, i, Pos2::new(x + size * 0.5, rect.center().y), size, fg);
        x += size + 5.0;
    }
    p.label_at(Pos2::new(x, rect.center().y), Align2::LEFT_CENTER, label, f, fg);
    rect
}

pub fn pill(ui: &mut Ui, th: &Theme, label: &str, tone: PillTone, icon: Option<Icon>, dot: bool) -> Rect {
    let w = pill_width(ui, label, icon, dot, 12.0);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(w, 24.0), Sense::hover());
    pill_at(ui, th, rect.left_top(), Align2::LEFT_TOP, label, tone, icon, dot, 12.0)
}

/// Key cap chip, e.g. `⌘K`.
pub fn kbd_width(ui: &Ui, text: &str) -> f32 {
    let f = font(Weight::Medium, 11.0);
    ui.painter().measure(text, f).x + 12.0
}

pub fn kbd_at(ui: &Ui, th: &Theme, pos: Pos2, anchor: Align2, text: &str, dark_bg: bool) -> Rect {
    let f = font(Weight::Medium, 11.0);
    let w = ui.painter().measure(text, f.clone()).x + 12.0;
    let rect = anchor.anchor_size(pos, Vec2::new(w, 20.0));
    let (bg, fg, border) = if dark_bg {
        (alpha(Color32::WHITE, 0.10), th.pal.tooltip_text, alpha(Color32::WHITE, 0.16))
    } else if th.pal.dark {
        (alpha(Color32::WHITE, 0.09), th.pal.text_secondary, alpha(Color32::WHITE, 0.14))
    } else {
        (Color32::WHITE, th.pal.text_secondary, th.pal.border_strong)
    };
    ui.painter().rect_filled(rect, 5.0, bg);
    ui.painter().rect_stroke(rect.shrink(0.5), CornerRadius::same(5), Stroke::new(1.0, border), StrokeKind::Inside);
    ui.painter().label_at(rect.center() + Vec2::new(0.0, -0.5), Align2::CENTER_CENTER, text, f, fg);
    rect
}

pub fn kbd(ui: &mut Ui, th: &Theme, text: &str) -> Rect {
    let w = kbd_width(ui, text);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(w, 20.0), Sense::hover());
    kbd_at(ui, th, rect.left_top(), Align2::LEFT_TOP, text, false)
}

pub fn initials(name: &str) -> String {
    let mut out = String::new();
    for part in name.split_whitespace() {
        if let Some(c) = part.chars().next() {
            out.extend(c.to_uppercase());
            if out.chars().count() == 2 {
                break;
            }
        }
    }
    if out.is_empty() { "?".into() } else { out }
}

/// Circular avatar with initials on a warm editorial color.
pub fn avatar_at(ui: &Ui, th: &Theme, center: Pos2, radius: f32, name: &str, color_idx: usize, ring: Option<Color32>) {
    let c = th.pal.avatars[color_idx % th.pal.avatars.len()];
    if let Some(r) = ring {
        ui.painter().circle_filled(center, radius + 2.0, r);
    }
    ui.painter().circle_filled(center, radius, c);
    let ini = initials(name);
    // Pick white or near-black text by contrast.
    let fg = if crate::theme::contrast_ratio(Color32::WHITE, c) >= 3.2 { Color32::WHITE } else { crate::theme::rgb(0x0E1A2E) };
    let size = (radius * 0.86).max(8.0);
    ui.painter().label_at(center + Vec2::new(0.0, 0.3), Align2::CENTER_CENTER, &ini, font(Weight::SemiBold, size), fg);
}

/// Brand mark: a clay asterisk/spark used as the MARS glyph.
pub fn mars_mark(ui: &Ui, center: Pos2, radius: f32, color: Color32) {
    icons::paint_at(ui, Icon::Sparkle, center, radius * 2.0, color);
}

// ---------------------------------------------------------------------------
// Progress, spinners, skeleton
// ---------------------------------------------------------------------------

/// Rounded linear progress bar. `progress` in 0..=1. When `indeterminate`, a
/// 35% sheen sweeps across the track.
pub fn progress_bar(ui: &Ui, th: &Theme, rect: Rect, progress: f32, indeterminate: bool, color: Color32) {
    let p = ui.painter();
    let track = rect;
    p.rect_filled(track, radius::PILL, th.pal.over(th.pal.border, th.pal.bg_main));
    let r = track.height() * 0.5;
    if indeterminate {
        let t = (ui.input(|i| i.time) as f32 * 1.35).fract();
        let w = (track.width() * 0.34).max(24.0);
        let x = track.left() - w + (track.width() + w) * motion::ease_in_out(t);
        let seg = Rect::from_min_size(Pos2::new(x.max(track.left()), track.top()), Vec2::new((x + w).min(track.right()) - x.max(track.left()), track.height()));
        if seg.width() > 1.0 {
            p.rect_filled(seg, radius::PILL, color);
        }
    } else if progress > 0.0 {
        let w = (track.width() * progress.clamp(0.0, 1.0)).max(track.height());
        let fill = Rect::from_min_size(track.min, Vec2::new(w.min(track.width()), track.height()));
        p.rect_filled(fill, radius::PILL, color);
    }
}

/// Claude-style clay asterisk: eight rounded spokes. Rotates while busy, breathes when idle.
pub fn asterisk(ui: &Ui, th: &Theme, center: Pos2, size: f32, time: f64, spinning: bool, color: Option<Color32>) {
    let color = color.unwrap_or(th.pal.clay);
    let p = ui.painter();
    let r = size * 0.5;
    let rot = if spinning && !th.pal.dark && false { (time * 1.6) as f32 } else if spinning { (time * 1.8) as f32 } else { 0.0 };
    let spokes = 8;
    let stroke_w = (size * 0.13).max(1.4);
    let scale = if spinning { 1.0 } else { 0.92 + 0.06 * ((time * 2.4).sin() as f32) };
    for i in 0..spokes {
        let a = rot + std::f32::consts::TAU * i as f32 / spokes as f32;
        let dir = Vec2::new(a.cos(), a.sin());
        let inner = r * 0.30 * scale;
        let outer = r * 0.95 * scale;
        let a_pt = center + dir * inner;
        let b_pt = center + dir * outer;
        p.line_segment([a_pt, b_pt], Stroke::new(stroke_w, color));
        p.circle_filled(a_pt, stroke_w * 0.5, color);
        p.circle_filled(b_pt, stroke_w * 0.5, color);
    }
    p.circle_filled(center, stroke_w * 0.52, color);
}

/// Three-dot thinking wave in clay.
pub fn dot_wave(ui: &Ui, th: &Theme, start: Pos2, time: f64, color: Color32) {
    let p = ui.painter();
    for i in 0..3 {
        let phase = (time * 1.9 - i as f64 * 0.15) as f32;
        let f = phase.fract();
        let (dy, a) = wave_state(f);
        p.circle_filled(start + Vec2::new(i as f32 * 7.0, dy), 1.8, alpha(color, a));
    }
}

/// CDS `timeline-quiet-dot` motion: 1.9s, opacity 0.29 → 1 → 1 → 0, y +2 → -2.5 → 0.
pub fn wave_state(t: f32) -> (f32, f32) {
    let t = t.rem_euclid(1.0);
    if t < 0.08 {
        (2.0, 0.0)
    } else if t < 0.22 {
        let k = motion::ease_out_cubic((t - 0.08) / 0.14);
        (2.0 + (-4.5) * k, k)
    } else if t < 0.36 {
        let k = (t - 0.22) / 0.14;
        (-2.5 + 2.5 * k, 1.0)
    } else if t < 0.70 {
        (0.0, 1.0)
    } else if t < 0.90 {
        let k = (t - 0.70) / 0.20;
        (0.0, 1.0 - k)
    } else {
        (0.0, 0.0)
    }
}

/// 105° skeleton sweep placeholder.
pub fn skeleton(ui: &Ui, th: &Theme, rect: Rect, corner: u8) {
    let p = ui.painter();
    let base = if th.pal.dark { alpha(Color32::WHITE, 14.0) } else { alpha(Color32::from_rgb(20, 19, 18), 16.0) };
    p.rect_filled(rect, corner, base);
    let t = (ui.input(|i| i.time) as f32 * 0.85).fract();
    let sweep_w = (rect.width() * 0.5).max(40.0);
    let x = rect.left() - sweep_w + (rect.width() + sweep_w) * t;
    let clip = rect.intersect(Rect::from_min_max(Pos2::new(x, rect.top()), Pos2::new(x + sweep_w, rect.bottom())));
    if clip.width() > 1.0 {
        let sheen = if th.pal.dark { alpha(Color32::WHITE, 26.0) } else { alpha(Color32::WHITE, 170.0) };
        let clear = if th.pal.dark { alpha(Color32::WHITE, 0.0) } else { alpha(Color32::WHITE, 0.0) };
        let left = Rect::from_min_max(Pos2::new(clip.left(), rect.top()), Pos2::new(clip.center().x, rect.bottom()));
        let right = Rect::from_min_max(Pos2::new(clip.center().x, rect.top()), Pos2::new(clip.right(), rect.bottom()));
        let mesh_p = p.with_clip_rect(rect);
        fade_rect(&mesh_p, left, clear, sheen);
        fade_rect(&mesh_p, right, sheen, clear);
    }
}

/// Context-window ring gauge (used in the model popover).
pub fn ring_gauge(ui: &Ui, th: &Theme, center: Pos2, radius: f32, fraction: f32, color: Color32, track: Color32) {
    let p = ui.painter();
    let w = 4.0;
    p.circle_stroke(center, radius, Stroke::new(w, track));
    let frac = fraction.clamp(0.0, 1.0);
    if frac > 0.0 {
        let n = ((frac * 48.0).ceil() as usize).max(1);
        let start = -std::f32::consts::FRAC_PI_2;
        let mut pts = Vec::with_capacity(n + 1);
        for i in 0..=n {
            let a = start + std::f32::consts::TAU * frac * (i as f32 / n as f32);
            pts.push(center + Vec2::new(a.cos(), a.sin()) * radius);
        }
        p.line(pts, Stroke::new(w, color));
    }
}

// ---------------------------------------------------------------------------
// Layout utilities
// ---------------------------------------------------------------------------

/// Create a child UI scoped to `rect` with top-left layout, without allocating.
pub fn scope_at<R>(ui: &mut Ui, rect: Rect, layout: egui::Layout, add: impl FnOnce(&mut Ui) -> R) -> R {
    ui.scope_builder(UiBuilder::new().max_rect(rect).layout(layout), add).inner
}

/// Draw a rounded card with fill and hairline border.
pub fn card_box(ui: &Ui, th: &Theme, rect: Rect, radius: u8, fill: Color32, border: Option<Color32>) {
    ui.painter().rect_filled(rect, radius, fill);
    if let Some(b) = border {
        ui.painter().rect_stroke(rect.shrink(0.5), CornerRadius::same(radius), Stroke::new(1.0, b), StrokeKind::Inside);
    }
}

/// Paint an elevated panel with a soft shadow and hairline.
pub fn elevated(ui: &Ui, th: &Theme, rect: Rect, radius: u8, fill: Color32) {
    let p = ui.painter();
    p.soft_shadow(rect, radius, 26.0, 8.0, th.pal.shadow);
    p.soft_shadow(rect, radius, 8.0, 2.0, alpha(Color32::BLACK, if th.pal.dark { 66.0 } else { 16.0 }));
    p.rect_filled(rect, radius, fill);
    p.rect_stroke(rect.shrink(0.5), CornerRadius::same(radius), Stroke::new(1.0, th.pal.border), StrokeKind::Inside);
}

/// Small uppercase section label used in settings and sidebars.
pub fn section_label(ui: &Ui, th: &Theme, pos: Pos2, text: &str) {
    ui.painter().label_at(pos, Align2::LEFT_CENTER, text, font(Weight::SemiBold, 11.0), th.pal.text_muted);
}

/// Rich text layout job helper: multiple styled runs in one wrapped paragraph.
pub fn layout_job(ui: &Ui, width: f32, runs: &[(String, FontId, Color32)], line_height: Option<f32>) -> Arc<Galley> {
    let mut job = LayoutJob::default();
    job.wrap.max_width = width;
    if let Some(lh) = line_height {
        job.wrap.max_rows = 0;
        for (text, f, color) in runs {
            let mut fmt = TextFormat { font_id: f.clone(), color: *color, ..Default::default() };
            fmt.line_height = Some(lh);
            job.append(text, 0.0, fmt);
        }
    } else {
        for (text, f, color) in runs {
            job.append(text, 0.0, TextFormat { font_id: f.clone(), color: *color, ..Default::default() });
        }
    }
    ui.painter().layout_job(job)
}

/// Apply egui's base visuals so built-in pieces (TextEdit selection, scroll bars) match the theme.
pub fn apply_egui_style(ctx: &egui::Context, th: &Theme, font_scale: f32) {
    let mut visuals = if th.dark() { egui::Visuals::dark() } else { egui::Visuals::light() };
    let p = &th.pal;
    visuals.panel_fill = p.bg_main;
    visuals.window_fill = p.bg_popover;
    visuals.extreme_bg_color = p.bg_input;
    visuals.faint_bg_color = p.bg_table_head;
    visuals.override_text_color = Some(p.text_primary);
    visuals.selection.bg_fill = p.selection;
    visuals.selection.stroke = Stroke::new(1.0, p.clay);
    visuals.hyperlink_color = p.text_link;
    visuals.widgets.noninteractive.bg_stroke = Stroke::new(1.0, p.border);
    visuals.widgets.inactive.bg_stroke = Stroke::new(1.0, p.border);
    visuals.widgets.hovered.bg_stroke = Stroke::new(1.0, p.border_strong);
    visuals.widgets.active.bg_stroke = Stroke::new(1.0, p.border_strong);
    // Scrollbars: thin, rounded, faint until hovered.
    visuals.widgets.inactive.bg_fill = p.scrollbar;
    visuals.widgets.hovered.bg_fill = p.scrollbar_hover;
    visuals.widgets.active.bg_fill = p.scrollbar_hover;
    ctx.set_visuals_of(if th.dark() { egui::Theme::Dark } else { egui::Theme::Light }, visuals);
    ctx.set_theme(if th.dark() { egui::ThemePreference::Dark } else { egui::ThemePreference::Light });
    ctx.all_styles_mut(|s| {
        s.spacing.item_spacing = Vec2::new(8.0, 8.0);
        s.spacing.button_padding = Vec2::new(8.0, 4.0);
        s.spacing.scroll = egui::style::ScrollStyle::floating();
        s.spacing.scroll.bar_width = 6.0;
        s.spacing.scroll.floating = true;
        s.spacing.scroll.dormant_background_opacity = 0.0;
        s.spacing.scroll.active_background_opacity = 0.0;
        s.spacing.scroll.dormant_handle_opacity = 0.0;
        s.spacing.scroll.active_handle_opacity = 1.0;
        s.spacing.scroll.interact_handle_opacity = 1.0;
        s.interaction.selectable_labels = false;
        s.animation_time = 0.14;
    });
    let _ = (font_scale, motion::DUR_BASE);
}

/// Draw an avatar with a soft ring, returning its rect.
#[allow(clippy::too_many_arguments)]
pub fn avatar(ui: &mut Ui, th: &Theme, name: &str, color_idx: usize, size: f32, ring: Option<Color32>) -> Rect {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(size), Sense::hover());
    avatar_at(ui, th, rect.center(), size * 0.5, name, color_idx, ring);
    rect
}

/// Tiny status dot (CDS `.status-dot`, 6px).
pub fn status_dot(ui: &Ui, center: Pos2, color: Color32, pulse: bool, time: f64) {
    let a = if pulse { 0.55 + 0.45 * ((time * 3.0).sin() as f32 * 0.5 + 0.5) } else { 1.0 };
    let c = alpha(color, a);
    ui.painter().circle_filled(center, 4.0, alpha(color, 0.18 * a));
    ui.painter().circle_filled(center, 3.0, c);
}

/// Cursor helper.
pub fn pointer(ui: &Ui, resp: &Response, cursor: CursorIcon) {
    if resp.hovered() {
        ui.ctx().set_cursor_icon(cursor);
    }
}

/// Plain label with palette-aware color; returns the galley rect.
pub fn label(ui: &mut Ui, th: &Theme, text: &str, weight: Weight, size: f32, color: Color32) -> Rect {
    let f = font(weight, size);
    let sz = ui.painter().measure(text, f.clone());
    let (rect, _) = ui.allocate_exact_size(Vec2::new(sz.x, sz.y.max(size + 4.0)), Sense::hover());
    ui.painter().label_at(Pos2::new(rect.left(), rect.center().y), Align2::LEFT_CENTER, text, f, color);
    let _ = th;
    rect
}
