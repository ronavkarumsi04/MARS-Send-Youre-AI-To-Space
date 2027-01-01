//! Centered sheets: onboarding, setup/install, update, keyboard shortcuts and about.

use egui::{Align, Align2, Color32, CornerRadius, Id, Layout, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2};

use crate::icons::{self, Icon};
use crate::markdown;
use crate::model::*;
use crate::state::*;
use crate::theme::{with_alpha, alpha, font, mix, mono, num, rgb, serif, Theme, ThemePref, Weight};
use crate::update::{CURRENT_VERSION, INSTALL_STEPS, SetupOutcome, StepState, UpdateStage};
use crate::widgets::{self, BtnKind, BtnSize, FieldOpts, Paint, PillTone};
use crate::views::settings::Ctx;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn frame(ui: &mut Ui, th: &Theme, st: &mut AppState, acts: &mut Vec<Action>, screen: Rect, w: f32, h: f32, tag: &str, scrim_closes: bool, close: Option<Action>) -> Option<Rect> {
    let e = ui.ctx().animate_bool_with_time(Id::new(("sheet-in", tag)), true, 0.2);
    let p = ui.painter().clone();
    let scrim = ui.interact(screen, Id::new(("sheet-scrim", tag)), Sense::click());
    p.rect_filled(screen, 0.0, with_alpha(th.pal.backdrop, 0.62 * e));
    if scrim_closes && (scrim.clicked() || scrim.secondary_clicked()) {
        acts.push(Action::CloseOverlay);
        return None;
    }
    let w = w.min(screen.width() - 24.0);
    let h = h.min(screen.height() - 24.0);
    let rect = Rect::from_center_size(screen.center() + Vec2::new(0.0, (1.0 - e) * 14.0), Vec2::new(w, h));
    p.soft_shadow(rect, 18, 48.0, 16.0, alpha(Color32::BLACK, if th.dark() { 130.0 } else { 38.0 }));
    p.soft_shadow(rect, 18, 12.0, 3.0, alpha(Color32::BLACK, if th.dark() { 80.0 } else { 15.0 }));
    p.rect_filled(rect, 18.0, th.pal.bg_popover);
    p.hairline(rect, 18, th.pal.border_strong);
    let _ = ui.interact(rect, Id::new(("sheet-card", tag)), Sense::click());
    if let Some(a) = close {
        let xr = Rect::from_center_size(Pos2::new(rect.right() - 28.0, rect.top() + 30.0), Vec2::splat(30.0));
        let resp = widgets::icon_button_at(ui, th, xr, Icon::X, 17.0, BtnKind::Ghost, false, ("sheet-x", tag));
        if resp.clicked() {
            acts.push(a);
        }
        widgets::tip(&mut st.tooltip, ui, &format!("tip-sheet-x-{tag}"), xr, "Close", Some("esc"));
    }
    Some(rect)
}

/// Header with an icon tile, title and wrapped subtitle. Returns the y where body content can start.
fn head(ui: &mut Ui, th: &Theme, c: &mut Ctx, rect: Rect, icon: Option<Icon>, spin: bool, title: &str, subtitle: &str, pad_r: f32) -> f32 {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let tile = Rect::from_min_size(Pos2::new(rect.left() + 28.0, rect.top() + 26.0), Vec2::splat(40.0));
    p.rect_filled(tile, 11.0, alpha(if th.dark() { pal.clay } else { pal.brand }, 0.13));
    if spin {
        widgets::asterisk(ui, th, tile.center(), 21.0, c.now, true, Some(if th.dark() { pal.clay } else { pal.brand }));
    } else if let Some(ic) = icon {
        icons::paint_at(ui, ic, tile.center(), 20.0, if th.dark() { pal.clay } else { pal.brand });
    }
    p.label_at(Pos2::new(tile.right() + 14.0, rect.top() + 38.0), Align2::LEFT_CENTER, title, font(Weight::SemiBold, 19.0), pal.text_primary);
    let g = p.layout_job(markdown::plain_job(subtitle, font(Weight::Regular, 13.0), pal.text_secondary, rect.width() - (tile.right() + 14.0 - rect.left()) - pad_r, 1.45, 13.0));
    let sh = g.size().y;
    p.galley(Pos2::new(tile.right() + 14.0, rect.top() + 53.0), g, pal.text_secondary);
    rect.top() + 80.0 + (sh - 18.0).max(0.0) + 4.0
}

fn footer_buttons(ui: &mut Ui, th: &Theme, tag: &str, rect: Rect, buttons: &[(&str, BtnKind, Option<Icon>, Option<Action>, bool)]) -> Option<Action> {
    let h = 34.0;
    let gap = 8.0;
    let widths: Vec<f32> = buttons.iter().map(|(label, kind, icon, _, _)| widgets::button_width(ui, th, *kind, label, *icon, None, BtnSize::Md)).collect();
    let total: f32 = widths.iter().sum::<f32>() + gap * (buttons.len().saturating_sub(1)) as f32;
    let mut x = rect.right() - 26.0 - total;
    let y = rect.bottom() - 26.0 - h * 0.5;
    let mut clicked = None;
    for (i, (label, kind, icon, action, disabled)) in buttons.iter().enumerate() {
        let r = Rect::from_min_size(Pos2::new(x, y - h * 0.5), Vec2::new(widths[i], h));
        let dis = *disabled || action.is_none();
        let resp = widgets::button_at(ui, th, r, *kind, label, *icon, None, BtnSize::Md, dis, format!("{tag}-f-{i}"));
        if resp.clicked() && !dis {
            clicked = action.clone();
        }
        x += widths[i] + gap;
    }
    clicked
}

fn footer_left(ui: &mut Ui, th: &Theme, tag: &str, rect: Rect, label: &str, icon: Option<Icon>, action: Action) -> Option<Action> {
    let w = widgets::button_width(ui, th, BtnKind::Ghost, label, icon, None, BtnSize::Md);
    let r = Rect::from_min_size(Pos2::new(rect.left() + 22.0, rect.bottom() - 26.0 - 17.0), Vec2::new(w, 34.0));
    if widgets::button_at(ui, th, r, BtnKind::Ghost, label, icon, None, BtnSize::Md, false, format!("{tag}-l-{label}")).clicked() { Some(action) } else { None }
}

/// Onboarding footer. Everything stays inside the right pane so buttons never
/// sit on the dark illustration panel.
fn onboard_footer(ui: &mut Ui, th: &Theme, rect: Rect, rx: f32, tag: &str, hint: &str, primary: (&str, Action), extra: Option<(&str, Action)>, back: Option<Action>) -> Option<Action> {
    let h = 34.0;
    let cy = rect.bottom() - 26.0;
    let pw = widgets::button_width(ui, th, BtnKind::Primary, primary.0, None, None, BtnSize::Md);
    let pr = Rect::from_min_size(Pos2::new(rect.right() - 26.0 - pw, cy - h * 0.5), Vec2::new(pw, h));
    let mut clicked = None;
    if widgets::button_at(ui, th, pr, BtnKind::Primary, primary.0, None, None, BtnSize::Md, false, format!("{tag}-primary")).clicked() {
        clicked = Some(primary.1);
    }
    if let Some((label, action)) = extra {
        let w = widgets::button_width(ui, th, BtnKind::Ghost, label, None, None, BtnSize::Md);
        let er = Rect::from_min_size(Pos2::new(pr.left() - 8.0 - w, cy - h * 0.5), Vec2::new(w, h));
        if widgets::button_at(ui, th, er, BtnKind::Ghost, label, None, None, BtnSize::Md, false, format!("{tag}-extra")).clicked() {
            clicked = Some(action);
        }
    }
    if let Some(action) = back {
        let w = widgets::button_width(ui, th, BtnKind::Ghost, "Back", Some(Icon::ArrowLeft), None, BtnSize::Md);
        let br = Rect::from_min_size(Pos2::new(rx + 22.0, cy - h * 0.5), Vec2::new(w, h));
        if widgets::button_at(ui, th, br, BtnKind::Ghost, "Back", Some(Icon::ArrowLeft), None, BtnSize::Md, false, format!("{tag}-back")).clicked() {
            clicked = Some(action);
        }
    } else if !hint.is_empty() {
        ui.painter().label_at(Pos2::new(rx + 34.0, cy), Align2::LEFT_CENTER, hint, font(Weight::Regular, 12.0), th.pal.text_muted);
    }
    clicked
}

fn footer_rule(ui: &Ui, th: &Theme, rect: Rect) {
    ui.painter().hline((rect.left() + 24.0)..=(rect.right() - 24.0), rect.bottom() - 74.0, Stroke::new(1.0, th.pal.divider));
}

fn big_progress(ui: &Ui, th: &Theme, x: f32, y: f32, w: f32, frac: f32, indeterminate: bool, color: Color32) {
    let rect = Rect::from_min_size(Pos2::new(x, y), Vec2::new(w, 6.0));
    widgets::progress_bar(ui, th, rect, frac.clamp(0.0, 1.0), indeterminate, color);
}

fn result_line(ui: &mut Ui, th: &Theme, st: &mut AppState, x: f32, y: f32, max_w: f32, now: f64, test: &AsyncTest, ok_text: &str) {
    let pal = &th.pal;
    match test {
        AsyncTest::Idle => {}
        AsyncTest::Testing { .. } => {
            widgets::asterisk(ui, th, Pos2::new(x + 8.0, y), 15.0, now, true, None);
            ui.painter().label_at(Pos2::new(x + 24.0, y), Align2::LEFT_CENTER, "Checking the key with OpenRouter…", font(Weight::Regular, 12.5), pal.text_secondary);
        }
        AsyncTest::Ok { latency_ms } => {
            icons::paint_at(ui, Icon::CircleCheck, Pos2::new(x + 8.0, y), 16.0, pal.success);
            ui.painter().label_at(Pos2::new(x + 25.0, y), Align2::LEFT_CENTER, &ok_text.replace("{ms}", &latency_ms.to_string()), font(Weight::Medium, 12.5), pal.success);
        }
        AsyncTest::Err { message } => {
            let g = ui.painter().layout_job(markdown::plain_job(message, font(Weight::Regular, 12.0), pal.danger, max_w - 26.0, 1.45, 12.0));
            let top = y - g.size().y * 0.5;
            icons::paint_at(ui, Icon::CircleAlert, Pos2::new(x + 8.0, top + 8.0), 16.0, pal.danger);
            ui.painter().galley(Pos2::new(x + 25.0, top), g, pal.danger);
        }
    }
    let _ = st;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

pub fn draw_sheet(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    match st.sheet {
        Sheet::Onboarding => onboarding(ui, st, th, acts, now, screen),
        Sheet::Setup => setup(ui, st, th, acts, now, screen),
        Sheet::Update => update(ui, st, th, acts, now, screen),
        Sheet::Shortcuts => shortcuts(ui, st, th, acts, now, screen),
        Sheet::About => about(ui, st, th, acts, now, screen),
        Sheet::MissionMap => crate::views::mission_map::sheet(ui, st, th, acts, now, screen),
        Sheet::Bases => crate::views::bases::sheet(ui, st, th, acts, now, screen),
        Sheet::None => {}
    }
}

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------

fn onboard_art(ui: &Ui, th: &Theme, r: Rect, step: usize) {
    let p = ui.painter().with_clip_rect(r);
    let rad = CornerRadius { nw: 18, ne: 0, sw: 18, se: 0 };
    // Deep-space navy with a warm ember glow behind the MARS disc.
    p.rect_filled(r, rad, rgb(0x050912));
    for i in 0..10 {
        let t = i as f32 / 9.0;
        let band = Rect::from_min_max(Pos2::new(r.left(), r.top() + r.height() * t), Pos2::new(r.right(), r.top() + r.height() * (t + 0.12)));
        p.rect_filled(band, 0.0, alpha(rgb(0x0E1B33), 0.55 * (1.0 - t)));
    }
    let c = Pos2::new(r.center().x, r.center().y - 6.0);
    let clay = rgb(0xF07A2A);
    let cream = rgb(0xECE6DC);
    // Soft radial glow built from concentric low-alpha circles.
    for i in (0..16).rev() {
        let rr = 164.0 - i as f32 * 9.0;
        p.circle_filled(c + Vec2::new(0.0, 26.0), rr, alpha(clay, 0.018 + (16 - i) as f32 * 0.0032));
    }
    // Orbit rings.
    for (i, rr) in [64.0f32, 104.0, 148.0, 198.0].iter().enumerate() {
        let a = [0.30, 0.22, 0.15, 0.09][i];
        p.circle_stroke(c + Vec2::new(0.0, 10.0), *rr, Stroke::new(1.0, alpha(cream, a)));
    }
    // Dashed ring ticks on the 104 ring.
    for k in 0..36 {
        let ang = k as f32 * std::f32::consts::TAU / 36.0 + 0.06;
        let dir = Vec2::new(ang.cos(), ang.sin());
        let a = c + Vec2::new(0.0, 10.0) + dir * 104.0;
        let col = if k % 9 == 0 { alpha(clay, 0.95) } else { alpha(rgb(0x5B9CF0), 0.42) };
        let rad_len = if k % 9 == 0 { 7.0 } else { 3.5 };
        p.line_segment([a, a + dir * rad_len], Stroke::new(if k % 9 == 0 { 2.0 } else { 1.2 }, col));
    }
    // Stars.
    let stars = [(0.16, 0.14, 1.4, 0.55), (0.82, 0.18, 1.8, 0.7), (0.74, 0.34, 1.1, 0.4), (0.12, 0.46, 1.2, 0.45), (0.9, 0.58, 1.5, 0.5), (0.22, 0.74, 1.6, 0.4), (0.66, 0.86, 1.3, 0.55), (0.36, 0.08, 1.0, 0.4), (0.48, 0.94, 1.2, 0.3)];
    for (fx, fy, sr, a) in stars {
        p.circle_filled(Pos2::new(r.left() + r.width() * fx, r.top() + r.height() * fy), sr, alpha(cream, a));
    }
    // Satellite on the 148 ring, angle differs per step so the art subtly reflects progress.
    let ang = [-0.62f32, -0.15, 0.42][step.min(2)] - std::f32::consts::FRAC_PI_4;
    let sat = c + Vec2::new(0.0, 10.0) + Vec2::new(ang.cos(), ang.sin()) * 148.0;
    p.circle_filled(sat, 10.0, alpha(rgb(0x5B9CF0), 0.22));
    p.circle_filled(sat, 4.0, rgb(0x5B9CF0));
    p.circle_filled(sat + Vec2::new(-1.2, -1.2), 1.4, alpha(cream, 0.9));
    // Central MARS mark: an ember planet disc carrying the "M" brand glyph.
    let pr = 46.0;
    p.circle_filled(c + Vec2::new(0.0, 8.0), pr + 14.0, alpha(clay, 0.14));
    p.circle_filled(c + Vec2::new(0.0, 8.0), pr, rgb(0xD9621F));
    p.circle_stroke(c + Vec2::new(0.0, 8.0), pr, Stroke::new(1.0, alpha(cream, 0.30)));
    // A faint terminator shadow gives the disc volume.
    p.circle_filled(c + Vec2::new(10.0, 17.0), pr * 0.86, alpha(rgb(0x7A2F0C), 0.35));
    let mg = p.layout_no_wrap("M".to_string(), serif(46.0), rgb(0x070B14));
    let mp = Pos2::new(c.x - mg.size().x * 0.5, c.y + 8.0 - mg.size().y * 0.5 - 1.0);
    p.galley(mp, mg, rgb(0x070B14));
    // Top wordmark and bottom caption.
    p.label_at(Pos2::new(r.left() + 26.0, r.top() + 30.0), Align2::LEFT_CENTER, "MARS", font(Weight::SemiBold, 12.5), alpha(cream, 0.9));
    p.label_at(Pos2::new(r.left() + 26.0, r.top() + 46.0), Align2::LEFT_CENTER, "DESKTOP WORKBENCH", font(Weight::Regular, 9.5), alpha(cream, 0.5));
    p.label_at(Pos2::new(r.left() + 26.0, r.bottom() - 68.0), Align2::LEFT_CENTER, "Built in Rust", serif(23.0), alpha(cream, 0.95));
    p.label_at(Pos2::new(r.left() + 26.0, r.bottom() - 38.0), Align2::LEFT_CENTER, "Native speed. Quiet interface.", font(Weight::Regular, 11.5), alpha(cream, 0.6));
}

fn onboard_dots(ui: &Ui, th: &Theme, x: f32, y: f32, step: usize) {
    let pal = &th.pal;
    let mut cx = x;
    for i in 0..3 {
        if i == step {
            let r = Rect::from_min_size(Pos2::new(cx, y - 3.0), Vec2::new(20.0, 6.0));
            ui.painter().rect_filled(r, 3.0, if th.dark() { pal.clay } else { pal.brand });
            cx += 26.0;
        } else {
            let done = i < step;
            ui.painter().circle_filled(Pos2::new(cx + 3.0, y), 3.0, if done { alpha(if th.dark() { pal.clay } else { pal.brand }, 0.55) } else { pal.border_strong });
            cx += 14.0;
        }
    }
}

fn onboarding(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let Some(rect) = frame(ui, th, st, acts, screen, 800.0, 570.0, "onboarding", false, Some(Action::OnboardFinish)) else { return };
    let pal = &th.pal;
    let p = ui.painter().clone();
    let art_w = (rect.width() * 0.36).clamp(240.0, 292.0);
    let art = Rect::from_min_size(rect.min, Vec2::new(art_w, rect.height()));
    let step = st.onboarding.step.min(2);
    onboard_art(ui, th, art, step);
    // Hairline seam between art and content.
    let rx = art.right();
    let rw = rect.right() - rx;
    let pad = 34.0;
    let cx = rx + pad;
    let cw = rw - pad * 2.0;
    let rail_y = rect.bottom() - 74.0;
    p.hline(rx..=(rect.right() - 24.0), rail_y, Stroke::new(1.0, pal.divider));

    // Step indicator.
    onboard_dots(ui, th, cx, rect.top() + 42.0, step);
    p.label_at(Pos2::new(rect.right() - 28.0 - 30.0, rect.top() + 42.0), Align2::RIGHT_CENTER, &format!("Step {} of 3", step + 1), font(Weight::Regular, 11.5), pal.text_muted);

    let mut c = Ctx { st, th, acts, now };
    let mut pending: Option<Action> = None;
    let mut top = rect.top() + 70.0;

    match step {
        0 => {
            p.label_at(Pos2::new(cx, top + 8.0), Align2::LEFT_CENTER, "WELCOME", font(Weight::SemiBold, 10.5), if th.dark() { pal.clay } else { pal.brand });
            top += 26.0;
            let g = p.layout_job(markdown::plain_job("A quieter way to get work done.", serif(37.0), pal.text_primary, cw, 1.08, 37.0));
            p.galley(Pos2::new(cx, top), g, pal.text_primary);
            // serif title is single line at this width; reserve two lines for narrow widths.
            let th_ = p.layout_job(markdown::plain_job("A quieter way to get work done.", serif(37.0), pal.text_primary, cw, 1.08, 37.0)).size().y;
            top += th_ + 14.0;
            let body_g = p.layout_job(markdown::plain_job("MARS is a desktop workbench for chat, agent tasks, artifacts and team. It runs natively, keeps your data on this computer, and shows its proof before you ship.", font(Weight::Regular, 13.5), pal.text_secondary, cw, 1.55, 13.5));
            let bh = body_g.size().y;
            p.galley(Pos2::new(cx, top), body_g, pal.text_secondary);
            top += bh + 22.0;
            let feats = [
                (Icon::MessageSquareText, "Talk to any model", "Use the free demo route, your own OpenRouter key or a local model."),
                (Icon::Bot, "Hand off a task", "The agent copies your project, asks before it writes, and runs checks in a sandbox."),
                (Icon::ShieldCheck, "See the proof", "Diffs, check logs and a verdict, ready to export as a patch."),
            ];
            for (ic, title, desc) in feats {
                let tile = Rect::from_min_size(Pos2::new(cx, top), Vec2::splat(34.0));
                p.rect_filled(tile, 10.0, pal.bg_card);
                p.rect_stroke(tile.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, pal.border), StrokeKind::Inside);
                icons::paint_at(ui, ic, tile.center(), 17.0, pal.text_secondary);
                p.label_at(Pos2::new(tile.right() + 12.0, top + 9.0), Align2::LEFT_CENTER, title, font(Weight::Medium, 13.5), pal.text_primary);
                let g2 = p.layout_job(markdown::plain_job(desc, font(Weight::Regular, 12.5), pal.text_muted, cw - 48.0, 1.45, 12.5));
                p.galley(Pos2::new(tile.right() + 12.0, top + 24.0), g2, pal.text_muted);
                top += 62.0;
            }
            pending = onboard_footer(ui, th, rect, rx, "ob0", "Takes about a minute", ("Get started", Action::OnboardNext), Some(("Skip setup", Action::OnboardFinish)), None);
        }
        1 => {
            p.label_at(Pos2::new(cx, top + 6.0), Align2::LEFT_CENTER, "CONNECT", font(Weight::SemiBold, 10.5), if th.dark() { pal.clay } else { pal.brand });
            top += 26.0;
            let g = p.layout_job(markdown::plain_job("Pick your model route.", serif(36.0), pal.text_primary, cw, 1.1, 36.0));
            let th_ = g.size().y;
            p.galley(Pos2::new(cx, top), g, pal.text_primary);
            top += th_ + 10.0;
            let body_g = p.layout_job(markdown::plain_job("MARS sends prompts through OpenRouter. Paste a key to use hosted models, or keep the free demo route and explore first.", font(Weight::Regular, 13.5), pal.text_secondary, cw, 1.55, 13.5));
            let bh = body_g.size().y;
            p.galley(Pos2::new(cx, top), body_g, pal.text_secondary);
            top += bh + 22.0;

            p.label_at(Pos2::new(cx, top + 8.0), Align2::LEFT_CENTER, "OpenRouter API key", font(Weight::Medium, 12.5), pal.text_primary);
            top += 22.0;
            let mut key = std::mem::take(&mut c.st.onboarding.key_input);
            let fr = Rect::from_min_size(Pos2::new(cx, top), Vec2::new(cw, 40.0));
            let out = widgets::text_field_at(ui, th, fr, &mut key, FieldOpts::new("ob-key", "sk-or-v1-…").leading(Icon::KeyRound).password(true).height(40.0).error(matches!(c.st.onboarding.key_test, AsyncTest::Err { .. })));
            let testing = matches!(c.st.onboarding.key_test, AsyncTest::Testing { .. });
            let has_key = !key.trim().is_empty();
            c.st.onboarding.key_input = key;
            if out.edit.changed() {
                if !matches!(c.st.onboarding.key_test, AsyncTest::Idle) {
                    c.st.onboarding.key_test = AsyncTest::Idle;
                }
            }
            top += 50.0;
            let tw = 116.0;
            let tr = Rect::from_min_size(Pos2::new(cx, top), Vec2::new(tw, 32.0));
            if widgets::button_at(ui, th, tr, BtnKind::Secondary, "Test key", Some(Icon::Zap), None, BtnSize::Sm, !has_key || testing, "ob-test").clicked() && has_key && !testing {
                pending = Some(Action::OnboardTestKey);
            }
            // The test result sits to the right of the button. State changes need another frame.
            let prev_ok = matches!(c.st.onboarding.key_test, AsyncTest::Ok { .. });
            let _ = prev_ok;
            top += 42.0;
            // Status line
            let test = c.st.onboarding.key_test.clone();
            let max_w = cw - 20.0;
            let st_now = &mut c.st;
            result_line(ui, th, st_now, cx + 4.0, top + 6.0, max_w, c.now, &test, "Key works · {ms} ms. It is saved encrypted when you finish.");
            top += 26.0;
            // Demo route card
            let cr = Rect::from_min_size(Pos2::new(cx, top + 4.0), Vec2::new(cw, 62.0));
            p.rect_filled(cr, 12.0, pal.bg_card);
            p.rect_stroke(cr.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
            icons::paint_at(ui, Icon::Sparkles, Pos2::new(cr.left() + 22.0, cr.center().y), 18.0, pal.text_secondary);
            p.label_at(Pos2::new(cr.left() + 42.0, cr.center().y - 9.0), Align2::LEFT_CENTER, "Free demo route", font(Weight::Medium, 13.0), pal.text_primary);
            p.label_at(Pos2::new(cr.left() + 42.0, cr.center().y + 9.0), Align2::LEFT_CENTER, "No key needed. Replies are simulated for this preview.", font(Weight::Regular, 12.0), pal.text_muted);
            widgets::pill_at(ui, th, Pos2::new(cr.right() - 14.0, cr.center().y), Align2::RIGHT_CENTER, "No key", PillTone::Neutral, None, false, 10.5);

            let ok = matches!(c.st.onboarding.key_test, AsyncTest::Ok { .. }) || c.st.settings.api_key_saved;
            let label = if ok { "Continue" } else { "Continue without a key" };
            pending = onboard_footer(ui, th, rect, rx, "ob1", "", (label, Action::OnboardNext), None, Some(Action::OnboardBack));
        }
        _ => {
            p.label_at(Pos2::new(cx, top + 6.0), Align2::LEFT_CENTER, "READY", font(Weight::SemiBold, 10.5), if th.dark() { pal.clay } else { pal.brand });
            top += 26.0;
            let g = p.layout_job(markdown::plain_job("You're set up.", serif(36.0), pal.text_primary, cw, 1.1, 36.0));
            let th_ = g.size().y;
            p.galley(Pos2::new(cx, top), g, pal.text_primary);
            top += th_ + 10.0;
            let body_g = p.layout_job(markdown::plain_job("Review your choices, then start. Everything can be changed later in Settings.", font(Weight::Regular, 13.5), pal.text_secondary, cw, 1.55, 13.5));
            let bh = body_g.size().y;
            p.galley(Pos2::new(cx, top), body_g, pal.text_secondary);
            top += bh + 20.0;

            let connected = c.st.settings.api_key_saved || matches!(c.st.onboarding.key_test, AsyncTest::Ok { .. });
            let rows: Vec<(Icon, &str, String, String, Option<usize>)> = vec![
                (Icon::Palette, "Theme", "Appearance".into(), theme_label(c.st.settings.theme).into(), Some(theme_index(c.st.settings.theme))),
                (Icon::Sparkles, "Model route", if connected { "OpenRouter key connected" } else { "Free demo route" }.into(), if connected { "Stored encrypted in the OS keychain".into() } else { "Simulated replies · no key needed".into() }, None),
                (Icon::FolderOpen, "Project", c.st.settings.project_name.clone(), c.st.settings.project_path.clone(), None),
            ];
            let card_h = 6.0 + rows.len() as f32 * 64.0 + 4.0;
            let card = Rect::from_min_size(Pos2::new(cx, top), Vec2::new(cw, card_h));
            p.rect_filled(card, 14.0, pal.bg_card);
            p.rect_stroke(card.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, pal.border), StrokeKind::Inside);
            for (i, (ic, label, value, sub, seg)) in rows.iter().enumerate() {
                let ry = card.top() + 6.0 + i as f32 * 64.0;
                if i > 0 {
                    p.hline((card.left() + 16.0)..=(card.right() - 16.0), ry, Stroke::new(1.0, pal.divider));
                }
                let cy = ry + 32.0;
                icons::paint_at(ui, *ic, Pos2::new(card.left() + 16.0 + 9.0, cy), 17.0, pal.text_secondary);
                p.label_at(Pos2::new(card.left() + 48.0, cy), Align2::LEFT_CENTER, *label, font(Weight::Regular, 12.5), pal.text_muted);
                if let Some(sel) = seg {
                    let sr = Rect::from_min_size(Pos2::new(card.right() - 16.0 - 216.0, cy - 15.0), Vec2::new(216.0, 30.0));
                    if let Some(idx) = widgets::segmented_at(ui, th, sr, &["Light", "Dark", "System"], *sel, "ob-theme") {
                        let pref = [ThemePref::Light, ThemePref::Dark, ThemePref::System][idx];
                        pending = Some(Action::SetSetting(SettingChange::Theme(pref)));
                    }
                } else {
                    let val_w = cw - 48.0 - 16.0 - 8.0;
                    let is_path = *ic == Icon::FolderOpen;
                    let vf = if is_path { mono(12.0) } else { font(Weight::Medium, 13.0) };
                    p.label_at(Pos2::new(card.right() - 16.0, cy - 8.0), Align2::RIGHT_CENTER, &p.ellipsize(value, vf.clone(), val_w), vf, pal.text_primary);
                    let sf = if is_path { mono(11.0) } else { font(Weight::Regular, 11.5) };
                    p.label_at(Pos2::new(card.right() - 16.0, cy + 9.0), Align2::RIGHT_CENTER, &p.ellipsize(sub, sf.clone(), val_w), sf, pal.text_muted);
                }
            }
            top += card_h + 14.0;
            let tail = if connected { "Change the route or the model at any time in Settings → Models." } else { "Add your OpenRouter key later in Settings → Models." };
            p.label_at(Pos2::new(cx, top + 8.0), Align2::LEFT_CENTER, tail, font(Weight::Regular, 12.0), pal.text_muted);

            pending = onboard_footer(ui, th, rect, rx, "ob2", "", ("Start using MARS", Action::OnboardFinish), None, Some(Action::OnboardBack));
        }
    }
    if let Some(a) = pending {
        c.acts.push(a);
    }
}

fn theme_label(p: ThemePref) -> &'static str {
    match p {
        ThemePref::Light => "Light",
        ThemePref::Dark => "Dark",
        ThemePref::System => "Match system",
    }
}

fn theme_index(p: ThemePref) -> usize {
    match p {
        ThemePref::Light => 0,
        ThemePref::Dark => 1,
        ThemePref::System => 2,
    }
}

// ---------------------------------------------------------------------------
// Setup / install components
// ---------------------------------------------------------------------------

fn setup(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let outcome_now = st.setup.outcome;
    let sheet_h = match outcome_now {
        SetupOutcome::Running => 566.0,
        SetupOutcome::Done | SetupOutcome::Failed => 508.0,
        SetupOutcome::Cancelled => 420.0,
    };
    let Some(rect) = frame(ui, th, st, acts, screen, 610.0, sheet_h, "setup", false, Some(Action::SetupCancel)) else { return };
    let pal = &th.pal;
    let p = ui.painter().clone();
    let mut c = Ctx { st, th, acts, now };
    let outcome = c.st.setup.outcome;
    let progress = c.st.setup.progress();
    let (title, subtitle, icon, spin) = match outcome {
        SetupOutcome::Running => ("Installing components", "MARS is downloading and verifying five components. This takes about six seconds on a typical connection.", Icon::Package, true),
        SetupOutcome::Done => ("Setup complete", "The workbench runtime and verification sandbox are installed and verified.", Icon::CircleCheck, false),
        SetupOutcome::Failed => ("Setup stopped", "One step did not finish. Steps that already completed are kept.", Icon::CircleAlert, false),
        SetupOutcome::Cancelled => ("Setup cancelled", "Nothing was changed on this computer.", Icon::Package, false),
    };
    let top = head(ui, th, &mut c, rect, Some(icon), spin, title, subtitle, 70.0);
    let cx = rect.left() + 30.0;
    let cw = rect.width() - 60.0;

    // Overall progress block
    let done_steps = c.st.setup.steps.iter().filter(|s| matches!(s.state, StepState::Done { .. } | StepState::Skipped)).count();
    let total_steps = c.st.setup.steps.len();
    let pct = (progress * 100.0).round() as u32;
    let bar_y = top + 6.0;
    let accent = match outcome {
        SetupOutcome::Failed => pal.danger,
        SetupOutcome::Done => pal.success,
        _ => if th.dark() { pal.clay } else { pal.brand },
    };
    big_progress(ui, th, cx, bar_y, cw - 58.0, progress, false, accent);
    p.label_at(Pos2::new(rect.right() - 30.0, bar_y + 3.0), Align2::RIGHT_CENTER, &format!("{pct}%"), num(15.0), pal.text_primary);
    p.label_at(Pos2::new(cx, bar_y + 24.0), Align2::LEFT_CENTER, &format!("{done_steps} of {total_steps} components"), font(Weight::Regular, 12.0), pal.text_muted);
    let total_bytes = if outcome == SetupOutcome::Running { "Downloading 83.7 MB total" } else { "83.7 MB installed" };
    p.label_at(Pos2::new(rect.right() - 30.0, bar_y + 24.0), Align2::RIGHT_CENTER, total_bytes, font(Weight::Regular, 12.0), pal.text_muted);

    // Step list
    let list_top = bar_y + 46.0;
    let row_h = 50.0;
    let steps = c.st.setup.steps.clone();
    for (i, s) in steps.iter().enumerate() {
        let r = Rect::from_min_size(Pos2::new(cx, list_top + i as f32 * (row_h + 4.0)), Vec2::new(cw, row_h));
        let running = matches!(s.state, StepState::Running { .. });
        let failed = matches!(s.state, StepState::Failed { .. });
        let done = matches!(s.state, StepState::Done { .. });
        if running {
            p.rect_filled(r, 11.0, pal.bg_card);
            p.rect_stroke(r.shrink(0.5), CornerRadius::same(11), Stroke::new(1.0, pal.border_strong), StrokeKind::Inside);
        } else if failed {
            p.rect_filled(r, 11.0, pal.danger_bg);
            p.rect_stroke(r.shrink(0.5), CornerRadius::same(11), Stroke::new(1.0, alpha(pal.danger, 0.32)), StrokeKind::Inside);
        }
        let icx = r.left() + 16.0 + 9.0;
        let cy = r.center().y;
        match &s.state {
            StepState::Pending => {
                p.circle_stroke(Pos2::new(icx, cy), 7.5, Stroke::new(1.5, pal.border_strong));
            }
            StepState::Running { .. } => {
                widgets::asterisk(ui, th, Pos2::new(icx, cy), 18.0, c.now, true, None);
            }
            StepState::Done { .. } => {
                p.circle_filled(Pos2::new(icx, cy), 9.0, pal.success_bg);
                icons::paint_at(ui, Icon::Check, Pos2::new(icx, cy), 13.0, pal.success);
            }
            StepState::Failed { .. } => {
                p.circle_filled(Pos2::new(icx, cy), 9.0, alpha(pal.danger, 0.14));
                icons::paint_at(ui, Icon::X, Pos2::new(icx, cy), 13.0, pal.danger);
            }
            StepState::Skipped => {
                icons::paint_at(ui, Icon::Minus, Pos2::new(icx, cy), 14.0, pal.text_muted);
            }
        }
        let title_col = match &s.state {
            StepState::Pending => pal.text_muted,
            StepState::Failed { .. } => pal.danger,
            _ => pal.text_primary,
        };
        p.label_at(Pos2::new(r.left() + 42.0, cy - 8.0), Align2::LEFT_CENTER, &s.title, font(if running || done { Weight::SemiBold } else { Weight::Medium }, 13.5), title_col);
        let sub = match &s.state {
            StepState::Failed { message } => message.clone(),
            _ => s.detail.clone(),
        };
        let sub_col = if failed { pal.danger } else { pal.text_muted };
        let sub_text = p.ellipsize(&sub, font(Weight::Regular, 12.0), cw - 42.0 - 86.0);
        p.label_at(Pos2::new(r.left() + 42.0, cy + 9.0), Align2::LEFT_CENTER, &sub_text, font(Weight::Regular, 12.0), sub_col);
        let right = match &s.state {
            StepState::Pending => s.bytes.clone(),
            StepState::Running { progress: sp } => format!("{}%", (sp * 100.0).round() as u32),
            StepState::Done { seconds } => format!("{seconds:.1}s"),
            StepState::Failed { .. } => "Stopped".to_string(),
            StepState::Skipped => "Skipped".to_string(),
        };
        let rc = match &s.state {
            StepState::Failed { .. } => pal.danger,
            StepState::Running { .. } => pal.text_primary,
            _ => pal.text_muted,
        };
        p.label_at(Pos2::new(r.right() - 16.0, cy), Align2::RIGHT_CENTER, &right, num(13.5), rc);
    }

    footer_rule(ui, th, rect);
    let mut pending: Option<Action> = None;
    match outcome {
        SetupOutcome::Running => {
            if let Some(a) = footer_left(ui, th, "setup", rect, "Cancel", None, Action::SetupCancel) { pending = Some(a); }
            p.label_at(Pos2::new(rect.right() - 30.0, rect.bottom() - 26.0), Align2::RIGHT_CENTER, "You can keep working while this runs", font(Weight::Regular, 12.0), pal.text_muted);
        }
        SetupOutcome::Done => {
            icons::paint_at(ui, Icon::ShieldCheck, Pos2::new(rect.left() + 34.0, rect.bottom() - 26.0), 17.0, pal.success);
            p.label_at(Pos2::new(rect.left() + 48.0, rect.bottom() - 26.0), Align2::LEFT_CENTER, "Sandbox and runtime verified", font(Weight::Regular, 12.0), pal.text_secondary);
            if let Some(a) = footer_buttons(ui, th, "setup", rect, &[("Finish", BtnKind::Primary, None, Some(Action::SetupFinish), false)]) { pending = Some(a); }
        }
        SetupOutcome::Failed => {
            if let Some(a) = footer_left(ui, th, "setup", rect, "Cancel", None, Action::SetupCancel) { pending = Some(a); }
            if let Some(a) = footer_buttons(ui, th, "setup", rect, &[("Retry from failed step", BtnKind::Primary, Some(Icon::RotateCw), Some(Action::SetupRetry), false)]) { pending = Some(a); }
        }
        SetupOutcome::Cancelled => {
            if let Some(a) = footer_buttons(ui, th, "setup", rect, &[("Close", BtnKind::Primary, None, Some(Action::SetupFinish), false)]) { pending = Some(a); }
        }
    }
    if let Some(a) = pending {
        c.acts.push(a);
    }
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

fn update(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let pal = &th.pal;
    let stage = st.update.stage.clone();
    let h = match &stage {
        UpdateStage::Idle | UpdateStage::Checking { .. } => 290.0,
        UpdateStage::UpToDate { .. } => 320.0,
        UpdateStage::Available { .. } => 408.0,
        UpdateStage::Downloading { .. } => 322.0,
        UpdateStage::Verifying { .. } => 300.0,
        UpdateStage::ReadyToRestart { .. } => 360.0,
        UpdateStage::Installing { .. } => 460.0,
        UpdateStage::Done { .. } => 308.0,
        UpdateStage::Failed { .. } => 420.0,
    };
    let Some(rect) = frame(ui, th, st, acts, screen, 570.0, h, "update", false, Some(Action::CloseOverlay)) else { return };
    let p = ui.painter().clone();
    let mut c = Ctx { st, th, acts, now };
    let cx = rect.left() + 30.0;
    let cw = rect.width() - 60.0;
    let accent = if th.dark() { pal.clay } else { pal.brand };
    let mut pending: Option<Action> = None;
    footer_rule(ui, th, rect);

    match stage {
        UpdateStage::Idle | UpdateStage::Checking { .. } => {
            let top = head(ui, th, &mut c, rect, None, true, "Checking for updates", "Looking for a newer version on the Stable channel. This takes a moment.", 70.0);
            big_progress(ui, th, cx, top + 10.0, cw, 0.0, true, accent);
            p.label_at(Pos2::new(cx, top + 36.0), Align2::LEFT_CENTER, &format!("You have version {CURRENT_VERSION} · Stable"), font(Weight::Regular, 12.5), pal.text_muted);
            p.label_at(Pos2::new(rect.right() - 30.0, rect.bottom() - 26.0), Align2::RIGHT_CENTER, "This usually takes two seconds", font(Weight::Regular, 12.0), pal.text_muted);
        }
        UpdateStage::UpToDate { checked_label } => {
            let top = head(ui, th, &mut c, rect, Some(Icon::CircleCheck), false, "MARS is up to date", &format!("Version {CURRENT_VERSION} is the newest build on your channel. Checked {}.", checked_label.to_lowercase()), 70.0);
            let card = Rect::from_min_size(Pos2::new(cx, top + 2.0), Vec2::new(cw, 76.0));
            p.rect_filled(card, 12.0, pal.bg_card);
            p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
            let rows = [("Installed", format!("{CURRENT_VERSION} · Stable")), ("Channel", channel_label(c.st.settings.update_channel).into()), ("Automatic checks", "On launch, when the setting is on".into())];
            for (i, (k, v)) in rows.iter().enumerate() {
                let yy = card.top() + 18.0 + i as f32 * 20.0 + 2.0;
                p.label_at(Pos2::new(card.left() + 14.0, yy), Align2::LEFT_CENTER, k, font(Weight::Regular, 12.0), pal.text_muted);
                p.label_at(Pos2::new(card.right() - 14.0, yy), Align2::RIGHT_CENTER, v, font(Weight::Medium, 12.0), pal.text_secondary);
            }
            pending = footer_buttons(ui, th, "upd", rect, &[("Check again", BtnKind::Secondary, Some(Icon::RefreshCw), Some(Action::UpdateCheck), false), ("Done", BtnKind::Primary, None, Some(Action::UpdateDismiss), false)]);
        }
        UpdateStage::Available { release } => {
            let top = head(ui, th, &mut c, rect, Some(Icon::CircleArrowUp), false, &format!("MARS {} is available", release.version), &format!("Published {} · {} MB · Stable channel", release.published, release.size_mb), 70.0);
            // Version card
            let card = Rect::from_min_size(Pos2::new(cx, top), Vec2::new(cw, 56.0));
            p.rect_filled(card, 12.0, alpha(accent, if th.dark() { 0.14 } else { 0.08 }));
            p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(accent, 0.3)), StrokeKind::Inside);
            icons::paint_at(ui, Icon::Rocket, Pos2::new(card.left() + 26.0, card.center().y), 19.0, accent);
            p.label_at(Pos2::new(card.left() + 48.0, card.center().y - 8.0), Align2::LEFT_CENTER, &format!("{CURRENT_VERSION}  →  {}", release.version), font(Weight::SemiBold, 14.0), pal.text_primary);
            p.label_at(Pos2::new(card.left() + 48.0, card.center().y + 10.0), Align2::LEFT_CENTER, "A restart is required after install. Your work is kept.", font(Weight::Regular, 12.0), pal.text_secondary);
            // Notes
            let ny = card.bottom() + 22.0;
            p.label_at(Pos2::new(cx, ny), Align2::LEFT_CENTER, &format!("What's new in {}", release.version), font(Weight::SemiBold, 13.0), pal.text_primary);
            let mut by = ny + 22.0;
            let notes_h = rect.bottom() - 90.0 - by;
            let mut clipped = false;
            for note in &release.notes {
                let g = p.layout_job(markdown::plain_job(note, font(Weight::Regular, 12.5), pal.text_secondary, cw - 18.0, 1.5, 12.5));
                let gh = g.size().y;
                if by + gh > ny + 22.0 + notes_h {
                    clipped = true;
                    break;
                }
                p.circle_filled(Pos2::new(cx + 4.0, by + 9.0), 2.2, accent);
                p.galley(Pos2::new(cx + 16.0, by), g, pal.text_secondary);
                by += gh + 8.0;
            }
            let _ = clipped;
            pending = footer_buttons(ui, th, "upd", rect, &[("Later", BtnKind::Ghost, None, Some(Action::UpdateDismiss), false), ("Download and install", BtnKind::Primary, Some(Icon::Download), Some(Action::UpdateDownload), false)]);
        }
        UpdateStage::Downloading { progress, speed_mbps, elapsed, release } => {
            let top = head(ui, th, &mut c, rect, Some(Icon::Download), false, &format!("Downloading {}", release.version), &format!("{} MB · Stable channel. You can keep working while it downloads.", release.size_mb), 70.0);
            let pct = (progress * 100.0).clamp(0.0, 100.0);
            p.label_at(Pos2::new(cx, top + 8.0), Align2::LEFT_CENTER, &format!("{pct:.0}%"), num(38.0), pal.text_primary);
            let done_mb = release.size_mb * progress;
            p.label_at(Pos2::new(cx, top + 44.0), Align2::LEFT_CENTER, &format!("{done_mb:.1} of {} MB", release.size_mb), font(Weight::Regular, 12.5), pal.text_secondary);
            let remain = ((1.0 - progress) * release.size_mb / speed_mbps.max(0.1)).max(0.0);
            let eta = if remain < 1.0 { "Less than a second left".to_string() } else { format!("About {remain:.0}s left") };
            p.label_at(Pos2::new(rect.right() - 30.0, top + 44.0), Align2::RIGHT_CENTER, &eta, font(Weight::Regular, 12.5), pal.text_secondary);
            big_progress(ui, th, cx, top + 68.0, cw, progress, false, accent);
            // Stats strip
            let sy = top + 94.0;
            let stat_w = (cw - 16.0) / 3.0;
            let stats = [("Speed", format!("{speed_mbps:.1} MB/s")), ("Downloaded", format!("{done_mb:.1} MB")), ("Elapsed", format!("{elapsed:.1}s"))];
            for (i, (k, v)) in stats.iter().enumerate() {
                let r = Rect::from_min_size(Pos2::new(cx + i as f32 * (stat_w + 8.0), sy), Vec2::new(stat_w, 52.0));
                p.rect_filled(r, 10.0, pal.bg_card);
                p.rect_stroke(r.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, pal.border), StrokeKind::Inside);
                p.label_at(Pos2::new(r.left() + 12.0, r.top() + 16.0), Align2::LEFT_CENTER, *k, font(Weight::Regular, 11.0), pal.text_muted);
                p.label_at(Pos2::new(r.left() + 12.0, r.top() + 35.0), Align2::LEFT_CENTER, v, font(Weight::Medium, 13.0), pal.text_primary);
            }
            pending = footer_buttons(ui, th, "upd", rect, &[("Cancel", BtnKind::Secondary, None, Some(Action::UpdateCancel), false)]);
        }
        UpdateStage::Verifying { progress, release } => {
            let top = head(ui, th, &mut c, rect, None, true, &format!("Verifying {}", release.version), "Checking the SHA-256 digest against the signed release manifest.", 70.0);
            big_progress(ui, th, cx, top + 8.0, cw, progress, false, accent);
            let card = Rect::from_min_size(Pos2::new(cx, top + 30.0), Vec2::new(cw, 44.0));
            p.rect_filled(card, 10.0, pal.bg_card);
            icons::paint_at(ui, Icon::ShieldCheck, Pos2::new(card.left() + 22.0, card.center().y), 16.0, pal.text_secondary);
            p.label_at(Pos2::new(card.left() + 42.0, card.center().y), Align2::LEFT_CENTER, "Nothing is installed until the signature matches.", font(Weight::Regular, 12.5), pal.text_secondary);
            p.label_at(Pos2::new(rect.right() - 30.0, rect.bottom() - 26.0), Align2::RIGHT_CENTER, &format!("{:.0}%", progress * 100.0), num(15.0), pal.text_primary);
        }
        UpdateStage::ReadyToRestart { release } => {
            let top = head(ui, th, &mut c, rect, Some(Icon::ShieldCheck), false, "Ready to restart", &format!("MARS {} was downloaded and verified. Installing takes a few seconds, then the app relaunches.", release.version), 70.0);
            let card = Rect::from_min_size(Pos2::new(cx, top + 2.0), Vec2::new(cw, 108.0));
            p.rect_filled(card, 12.0, pal.bg_card);
            p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
            let lines = [
                (Icon::Check, "Your chats, tasks and settings are kept."),
                (Icon::Check, "Running tasks pause and resume after the restart."),
                (Icon::Check, "If anything fails, MARS rolls back to 0.4.0 by itself."),
            ];
            for (i, (ic, text)) in lines.iter().enumerate() {
                let yy = card.top() + 22.0 + i as f32 * 24.0;
                icons::paint_at(ui, *ic, Pos2::new(card.left() + 22.0, yy), 14.0, pal.success);
                p.label_at(Pos2::new(card.left() + 38.0, yy), Align2::LEFT_CENTER, *text, font(Weight::Regular, 12.5), pal.text_secondary);
            }
            p.label_at(Pos2::new(cx, card.bottom() + 22.0), Align2::LEFT_CENTER, &format!("Installed size {} MB · release notes available on GitHub", release.size_mb), font(Weight::Regular, 12.0), pal.text_muted);
            pending = footer_buttons(ui, th, "upd", rect, &[("Later", BtnKind::Ghost, None, Some(Action::CloseOverlay), false), ("Install and restart", BtnKind::Primary, Some(Icon::RotateCw), Some(Action::UpdateInstall), false)]);
        }
        UpdateStage::Installing { step, step_progress, release } => {
            let top = head(ui, th, &mut c, rect, None, true, &format!("Installing {}", release.version), "Keep MARS open. This takes a few seconds and never touches your chats or tasks.", 70.0);
            let total = INSTALL_STEPS.len();
            let frac = (step as f32 + step_progress) / total as f32;
            big_progress(ui, th, cx, top + 4.0, cw, frac, false, accent);
            p.label_at(Pos2::new(cx, top + 24.0), Align2::LEFT_CENTER, &format!("Step {} of {total}", (step + 1).min(total)), font(Weight::Regular, 12.0), pal.text_muted);
            p.label_at(Pos2::new(rect.right() - 30.0, top + 24.0), Align2::RIGHT_CENTER, &format!("{:.0}%", frac * 100.0), num(14.5), pal.text_primary);
            let ly = top + 46.0;
            for (i, label) in INSTALL_STEPS.iter().enumerate() {
                let r = Rect::from_min_size(Pos2::new(cx, ly + i as f32 * 34.0), Vec2::new(cw, 32.0));
                let cur = i == step;
                let finished = i < step;
                if cur {
                    p.rect_filled(r, 9.0, pal.bg_card);
                    p.rect_stroke(r.shrink(0.5), CornerRadius::same(9), Stroke::new(1.0, pal.border_strong), StrokeKind::Inside);
                }
                let icx = r.left() + 14.0 + 8.0;
                let cy = r.center().y;
                if finished {
                    p.circle_filled(Pos2::new(icx, cy), 8.5, pal.success_bg);
                    icons::paint_at(ui, Icon::Check, Pos2::new(icx, cy), 12.0, pal.success);
                } else if cur {
                    widgets::asterisk(ui, th, Pos2::new(icx, cy), 16.0, c.now, true, None);
                } else {
                    p.circle_stroke(Pos2::new(icx, cy), 7.0, Stroke::new(1.5, pal.border_strong));
                }
                let col = if finished { pal.text_secondary } else if cur { pal.text_primary } else { pal.text_muted };
                p.label_at(Pos2::new(r.left() + 36.0, cy), Align2::LEFT_CENTER, *label, font(if cur { Weight::SemiBold } else { Weight::Regular }, 13.0), col);
                if cur {
                    // per-step bar
                    let bw = 90.0;
                    big_progress(ui, th, r.right() - 14.0 - bw, cy - 3.0, bw, step_progress, false, accent);
                }
            }
            p.label_at(Pos2::new(cx, rect.bottom() - 90.0), Align2::LEFT_CENTER, "Do not quit MARS while it installs.", font(Weight::Regular, 12.0), pal.text_muted);
            let _ = footer_buttons(ui, th, "upd", rect, &[("Installing…", BtnKind::Primary, None, None, true)]);
        }
        UpdateStage::Done { version } => {
            let top = head(ui, th, &mut c, rect, Some(Icon::Check), false, &format!("MARS {version} is installed"), "The new version is on disk. Restart MARS to start using it.", 70.0);
            let card = Rect::from_min_size(Pos2::new(cx, top + 2.0), Vec2::new(cw, 50.0));
            p.rect_filled(card, 12.0, pal.success_bg);
            p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(pal.success, 0.3)), StrokeKind::Inside);
            icons::paint_at(ui, Icon::ShieldCheck, Pos2::new(card.left() + 22.0, card.center().y), 17.0, pal.success);
            p.label_at(Pos2::new(card.left() + 42.0, card.center().y), Align2::LEFT_CENTER, "Signature verified · previous version kept for rollback", font(Weight::Regular, 12.5), pal.text_secondary);
            pending = footer_buttons(ui, th, "upd", rect, &[("Restart MARS", BtnKind::Primary, Some(Icon::RotateCw), Some(Action::UpdateRestart), false)]);
        }
        UpdateStage::Failed { during, message, detail, release } => {
            let top = head(ui, th, &mut c, rect, Some(Icon::CircleAlert), false, "Update failed", &format!("The update stopped during {during}. Your current installation was not changed."), 70.0);
            let card = Rect::from_min_size(Pos2::new(cx, top), Vec2::new(cw, 148.0));
            p.rect_filled(card, 12.0, pal.danger_bg);
            p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(pal.danger, 0.32)), StrokeKind::Inside);
            icons::paint_at(ui, Icon::CircleAlert, Pos2::new(card.left() + 24.0, card.top() + 26.0), 18.0, pal.danger);
            p.label_at(Pos2::new(card.left() + 42.0, card.top() + 26.0), Align2::LEFT_CENTER, &message, font(Weight::SemiBold, 13.5), pal.text_primary);
            let g = p.layout_job(markdown::plain_job(&detail, font(Weight::Regular, 12.5), pal.text_secondary, cw - 42.0 - 22.0, 1.55, 12.5));
            let gh = g.size().y;
            p.galley(Pos2::new(card.left() + 42.0, card.top() + 42.0), g, pal.text_secondary);
            let note_y = card.bottom() + 18.0;
            icons::paint_at(ui, Icon::Info, Pos2::new(cx + 8.0, note_y + 8.0), 15.0, pal.text_muted);
            p.label_at(Pos2::new(cx + 24.0, note_y + 8.0), Align2::LEFT_CENTER, &format!("Version {CURRENT_VERSION} is still active. Nothing was lost."), font(Weight::Regular, 12.0), pal.text_muted);
            let _ = (gh, release);
            pending = footer_buttons(ui, th, "upd", rect, &[("Close", BtnKind::Ghost, None, Some(Action::UpdateDismiss), false), ("Try again", BtnKind::Primary, Some(Icon::RefreshCw), Some(Action::UpdateRetry), false)]);
        }
    }
    if let Some(a) = pending {
        c.acts.push(a);
    }
}

fn channel_label(c: UpdateChannel) -> &'static str {
    match c {
        UpdateChannel::Stable => "Stable",
        UpdateChannel::Beta => "Beta",
    }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

pub fn shortcut_groups() -> Vec<(&'static str, Vec<(&'static str, &'static str)>)> {
    vec![
        ("General", vec![("Command palette", "⌘ K"), ("New Outpost", "⌘ N"), ("New agent task", "⇧ ⌘ A"), ("Toggle sidebar", "⌘ B"), ("Toggle light and dark", "⇧ ⌘ L"), ("Settings", "⌘ ,"), ("Keyboard shortcuts", "⌘ /"), ("Show shortcuts", "?"), ("Close dialog, menu or panel", "Esc")]),
        ("Go to", vec![("Outposts", "⌘ 1"), ("Agent", "⌘ 2"), ("Artifacts", "⌘ 3"), ("Customize", "⌘ 4"), ("Team", "⌘ 5")]),
        ("Writing a message", vec![("Send", "↩"), ("New line", "⇧ ↩"), ("Send from inside a field", "⌘ ↩"), ("Stop generating", "⌘ .")]),
        ("Agent tasks", vec![("Start the task", "⌘ ↩"), ("Approve the open dialog", "↩"), ("Cancel the open dialog", "Esc"), ("Open the inspector", "⇧ ⌘ I")]),
        ("Lists and menus", vec![("Move through items", "↑ ↓"), ("Open a submenu", "→"), ("Close a submenu or menu", "←"), ("Jump to the first result", "Home" )]),
    ]
}

fn shortcuts(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let _ = now;
    let Some(rect) = frame(ui, th, st, acts, screen, 840.0, 716.0, "shortcuts", true, Some(Action::CloseOverlay)) else { return };
    let pal = &th.pal;
    let p = ui.painter().clone();
    let tile = Rect::from_min_size(Pos2::new(rect.left() + 28.0, rect.top() + 26.0), Vec2::splat(40.0));
    p.rect_filled(tile, 11.0, alpha(if th.dark() { pal.clay } else { pal.brand }, 0.13));
    icons::paint_at(ui, Icon::Keyboard, tile.center(), 20.0, if th.dark() { pal.clay } else { pal.brand });
    p.label_at(Pos2::new(tile.right() + 14.0, rect.top() + 38.0), Align2::LEFT_CENTER, "Keyboard shortcuts", font(Weight::SemiBold, 19.0), pal.text_primary);
    p.label_at(Pos2::new(tile.right() + 14.0, rect.top() + 59.0), Align2::LEFT_CENTER, "Every action is also in a menu. On Windows and Linux, use Ctrl instead of Cmd.", font(Weight::Regular, 13.0), pal.text_secondary);
    let hdr_bottom = rect.top() + 86.0;
    p.hline(rect.left()..=rect.right(), hdr_bottom, Stroke::new(1.0, pal.divider));

    let groups = shortcut_groups();
    let body = Rect::from_min_max(Pos2::new(rect.left(), hdr_bottom + 1.0), rect.max);
    let col_gap = 22.0;
    let pad = 28.0;
    let col_w = (rect.width() - pad * 2.0 - col_gap) / 2.0;
    // Split groups into two balanced columns by row count.
    let mut left_groups = Vec::new();
    let mut right_groups = Vec::new();
    let mut lh = 0usize;
    let mut rh = 0usize;
    for (gi, g) in groups.iter().enumerate() {
        let hgt = g.1.len() + 2;
        if gi == 0 || lh <= rh {
            lh += hgt;
            left_groups.push(gi);
        } else {
            rh += hgt;
            right_groups.push(gi);
        }
    }
    let _ = (left_groups, right_groups);
    // Simple responsive grid: first 3 groups in the left column, remaining in the right.
    let split = 3.min(groups.len());
    let mut cols: [Vec<usize>; 2] = [Vec::new(), Vec::new()];
    let mut heights = [0usize, 0usize];
    for (gi, g) in groups.iter().enumerate() {
        let col = if gi < split && heights[0] <= heights[1] + 6 { 0 } else if heights[0] <= heights[1] { 0 } else { 1 };
        heights[col] += g.1.len() + 2;
        cols[col].push(gi);
    }
    ui.scope_builder(UiBuilder::new().max_rect(body).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt("shortcuts-scroll").auto_shrink([false, false]).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.add_space(22.0);
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.add_space(pad);
                for (ci, list) in cols.iter().enumerate() {
                    ui.vertical(|ui| {
                        ui.spacing_mut().item_spacing = Vec2::ZERO;
                        ui.set_width(col_w);
                        for gi in list {
                            let (gname, rows) = &groups[*gi];
                            ui.painter().label_at(Pos2::new(ui.cursor().min.x, ui.cursor().min.y + 10.0), Align2::LEFT_CENTER, *gname, font(Weight::SemiBold, 12.0), pal.text_secondary);
                            ui.add_space(26.0);
                            let card_h = rows.len() as f32 * 32.0 + 10.0;
                            let (cr, _) = ui.allocate_exact_size(Vec2::new(col_w, card_h), Sense::hover());
                            ui.painter().rect_filled(cr, 12.0, pal.bg_card);
                            ui.painter().rect_stroke(cr.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
                            for (ri, (label, keys)) in rows.iter().enumerate() {
                                let yy = cr.top() + 5.0 + ri as f32 * 32.0 + 16.0;
                                if ri > 0 {
                                    ui.painter().hline((cr.left() + 14.0)..=(cr.right() - 14.0), yy - 16.0, Stroke::new(1.0, alpha(pal.divider, 0.6)));
                                }
                                ui.painter().label_at(Pos2::new(cr.left() + 14.0, yy), Align2::LEFT_CENTER, *label, font(Weight::Regular, 13.0), pal.text_primary);
                                let toks: Vec<&str> = keys.split(' ').collect();
                                let mut kx = cr.right() - 14.0;
                                for tok in toks.iter().rev() {
                                    let kw = widgets::kbd_width(ui, tok);
                                    kx -= kw;
                                    widgets::kbd_at(ui, th, Pos2::new(kx + kw * 0.5, yy), Align2::CENTER_CENTER, tok, false);
                                    kx -= 4.0;
                                }
                            }
                            ui.add_space(18.0);
                        }
                    });
                    if ci == 0 {
                        ui.add_space(col_gap);
                    }
                }
            });
            ui.add_space(10.0);
        });
    });
}

// ---------------------------------------------------------------------------
// About
// ---------------------------------------------------------------------------

fn about(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let Some(rect) = frame(ui, th, st, acts, screen, 580.0, 600.0, "about", true, Some(Action::CloseOverlay)) else { return };
    let pal = &th.pal;
    let p = ui.painter().clone();
    let mut c = Ctx { st, th, acts, now };
    let cx = rect.left() + 30.0;
    let cw = rect.width() - 60.0;
    let accent = if th.dark() { pal.clay } else { pal.brand };

    // App tile and name
    let tile = Rect::from_min_size(Pos2::new(cx, rect.top() + 30.0), Vec2::splat(56.0));
    crate::app::sidebar::logo_tile(ui, th, tile.center(), 56.0);
    p.label_at(Pos2::new(tile.right() + 16.0, tile.top() + 18.0), Align2::LEFT_CENTER, "MARS Desktop", font(Weight::SemiBold, 21.0), pal.text_primary);
    p.label_at(Pos2::new(tile.right() + 16.0, tile.top() + 40.0), Align2::LEFT_CENTER, &format!("Version {CURRENT_VERSION} · Stable channel"), font(Weight::Regular, 13.0), pal.text_secondary);
    widgets::pill_at(ui, th, Pos2::new(tile.right() + 16.0 + 248.0, tile.top() + 19.0), Align2::LEFT_CENTER, "Native Rust", PillTone::Neutral, None, false, 10.5);

    let tagline_y = tile.bottom() + 22.0;
    let g = p.layout_job(markdown::plain_job("A focused desktop workbench for chat, agent tasks, artifacts and team. No browser engine, no web view, no telemetry.", font(Weight::Regular, 13.5), pal.text_secondary, cw, 1.55, 13.5));
    let gh = g.size().y;
    p.galley(Pos2::new(cx, tagline_y), g, pal.text_secondary);

    // Info table
    let info_y = tagline_y + gh + 20.0;
    let info_h = 118.0;
    let info = Rect::from_min_size(Pos2::new(cx, info_y), Vec2::new(cw, info_h));
    p.rect_filled(info, 12.0, pal.bg_card);
    p.rect_stroke(info.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let rows = [
        ("Version", format!("{CURRENT_VERSION} (build 2026.12.18)")),
        ("Runtime", "Rust 1.101 · egui 0.38 · glow renderer".into()),
        ("Data", "Stored only on this computer".into()),
        ("Updates", format!("Automatic checks · {}", channel_label(c.st.settings.update_channel))),
    ];
    for (i, (k, v)) in rows.iter().enumerate() {
        let yy = info.top() + 19.0 + i as f32 * 26.0;
        if i > 0 {
            p.hline((info.left() + 14.0)..=(info.right() - 14.0), yy - 13.0, Stroke::new(1.0, alpha(pal.divider, 0.7)));
        }
        p.label_at(Pos2::new(info.left() + 14.0, yy), Align2::LEFT_CENTER, *k, font(Weight::Regular, 12.5), pal.text_muted);
        p.label_at(Pos2::new(info.right() - 14.0, yy), Align2::RIGHT_CENTER, v, font(Weight::Medium, 12.5), pal.text_secondary);
    }

    // Quick actions
    let act_y = info.bottom() + 18.0;
    let btns: Vec<(&str, BtnKind, Option<Icon>, Option<Action>, bool)> = vec![
        ("Check for updates", BtnKind::Primary, Some(Icon::CircleArrowUp), Some(Action::OpenUpdate), false),
        ("Shortcuts", BtnKind::Secondary, Some(Icon::Keyboard), Some(Action::OpenShortcuts), false),
        ("Onboarding", BtnKind::Secondary, Some(Icon::Rocket), Some(Action::OpenOnboarding), false),
    ];
    let mut pending = footer_buttons_top(ui, th, "about", cx, cw, act_y, &btns);
    let _ = pending.take();

    // Credits
    let cred_y = act_y + 52.0;
    p.label_at(Pos2::new(cx, cred_y + 8.0), Align2::LEFT_CENTER, "Credits and licenses", font(Weight::SemiBold, 12.5), pal.text_secondary);
    let cred = Rect::from_min_size(Pos2::new(cx, cred_y + 22.0), Vec2::new(cw, rect.bottom() - 78.0 - (cred_y + 22.0)));
    p.rect_filled(cred, 12.0, pal.bg_card);
    p.rect_stroke(cred.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let items = [
        ("Design tokens", "MARS Shell token table (apps/shell/src/renderer/shell.css). Layout patterns reference open-claude-ui by Caho1 (MIT) and the Claude desktop app."),
        ("Icons", "Lucide 0.545.0 (ISC License)."),
        ("Typefaces", "Manrope, Inter, Barlow Condensed, IBM Plex Mono and Noto Emoji (SIL OFL 1.1)."),
    ];
    let mut yy = cred.top() + 14.0;
    for (k, v) in items {
        p.label_at(Pos2::new(cred.left() + 14.0, yy + 8.0), Align2::LEFT_CENTER, k, font(Weight::Medium, 12.5), pal.text_primary);
        let vg = p.layout_job(markdown::plain_job(v, font(Weight::Regular, 12.0), pal.text_muted, cw - 28.0, 1.45, 12.0));
        let vh = vg.size().y;
        p.galley(Pos2::new(cred.left() + 14.0, yy + 20.0), vg, pal.text_muted);
        yy += 20.0 + vh + 8.0;
    }

    footer_rule(ui, th, rect);
    p.label_at(Pos2::new(cx, rect.bottom() - 26.0), Align2::LEFT_CENTER, "© 2027 MARS · Send Your AI To Space", font(Weight::Regular, 12.0), pal.text_muted);
    let mut pending2 = footer_buttons(ui, th, "about-b", rect, &[("Close", BtnKind::Primary, None, Some(Action::CloseOverlay), false)]);
    if let Some(a) = pending.take() { pending2 = Some(a); }
    if let Some(a) = pending2 {
        c.acts.push(a);
    }
}

/// Row of buttons starting at `x` (left aligned) with a fixed top-left y.
fn footer_buttons_top(ui: &mut Ui, th: &Theme, tag: &str, x: f32, _max_w: f32, top: f32, buttons: &[(&str, BtnKind, Option<Icon>, Option<Action>, bool)]) -> Option<Action> {
    let h = 34.0;
    let gap = 8.0;
    let mut bx = x;
    let mut clicked = None;
    for (i, (label, kind, icon, action, disabled)) in buttons.iter().enumerate() {
        let w = widgets::button_width(ui, th, *kind, label, *icon, None, BtnSize::Md);
        let r = Rect::from_min_size(Pos2::new(bx, top), Vec2::new(w, h));
        let dis = *disabled || action.is_none();
        if widgets::button_at(ui, th, r, *kind, label, *icon, None, BtnSize::Md, dis, format!("{tag}-t-{i}")).clicked() && !dis {
            clicked = action.clone();
        }
        bx += w + gap;
    }
    clicked
}
