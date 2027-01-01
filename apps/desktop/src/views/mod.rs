//! View dispatch, shared scroll layout and the crash-recovery screen.

pub mod agent;
pub mod bases;
pub mod home;
pub mod library;
pub mod mission_map;
pub mod settings;
pub mod sheets;
pub mod skydive;
pub mod viewpanel;

use egui::{Align, Align2, Color32, CornerRadius, Id, Layout, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2};

use crate::app::C;
use crate::icons::{self, Icon};
use crate::model::*;
use crate::state::*;
use crate::theme::{alpha, font, mono, Weight};
use crate::update::CURRENT_VERSION;
use crate::widgets::{self, BtnKind, BtnSize, Paint};

pub fn draw(c: &mut C, ui: &mut Ui, rect: Rect) {
    if c.st.settings.crash_test {
        crash_screen(c, ui, rect);
        return;
    }
    if c.st.skydive_open {
        skydive::draw(c, ui, rect);
        return;
    }
    match c.st.view.clone() {
        View::Home => home::draw_home(c, ui, rect),
        View::Chat(id) => home::draw_chat(c, ui, rect, &id),
        View::Agent => agent::draw_agent(c, ui, rect),
        View::Task(id) => agent::draw_task(c, ui, rect, &id),
        View::Artifacts => library::draw_artifacts(c, ui, rect),
        View::Customize(kind) => library::draw_customize(c, ui, rect, kind),
        View::Team(ch) => library::draw_team(c, ui, rect, &ch),
    }
    skydive::launcher(c, ui, rect);
}

/// Vertical scroll area inside `rect` with a centered column of `col_w` points
/// and no item spacing (views add their own). The closure gets a `Ui` whose
/// cursor is the top-left of the column.
pub fn centered_scroll<R>(ui: &mut Ui, rect: Rect, id_salt: impl std::hash::Hash + std::fmt::Debug, col_w: f32, add: impl FnOnce(&mut Ui) -> R) -> R {
    let col_w = col_w.min(rect.width()).max(0.0);
    let pad = ((rect.width() - col_w) * 0.5).max(0.0);
    ui.scope_builder(UiBuilder::new().max_rect(rect).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt(id_salt).auto_shrink([false, false]).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.add_space(pad);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    ui.set_width(col_w);
                    add(ui)
                }).inner
            }).inner
        }).inner
    }).inner
}

// ---------------------------------------------------------------------------
// Crash recovery
// ---------------------------------------------------------------------------

fn crash_screen(c: &mut C, ui: &mut Ui, rect: Rect) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    p.rect_filled(rect, 0.0, pal.bg_main);
    let col_w = 520.0f32.min(rect.width() - 48.0);
    let cx = rect.center().x - col_w * 0.5;
    let mut y = rect.center().y - 262.0;

    // Soft backdrop glow behind the icon.
    let icon_c = Pos2::new(rect.center().x, y + 34.0);
    p.circle_filled(icon_c, 62.0, alpha(pal.warning, 0.07));
    p.circle_filled(icon_c, 42.0, alpha(pal.warning, 0.12));
    p.rect_filled(Rect::from_center_size(icon_c, Vec2::splat(58.0)), 17.0, pal.warning_bg);
    p.hairline(Rect::from_center_size(icon_c, Vec2::splat(58.0)), 17, alpha(pal.warning, 0.35));
    icons::paint_at(ui, Icon::TriangleAlert, icon_c, 28.0, pal.warning);
    y += 92.0;

    p.label_at(Pos2::new(rect.center().x, y), Align2::CENTER_CENTER, "MARS closed unexpectedly", font(Weight::SemiBold, 24.0), pal.text_primary);
    y += 32.0;
    let body = "The last session ended before it could finish. Your chats, tasks and settings are safe: MARS saves after every change.";
    let g = p.layout_job(crate::markdown::plain_job(body, font(Weight::Regular, 14.0), pal.text_secondary, col_w - 40.0, 1.55, 14.0));
    let gh = g.size().y;
    p.galley(Pos2::new(rect.center().x - g.size().x * 0.5, y), g, pal.text_secondary);
    y += gh + 22.0;

    // Details card
    let card = Rect::from_min_size(Pos2::new(cx, y), Vec2::new(col_w, 112.0));
    p.rect_filled(card, 14.0, pal.bg_card);
    p.rect_stroke(card.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let rows: [(&str, String); 3] = [
        ("Where", "Agent view · drawing a frame".into()),
        ("Build", format!("{CURRENT_VERSION} (2026.12.18) · release")),
        ("Recovered", format!("{} chats · {} tasks · settings intact", c.st.chats.len(), c.st.tasks.len())),
    ];
    for (i, (k, v)) in rows.iter().enumerate() {
        let yy = card.top() + 26.0 + i as f32 * 30.0;
        if i > 0 {
            p.hline((card.left() + 16.0)..=(card.right() - 16.0), yy - 15.0, Stroke::new(1.0, alpha(pal.divider, 0.7)));
        }
        p.label_at(Pos2::new(card.left() + 16.0, yy), Align2::LEFT_CENTER, *k, font(Weight::Regular, 12.5), pal.text_muted);
        let text = p.ellipsize(v, font(Weight::Medium, 12.5), col_w - 120.0);
        p.label_at(Pos2::new(card.right() - 16.0, yy), Align2::RIGHT_CENTER, &text, font(Weight::Medium, 12.5), pal.text_primary);
    }
    y = card.bottom() + 16.0;

    // Reassurance list
    let bullets = ["Nothing was sent anywhere. Crash details stay on this computer.", "Open tasks resume from their last saved step after the restart."];
    for b in bullets {
        icons::paint_at(ui, Icon::CircleCheck, Pos2::new(cx + 8.0, y + 9.0), 15.0, pal.success);
        p.label_at(Pos2::new(cx + 24.0, y + 9.0), Align2::LEFT_CENTER, b, font(Weight::Regular, 12.5), pal.text_secondary);
        y += 24.0;
    }
    y += 14.0;

    // Actions
    let mut x = cx;
    let bh = 38.0;
    let b1 = Rect::from_min_size(Pos2::new(x, y), Vec2::new(150.0, bh));
    if widgets::button_at(ui, th, b1, BtnKind::Primary, "Restart MARS", Some(Icon::RotateCw), None, BtnSize::Md, false, "crash-restart").clicked() {
        c.acts.push(Action::DismissCrash);
    }
    x += 150.0 + 8.0;
    let b2 = Rect::from_min_size(Pos2::new(x, y), Vec2::new(170.0, bh));
    if widgets::button_at(ui, th, b2, BtnKind::Secondary, "Copy diagnostics", Some(Icon::Copy), None, BtnSize::Md, false, "crash-diag").clicked() {
        c.acts.push(Action::CopyDiagnostics);
    }
    x += 170.0 + 8.0;
    let b3 = Rect::from_min_size(Pos2::new(x, y), Vec2::new(178.0, bh));
    if widgets::button_at(ui, th, b3, BtnKind::Ghost, "Run setup again", Some(Icon::Package), None, BtnSize::Md, false, "crash-setup").clicked() {
        c.acts.push(Action::DismissCrash);
        c.acts.push(Action::OpenSetup);
    }
    y += bh + 26.0;
    p.label_at(Pos2::new(rect.center().x, y), Align2::CENTER_CENTER, &format!("No data was lost · MARS Desktop {CURRENT_VERSION}"), font(Weight::Regular, 12.0), pal.text_muted);

    let _ = (mono(12.0), Id::new("crash"), Sense::hover(), Color32::WHITE);
}
