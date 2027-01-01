//! Skydive: live computer-use session surface.
//!
//! The controls here drive the real session engine (`crate::skydive`): per
//! session consent, the confirmation gate before sending/sharing/paying,
//! pause and resume, double-Escape Stop, and on-screen overlay notes. Real
//! screen capture and OS input are a later step (S2); the screen area is a
//! labelled preview canvas that draws the engine's active overlay notes.

use egui::{Align2, Color32, CornerRadius, Id, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, Vec2};

use crate::app::C;
use crate::icons::{self, Icon};
use crate::markdown;
use crate::skydive::{self, Effect, OverlayAnnotation, OverlayKind, PendingConfirmation, SkydiveStatus};
use crate::state::{Action, SkydiveConsentKind};
use crate::theme::{alpha, font, mix, rgb, with_alpha, Weight};
use crate::widgets::{self, BtnKind, BtnSize, FieldOpts, Paint, PillTone};

const MAX_NOTES_SHOWN: usize = 5;

fn status_label(status: SkydiveStatus) -> &'static str {
    match status {
        SkydiveStatus::Off => "Off",
        SkydiveStatus::Listening => "Listening",
        SkydiveStatus::Acting => "Acting",
        SkydiveStatus::WaitingForYou => "Waiting for you",
        SkydiveStatus::Paused => "Paused",
        SkydiveStatus::Stopped => "Stopped",
    }
}

fn status_tone(status: SkydiveStatus) -> PillTone {
    match status {
        SkydiveStatus::Off => PillTone::Outline,
        SkydiveStatus::Listening => PillTone::Info,
        SkydiveStatus::Acting => PillTone::Success,
        SkydiveStatus::WaitingForYou => PillTone::Warning,
        SkydiveStatus::Paused => PillTone::Neutral,
        SkydiveStatus::Stopped => PillTone::Outline,
    }
}

/// Draw wrapped plain text and return its height. Used for short card copy.
fn para(ui: &Ui, x: f32, y: f32, w: f32, text: &str, size: f32, color: Color32, weight: Weight) -> f32 {
    let f = font(weight, size);
    let g = ui.painter().layout_job(markdown::plain_job(text, f, color, w.max(40.0), 1.45, size));
    let h = g.size().y;
    ui.painter().galley(Pos2::new(x, y), g, color);
    h
}

/// Floating Skydive launcher drawn over the active view. The app sidebar is
/// outside this module, so the entry lives here in the content corner.
pub fn launcher(c: &mut C, ui: &mut Ui, rect: Rect) {
    if c.st.skydive_open || c.st.any_modal_open() || c.st.settings.crash_test {
        return;
    }
    let th = c.th;
    let pal = &th.pal;
    let accent = if th.dark() { pal.clay } else { pal.brand };
    let w = 108.0;
    let h = 34.0;
    let r = Rect::from_min_size(Pos2::new(rect.right() - 18.0 - w, rect.bottom() - 18.0 - h), Vec2::new(w, h));
    let id = Id::new("skydive-launcher");
    let resp = ui.interact(r, id, Sense::click());
    let hv = ui.ctx().animate_bool_with_time(id.with("hv"), resp.hovered(), 0.12);
    let p = ui.painter().clone();
    p.soft_shadow(r, 17, 14.0, 4.0, alpha(Color32::BLACK, if th.dark() { 110.0 } else { 34.0 }));
    p.rect_filled(r, 17.0, mix(pal.bg_popover, pal.bg_hover, hv * 0.6));
    p.rect_stroke(r.shrink(0.5), CornerRadius::same(17), Stroke::new(1.0, mix(pal.border_strong, accent, 0.35 + hv * 0.3)), StrokeKind::Inside);
    icons::paint_at(ui, Icon::Sparkles, Pos2::new(r.left() + 18.0, r.center().y), 16.0, accent);
    p.label_at(Pos2::new(r.left() + 33.0, r.center().y), Align2::LEFT_CENTER, "Skydive", font(Weight::SemiBold, 13.0), pal.text_primary);
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if resp.clicked() {
        c.acts.push(Action::OpenSkydive);
    }
}

/// Draw the Skydive surface in the main content area.
pub fn draw(c: &mut C, ui: &mut Ui, rect: Rect) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let accent = if th.dark() { pal.clay } else { pal.brand };

    // A raw Escape key press feeds the engine guard (two presses stop). The
    // app's shortcut handler consumes Escape before views run, so read the raw
    // event list; the app only acts on Escape when another modal is open, and
    // opening Skydive closes those.
    let raw_escape = ui.input(|i| {
        i.raw.events.iter().any(|e| matches!(e, egui::Event::Key { key: egui::Key::Escape, pressed: true, .. }))
    });
    if raw_escape {
        c.acts.push(Action::SkydiveEscape);
    }

    let now_ms = c.st.skydive_now_ms();
    let status = c.st.skydive.engine.status();
    let active_session = status.is_active() || status == SkydiveStatus::Paused;

    // Scrim + panel.
    let scrim = ui.interact(rect, Id::new("skydive-scrim"), Sense::click());
    p.rect_filled(rect, 0.0, with_alpha(pal.backdrop, 0.56));
    let panel_w = (rect.width() - 44.0).clamp(320.0, 780.0);
    // The consent card is short; the live session needs room for the preview,
    // the confirmation banner and a few notes.
    let want_h = if active_session { 622.0 } else { 458.0 };
    let panel_h = (rect.height() - 24.0).min(want_h).max(300.0);
    let panel = Rect::from_center_size(rect.center(), Vec2::new(panel_w, panel_h));
    p.soft_shadow(panel, 18, 48.0, 16.0, alpha(Color32::BLACK, if th.dark() { 130.0 } else { 38.0 }));
    p.soft_shadow(panel, 18, 12.0, 3.0, alpha(Color32::BLACK, if th.dark() { 80.0 } else { 15.0 }));
    p.rect_filled(panel, 18.0, pal.bg_popover);
    p.hairline(panel, 18, pal.border_strong);
    let _card = ui.interact(panel, Id::new("skydive-card"), Sense::click());
    if scrim.clicked() && !rect.contains(ui.ctx().pointer_interact_pos().unwrap_or(Pos2::ZERO)) {
        c.acts.push(Action::CloseSkydive);
        return;
    }

    // ---- Header ----
    let tile = Rect::from_min_size(Pos2::new(panel.left() + 24.0, panel.top() + 20.0), Vec2::splat(40.0));
    p.rect_filled(tile, 11.0, alpha(accent, 0.13));
    icons::paint_at(ui, Icon::Sparkles, tile.center(), 20.0, accent);
    p.label_at(Pos2::new(tile.right() + 14.0, panel.top() + 34.0), Align2::LEFT_CENTER, "Skydive", font(Weight::SemiBold, 19.0), pal.text_primary);
    p.label_at(Pos2::new(tile.right() + 14.0, panel.top() + 53.0), Align2::LEFT_CENTER, "Live computer use — session controls and overlay layer.", font(Weight::Regular, 12.5), pal.text_secondary);
    widgets::pill_at(ui, th, Pos2::new(panel.right() - 58.0, panel.top() + 34.0), Align2::RIGHT_CENTER, status_label(status), status_tone(status), None, true, 11.5);
    let xr = Rect::from_center_size(Pos2::new(panel.right() - 28.0, panel.top() + 34.0), Vec2::splat(30.0));
    if widgets::icon_button_at(ui, th, xr, Icon::X, 17.0, BtnKind::Ghost, false, "skydive-x").clicked() {
        c.acts.push(Action::CloseSkydive);
    }
    widgets::tip(&mut c.st.tooltip, ui, "skydive-x", xr, "Close Skydive", None);
    p.hline((panel.left() + 1.0)..=(panel.right() - 1.0), panel.top() + 72.0, Stroke::new(1.0, pal.divider));

    let left = panel.left() + 24.0;
    let inner_w = panel.width() - 48.0;
    let body_top = panel.top() + 90.0;

    if !active_session {
        draw_consent(c, ui, panel, left, inner_w, body_top, status);
    } else {
        draw_active(c, ui, panel, left, inner_w, body_top, now_ms, status);
    }
}

fn draw_consent(c: &mut C, ui: &mut Ui, panel: Rect, left: f32, inner_w: f32, body_top: f32, status: SkydiveStatus) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let accent = if th.dark() { pal.clay } else { pal.brand };
    let mut y = body_top;

    if status == SkydiveStatus::Stopped {
        let msg = c.st.skydive.local_note.clone().unwrap_or_else(|| "Stopped — screen access ended.".into());
        let clean = skydive::sanitize_plain(&msg, 160);
        y += para(ui, left, y, inner_w, &clean, 12.5, pal.text_secondary, Weight::Medium) + 10.0;
    }

    let intro = "Skydive lets a Rover see your screen and use your mouse and keyboard while you watch. It asks before it sends, shares, pays, deletes or installs. Screen frames stay in memory only and are never recorded.";
    y += para(ui, left, y, inner_w, intro, 13.0, pal.text_secondary, Weight::Regular) + 14.0;

    // Consent switches card.
    let rows_h = 3.0 * 48.0;
    let card = Rect::from_min_size(Pos2::new(left, y), Vec2::new(inner_w, rows_h));
    p.rect_filled(card, 12.0, pal.bg_card);
    p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let rows: [(SkydiveConsentKind, Icon, bool, &str, &str); 3] = [
        (SkydiveConsentKind::Screen, Icon::Eye, c.st.skydive.consent_screen, "See my screen", "Live frames stay in memory only and are never recorded."),
        (SkydiveConsentKind::Input, Icon::Keyboard, c.st.skydive.consent_input, "Use my mouse and keyboard", "Clicks, typing and scrolling through Skydive's own cursor."),
        (SkydiveConsentKind::Audio, Icon::Mic, c.st.skydive.consent_audio, "Hear my voice (microphone)", "Optional — typing always works."),
    ];
    for (i, (kind, icon, on, title, sub)) in rows.iter().enumerate() {
        let ry = card.top() + i as f32 * 48.0;
        if i > 0 {
            p.hline((card.left() + 16.0)..=(card.right() - 16.0), ry, Stroke::new(1.0, alpha(pal.divider, 0.8)));
        }
        icons::paint_at(ui, *icon, Pos2::new(card.left() + 28.0, ry + 24.0), 17.0, if *on { accent } else { pal.text_muted });
        p.label_at(Pos2::new(card.left() + 48.0, ry + 17.0), Align2::LEFT_CENTER, title, font(Weight::Medium, 13.5), pal.text_primary);
        p.label_at(Pos2::new(card.left() + 48.0, ry + 34.0), Align2::LEFT_CENTER, sub, font(Weight::Regular, 11.5), pal.text_muted);
        let sw = Rect::from_min_size(Pos2::new(card.right() - 16.0 - 38.0, ry + 13.0), Vec2::new(38.0, 22.0));
        let resp = widgets::switch_at(ui, th, sw, *on, false, ("skydive-consent", i));
        if resp.clicked() {
            c.acts.push(Action::SkydiveConsent(*kind, !*on));
        }
    }
    y += rows_h + 16.0;

    // Start row.
    let can_start = c.st.skydive.consent_screen && c.st.skydive.consent_input;
    let start_w = widgets::button_width(ui, th, BtnKind::Primary, "Start Skydive", Some(Icon::Play), None, BtnSize::Md);
    let start_r = Rect::from_min_size(Pos2::new(left, y), Vec2::new(start_w, 36.0));
    if widgets::button_at(ui, th, start_r, BtnKind::Primary, "Start Skydive", Some(Icon::Play), None, BtnSize::Md, !can_start, "skydive-start").clicked() && can_start {
        c.acts.push(Action::SkydiveStart);
    }
    if !can_start {
        let hint = "Allow screen and input to start.";
        let hf = font(Weight::Regular, 12.0);
        let shown = p.ellipsize(hint, hf.clone(), (inner_w - start_w - 14.0).max(0.0));
        p.label_at(Pos2::new(start_r.right() + 12.0, start_r.center().y), Align2::LEFT_CENTER, &shown, hf, pal.text_muted);
    }
    y += 36.0 + 12.0;

    if let Some(note) = c.st.skydive.local_note.clone() {
        let clean = skydive::sanitize_plain(&note, 200);
        let f = font(Weight::Medium, 12.0);
        let shown = p.ellipsize(&clean, f.clone(), inner_w);
        p.label_at(Pos2::new(left, y + 8.0), Align2::LEFT_CENTER, &shown, f, pal.warning);
        y += 22.0;
    }

    let honest = "Screen capture and input control connect in a later step (S2). This build runs the real session rules: consent, confirmations, pause, overlays and Stop.";
    let _ = para(ui, left, y.min(panel.bottom() - 62.0), inner_w, honest, 11.5, pal.text_muted, Weight::Regular);
}

fn draw_active(c: &mut C, ui: &mut Ui, panel: Rect, left: f32, inner_w: f32, body_top: f32, now_ms: u64, status: SkydiveStatus) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let accent = if th.dark() { pal.clay } else { pal.brand };
    let cream = rgb(0xF4EDE3);

    // ---- Session bar ----
    let line = c.st.skydive.engine.status_line(now_ms);
    let line = skydive::sanitize_plain(&line, 120);
    let w_stop = widgets::button_width(ui, th, BtnKind::Danger, "Stop", Some(Icon::CircleStop), None, BtnSize::Sm);
    let pause_label = if status == SkydiveStatus::Paused { "Resume" } else { "Pause" };
    let pause_icon = if status == SkydiveStatus::Paused { Icon::Play } else { Icon::Pause };
    let w_pause = widgets::button_width(ui, th, BtnKind::Secondary, pause_label, Some(pause_icon), None, BtnSize::Sm);
    let w_esc = widgets::button_width(ui, th, BtnKind::Secondary, "Esc Esc", None, None, BtnSize::Sm);
    let by = body_top + 2.0;
    let stop_r = Rect::from_min_size(Pos2::new(left + inner_w - w_stop, by), Vec2::new(w_stop, 32.0));
    let pause_r = Rect::from_min_size(Pos2::new(stop_r.left() - 8.0 - w_pause, by), Vec2::new(w_pause, 32.0));
    let esc_r = Rect::from_min_size(Pos2::new(pause_r.left() - 8.0 - w_esc, by), Vec2::new(w_esc, 32.0));
    if widgets::button_at(ui, th, stop_r, BtnKind::Danger, "Stop", Some(Icon::CircleStop), None, BtnSize::Sm, false, "skydive-stop").clicked() {
        c.acts.push(Action::SkydiveStop);
    }
    let pause_act = if status == SkydiveStatus::Paused { Action::SkydiveResume } else { Action::SkydiveInterrupt };
    if widgets::button_at(ui, th, pause_r, BtnKind::Secondary, pause_label, Some(pause_icon), None, BtnSize::Sm, false, "skydive-pause").clicked() {
        c.acts.push(pause_act);
    }
    if widgets::button_at(ui, th, esc_r, BtnKind::Secondary, "Esc Esc", None, None, BtnSize::Sm, false, "skydive-esc").clicked() {
        c.acts.push(Action::SkydiveEscape);
    }
    let lf = font(Weight::Medium, 14.0);
    let shown = p.ellipsize(&line, lf.clone(), (esc_r.left() - left - 12.0).max(80.0));
    p.label_at(Pos2::new(left, by + 14.0), Align2::LEFT_CENTER, &shown, lf, pal.text_primary);
    let sub = if status == SkydiveStatus::Paused { "You have control. Skydive will not act until you resume." } else { "You can take over at any time — move the mouse or pause." };
    let sf = font(Weight::Regular, 11.5);
    let sub_shown = p.ellipsize(sub, sf.clone(), (esc_r.left() - left - 12.0).max(80.0));
    p.label_at(Pos2::new(left, by + 34.0), Align2::LEFT_CENTER, &sub_shown, sf, pal.text_muted);
    let mut y = body_top + 52.0;

    // ---- Confirmation card ----
    let pending: Option<PendingConfirmation> = c.st.skydive.engine.pending_confirmation().cloned();
    let mut banner = false;
    if status == SkydiveStatus::WaitingForYou {
        if let Some(pending) = pending {
            banner = true;
            let card = Rect::from_min_size(Pos2::new(left, y), Vec2::new(inner_w, 92.0));
            p.rect_filled(card, 12.0, pal.warning_bg);
            p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(pal.warning, 0.55)), StrokeKind::Inside);
            let w_decl = widgets::button_width(ui, th, BtnKind::Secondary, "Decline", None, None, BtnSize::Sm);
            let w_appr = widgets::button_width(ui, th, BtnKind::Primary, "Approve", Some(Icon::Check), None, BtnSize::Sm);
            let appr_r = Rect::from_min_size(Pos2::new(card.right() - 16.0 - w_appr, card.top() + 30.0), Vec2::new(w_appr, 32.0));
            let decl_r = Rect::from_min_size(Pos2::new(appr_r.left() - 8.0 - w_decl, card.top() + 30.0), Vec2::new(w_decl, 32.0));
            let text_w = (decl_r.left() - card.left() - 28.0).max(80.0);
            p.label_at(Pos2::new(card.left() + 16.0, card.top() + 20.0), Align2::LEFT_CENTER, "Waiting for your answer", font(Weight::SemiBold, 13.5), pal.text_primary);
            let sum = skydive::sanitize_plain(&pending.request_summary, 120);
            let sum = p.ellipsize(&sum, font(Weight::Medium, 13.0), text_w);
            p.label_at(Pos2::new(card.left() + 16.0, card.top() + 41.0), Align2::LEFT_CENTER, &sum, font(Weight::Medium, 13.0), pal.text_primary);
            let detail = format!("Wants to {} · nothing else runs until you answer.", effect_label(pending.effect));
            let detail = p.ellipsize(&detail, font(Weight::Regular, 11.5), text_w);
            p.label_at(Pos2::new(card.left() + 16.0, card.top() + 60.0), Align2::LEFT_CENTER, &detail, font(Weight::Regular, 11.5), pal.text_secondary);
            if widgets::button_at(ui, th, appr_r, BtnKind::Primary, "Approve", Some(Icon::Check), None, BtnSize::Sm, false, "skydive-approve").clicked() {
                c.acts.push(Action::SkydiveApprove);
            }
            if widgets::button_at(ui, th, decl_r, BtnKind::Secondary, "Decline", None, None, BtnSize::Sm, false, "skydive-decline").clicked() {
                c.acts.push(Action::SkydiveDecline);
            }
            y += 92.0 + 10.0;
        }
    }

    // ---- Paused banner ----
    if status == SkydiveStatus::Paused {
        banner = true;
        let card = Rect::from_min_size(Pos2::new(left, y), Vec2::new(inner_w, 48.0));
        p.rect_filled(card, 12.0, pal.bg_card);
        p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(accent, 0.4)), StrokeKind::Inside);
        p.label_at(Pos2::new(card.left() + 16.0, card.center().y), Align2::LEFT_CENTER, "You have control", font(Weight::SemiBold, 13.5), pal.text_primary);
        let w_res = widgets::button_width(ui, th, BtnKind::Primary, "Resume", Some(Icon::Play), None, BtnSize::Sm);
        let res_r = Rect::from_min_size(Pos2::new(card.right() - 14.0 - w_res, card.center().y - 15.0), Vec2::new(w_res, 30.0));
        if widgets::button_at(ui, th, res_r, BtnKind::Primary, "Resume", Some(Icon::Play), None, BtnSize::Sm, false, "skydive-resume-banner").clicked() {
            c.acts.push(Action::SkydiveResume);
        }
        y += 48.0 + 10.0;
    }

    // ---- Screen preview canvas ----
    let preview_h = if banner { 172.0 } else { 252.0 };
    let preview = Rect::from_min_size(Pos2::new(left, y), Vec2::new(inner_w, preview_h));
    let pp = p.with_clip_rect(preview);
    pp.rect_filled(preview, 12.0, rgb(0x0A1120));
    pp.rect_stroke(preview.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(cream, 0.14)), StrokeKind::Inside);
    // Window chrome strip.
    let chrome_h = 22.0;
    pp.rect_filled(Rect::from_min_max(preview.min, Pos2::new(preview.right(), preview.top() + chrome_h)), 0.0, alpha(cream, 0.06));
    for (i, col) in [rgb(0xE06C5A), rgb(0xE0B44A), rgb(0x5BB98B)].iter().enumerate() {
        pp.circle_filled(Pos2::new(preview.left() + 14.0 + i as f32 * 11.0, preview.top() + 11.0), 3.2, alpha(*col, 0.85));
    }
    let cap = "Screen preview (live capture not connected yet)";
    let cf = font(Weight::Regular, 10.5);
    pp.label_at(Pos2::new(preview.right() - 10.0, preview.top() + 11.0), Align2::RIGHT_CENTER, cap, cf, alpha(cream, 0.55));
    // Placeholder desktop: sidebar, content card, subtle rows and chart bars.
    let body = Rect::from_min_max(Pos2::new(preview.left() + 10.0, preview.top() + chrome_h + 8.0), Pos2::new(preview.right() - 10.0, preview.bottom() - 10.0));
    let side_w = (body.width() * 0.22).clamp(40.0, 130.0);
    let side = Rect::from_min_size(body.min, Vec2::new(side_w, body.height()));
    pp.rect_filled(side, 8.0, alpha(cream, 0.045));
    for i in 0..4 {
        let ry = side.top() + 12.0 + i as f32 * 14.0;
        if ry + 4.0 < side.bottom() {
            pp.rect_filled(Rect::from_min_size(Pos2::new(side.left() + 8.0, ry), Vec2::new((side_w - 16.0) * if i == 0 { 0.7 } else { 0.5 }, 4.0)), 2.0, alpha(cream, 0.10));
        }
    }
    let content = Rect::from_min_max(Pos2::new(side.right() + 8.0, body.top()), body.max);
    pp.rect_filled(content, 8.0, alpha(cream, 0.04));
    let bar_w = (content.width() - 28.0).max(20.0);
    pp.rect_filled(Rect::from_min_size(Pos2::new(content.left() + 14.0, content.top() + 14.0), Vec2::new((bar_w * 0.45).min(180.0), 7.0)), 3.0, alpha(cream, 0.13));
    pp.rect_filled(Rect::from_min_size(Pos2::new(content.left() + 14.0, content.top() + 28.0), Vec2::new((bar_w * 0.68).min(260.0), 5.0)), 2.0, alpha(cream, 0.08));
    let chart = Rect::from_min_size(Pos2::new(content.left() + 14.0, content.top() + 44.0), Vec2::new((content.width() * 0.55).max(60.0), (content.height() - 58.0).max(20.0)));
    pp.rect_filled(chart, 6.0, alpha(rgb(0x5B9CF0), 0.12));
    for i in 0..5 {
        let bh = chart.height() * (0.35 + 0.12 * ((i * 3 + 2) % 5) as f32);
        let bw = (chart.width() - 24.0) / 7.0;
        let br = Rect::from_min_size(Pos2::new(chart.left() + 12.0 + i as f32 * (bw + 4.0), chart.bottom() - 8.0 - bh), Vec2::new(bw * 0.7, bh));
        pp.rect_filled(br, 2.0, alpha(rgb(0x7FB2FF), 0.35));
    }

    // Overlay notes (normalized 0..1000 mapped to the preview rect).
    let mark = rgb(0xF07A2A);
    for ov in c.st.skydive.engine.active_overlays(now_ms) {
        draw_overlay(&pp, ui, preview, &ov, mark, cream);
    }

    // ---- Instruction row ----
    y = preview.bottom() + 12.0;
    let w_send = widgets::button_width(ui, th, BtnKind::Primary, "Send", Some(Icon::Send), None, BtnSize::Sm);
    let field_w = (inner_w - w_send - 10.0).max(80.0);
    let field_r = Rect::from_min_size(Pos2::new(left, y), Vec2::new(field_w, 38.0));
    let original = std::mem::take(&mut c.st.skydive.instruction);
    let mut draft = original.clone();
    let _ = widgets::text_field_at(ui, th, field_r, &mut draft, FieldOpts::new("skydive-instruction", "Tell Skydive what to do…").leading(Icon::Sparkles).height(38.0));
    let can_send = !draft.trim().is_empty();
    c.st.skydive.instruction = draft.clone();
    if draft != original {
        c.acts.push(Action::SkydiveSetInstruction(draft));
    }
    let send_r = Rect::from_min_size(Pos2::new(field_r.right() + 10.0, y + 3.0), Vec2::new(w_send, 32.0));
    if widgets::button_at(ui, th, send_r, BtnKind::Primary, "Send", Some(Icon::Send), None, BtnSize::Sm, !can_send, "skydive-send").clicked() && can_send {
        c.acts.push(Action::SkydiveSendInstruction);
    }
    y += 38.0 + 4.0;

    let caption = "No model loop is connected in this build — requests are recorded in the session log.";
    let cf = font(Weight::Regular, 11.5);
    let cap_shown = p.ellipsize(caption, cf.clone(), inner_w);
    p.label_at(Pos2::new(left, y + 9.0), Align2::LEFT_CENTER, &cap_shown, cf, pal.text_muted);
    y += 20.0;

    let bottom_limit = panel.bottom() - 14.0;
    if let Some(note) = c.st.skydive.local_note.clone() {
        if y + 16.0 <= bottom_limit {
            let clean = skydive::sanitize_plain(&note, 160);
            let nf = font(Weight::Medium, 12.0);
            let shown = p.ellipsize(&clean, nf.clone(), inner_w);
            p.label_at(Pos2::new(left, y + 8.0), Align2::LEFT_CENTER, &shown, nf, if status == SkydiveStatus::WaitingForYou { pal.warning } else { accent });
            y += 20.0;
        }
    }

    // ---- Session notes (last few instructions) ----
    let notes: Vec<String> = c.st.skydive.notes.iter().rev().take(MAX_NOTES_SHOWN).rev().cloned().collect();
    if notes.is_empty() {
        let f = font(Weight::Regular, 12.0);
        p.label_at(Pos2::new(left, y + 9.0), Align2::LEFT_CENTER, "Session notes will show here.", f, pal.text_placeholder);
    } else {
        let nf = font(Weight::Regular, 12.0);
        for note in notes {
            if y + 17.0 > bottom_limit {
                break;
            }
            let clean = skydive::sanitize_plain(&note, 200);
            let shown = p.ellipsize(&clean, nf.clone(), inner_w);
            p.label_at(Pos2::new(left, y + 8.0), Align2::LEFT_CENTER, &shown, nf.clone(), pal.text_secondary);
            y += 17.0;
        }
    }
}

fn effect_label(effect: Effect) -> &'static str {
    match effect {
        Effect::SendMessage => "send a message",
        Effect::Share => "share something",
        Effect::Pay => "pay",
        Effect::Delete => "delete something",
        Effect::Install => "install something",
        Effect::RunCommand => "run a command",
        Effect::ChangeAccount => "change an account",
        Effect::ReadOnly => "read only",
    }
}

fn draw_overlay(p: &egui::Painter, ui: &mut Ui, preview: Rect, ov: &OverlayAnnotation, mark: Color32, cream: Color32) {
    let sx = preview.left() + (ov.x / 1000.0) as f32 * preview.width();
    let sy = preview.top() + (ov.y / 1000.0) as f32 * preview.height();
    let sw = (ov.w / 1000.0) as f32 * preview.width();
    let sh = (ov.h / 1000.0) as f32 * preview.height();
    match ov.kind {
        OverlayKind::Ring => {
            let c = Pos2::new(sx + sw * 0.5, sy + sh * 0.5);
            let r = (sw.min(sh) * 0.5).max(12.0);
            p.circle_filled(c, r, alpha(mark, 0.10));
            p.circle_stroke(c, r, Stroke::new(2.5, mark));
            p.circle_stroke(c, r + 5.0, Stroke::new(1.0, alpha(mark, 0.35)));
        }
        OverlayKind::Box => {
            let r = Rect::from_min_size(Pos2::new(sx, sy), Vec2::new(sw.max(8.0), sh.max(8.0)));
            p.rect_filled(r, 8.0, alpha(mark, 0.08));
            p.rect_stroke(r, CornerRadius::same(8), Stroke::new(2.5, mark), StrokeKind::Inside);
        }
        OverlayKind::Arrow => {
            let from = Pos2::new(sx, sy);
            let to = Pos2::new(sx + sw, sy + sh);
            let d = to - from;
            if d.length() > 1.0 {
                p.line_segment([from, to], Stroke::new(2.5, mark));
                let ang = d.y.atan2(d.x);
                let head = 14.0;
                for side in [-0.5_f32, 0.5_f32] {
                    let a = ang + std::f32::consts::PI + side;
                    let a_pt = Pos2::new(to.x + head * a.cos(), to.y + head * a.sin());
                    p.line_segment([to, a_pt], Stroke::new(2.5, mark));
                }
            }
        }
        OverlayKind::Label => {
            let raw = ov.text.clone().unwrap_or_default();
            let text = skydive::sanitize_plain(&raw, 120);
            if text.is_empty() {
                return;
            }
            let f = font(Weight::SemiBold, 12.0);
            let tw = p.measure(&text, f.clone()).x;
            let chip_w = (sw.max(tw + 22.0)).min(preview.width() - 12.0);
            let chip_h = sh.max(26.0);
            let mut cx = sx;
            if cx + chip_w > preview.right() - 6.0 {
                cx = (preview.right() - 6.0 - chip_w).max(preview.left() + 6.0);
            }
            let cy = sy.clamp(preview.top() + 26.0, (preview.bottom() - chip_h - 4.0).max(preview.top() + 26.0));
            let chip = Rect::from_min_size(Pos2::new(cx, cy), Vec2::new(chip_w, chip_h));
            p.soft_shadow(chip, 9, 10.0, 3.0, alpha(Color32::BLACK, 0.35));
            p.rect_filled(chip, 9.0, rgb(0x111827));
            p.rect_stroke(chip.shrink(0.5), CornerRadius::same(9), Stroke::new(1.5, mark), StrokeKind::Inside);
            let shown = p.ellipsize(&text, f.clone(), chip_w - 20.0);
            p.label_at(Pos2::new(chip.left() + 10.0, chip.center().y), Align2::LEFT_CENTER, &shown, f, cream);
        }
    }
    let _ = ui;
}
