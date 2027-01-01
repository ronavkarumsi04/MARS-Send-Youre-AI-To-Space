//! Bases sheet: computers and cloud GPUs that run work for Rovers.
//!
//! The left column lists the known Bases. The right pane shows the selected
//! Base (facts, policy, revoke) or the "Add a Base" flow. The add flows are
//! honest about what is demo only: pairing marks the Base online without a
//! worker, and Colab needs a live host bridge that this build does not have.

use egui::{Align2, Color32, CornerRadius, Id, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, Vec2};

use crate::icons::{self, Icon};
use crate::markdown;
use crate::model::*;
use crate::state::{Action, AppState, BasesAdd};
use crate::theme::{alpha, font, mono, with_alpha, Theme, Weight};
use crate::widgets::{self, BtnKind, BtnSize, Paint, PillTone};

const JOIN_CMD: &str = "mars worker start mars-join-7kq2-x9fd-3mzp-8rtw-6hvc-2nbx-4zpq-8mta --host 192.168.1.20:7443 --pin 9f3a-c21e-7b04-58ad-2e61-0c73-94bb-16df";

fn kind_icon(kind: BaseKind) -> Icon {
    match kind {
        BaseKind::ThisComputer => Icon::Monitor,
        BaseKind::RemoteComputer => Icon::HardDrive,
        BaseKind::Colab => Icon::Cpu,
    }
}

fn frame(ui: &mut Ui, th: &Theme, acts: &mut Vec<Action>, screen: Rect, w: f32, h: f32) -> Option<Rect> {
    let e = ui.ctx().animate_bool_with_time(Id::new("bases-sheet-in"), true, 0.2);
    let p = ui.painter().clone();
    let scrim = ui.interact(screen, Id::new("bases-sheet-scrim"), Sense::click());
    p.rect_filled(screen, 0.0, with_alpha(th.pal.backdrop, 0.62 * e));
    if scrim.clicked() || scrim.secondary_clicked() {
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
    let _ = ui.interact(rect, Id::new("bases-sheet-card"), Sense::click());
    let xr = Rect::from_center_size(Pos2::new(rect.right() - 28.0, rect.top() + 30.0), Vec2::splat(30.0));
    if widgets::icon_button_at(ui, th, xr, Icon::X, 17.0, BtnKind::Ghost, false, "bases-x").clicked() {
        acts.push(Action::CloseOverlay);
    }
    Some(rect)
}

pub fn sheet(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let Some(rect) = frame(ui, th, acts, screen, 1040.0, 660.0) else { return };
    let pal = &th.pal;
    let p = ui.painter().clone();
    let accent = if th.dark() { pal.clay } else { pal.brand };

    // Top bar.
    let top_h = 64.0;
    let tile = Rect::from_min_size(Pos2::new(rect.left() + 24.0, rect.top() + 16.0), Vec2::splat(34.0));
    p.rect_filled(tile, 10.0, alpha(accent, 0.13));
    icons::paint_at(ui, Icon::HardDrive, tile.center(), 18.0, accent);
    p.label_at(Pos2::new(tile.right() + 12.0, rect.top() + 26.0), Align2::LEFT_CENTER, "Bases", font(Weight::SemiBold, 17.5), pal.text_primary);
    p.label_at(Pos2::new(tile.right() + 12.0, rect.top() + 44.0), Align2::LEFT_CENTER, "Computers and GPUs that run work for your Rovers.", font(Weight::Regular, 12.0), pal.text_secondary);
    p.hline((rect.left() + 1.0)..=(rect.right() - 1.0), rect.top() + top_h, Stroke::new(1.0, pal.divider));

    // Columns.
    let body_top = rect.top() + top_h + 1.0;
    let body_bot = rect.bottom();
    let list_rect = Rect::from_min_max(Pos2::new(rect.left() + 24.0, body_top + 16.0), Pos2::new(rect.left() + 24.0 + 292.0, body_bot - 20.0));
    let right_rect = Rect::from_min_max(Pos2::new(list_rect.right() + 34.0, body_top + 16.0), Pos2::new(rect.right() - 24.0, body_bot - 20.0));
    p.vline(list_rect.right() + 16.0, (body_top + 8.0)..=(body_bot - 12.0), Stroke::new(1.0, pal.divider));

    // Left: list of Bases.
    let bases = st.bases.clone();
    let selected_id = st.bases_selected.clone();
    let in_add = st.bases_add.is_some();
    let add_h = 36.0;
    let rows_bottom = list_rect.bottom() - add_h - 12.0;
    let row_h = 54.0;
    let row_gap = 6.0;
    let mut y = list_rect.top();
    for b in &bases {
        if y + row_h > rows_bottom + 0.5 {
            break;
        }
        let r = Rect::from_min_size(Pos2::new(list_rect.left(), y), Vec2::new(list_rect.width(), row_h));
        let sel = !in_add && b.id == selected_id;
        let resp = ui.interact(r, Id::new(("base-row", &b.id)), Sense::click());
        let hover_t = ui.ctx().animate_bool_with_time(Id::new(("base-row-hv", &b.id)), resp.hovered(), 0.12);
        let fill = if sel {
            pal.bg_selected
        } else if hover_t > 0.01 {
            crate::theme::mix(pal.bg_card, pal.bg_hover, hover_t)
        } else {
            pal.bg_card
        };
        p.rect_filled(r, 12.0, fill);
        let border = if sel {
            alpha(accent, 0.45)
        } else if hover_t > 0.01 {
            pal.border_strong
        } else {
            pal.border
        };
        p.rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, border), StrokeKind::Inside);
        if sel {
            let bar = Rect::from_min_size(Pos2::new(r.left(), r.top() + 13.0), Vec2::new(3.0, r.height() - 26.0));
            p.rect_filled(bar, 2.0, accent);
        }
        icons::paint_at(ui, kind_icon(b.kind), Pos2::new(r.left() + 28.0, r.center().y), 17.0, if sel { pal.text_primary } else { pal.text_secondary });
        p.label_at(Pos2::new(r.left() + 48.0, r.center().y - 9.0), Align2::LEFT_CENTER, &p.ellipsize(&b.name, font(Weight::Medium, 13.5), r.width() - 62.0), font(Weight::Medium, 13.5), if sel { pal.text_primary } else { pal.text_secondary });
        let dot = match b.status {
            BaseStatus::Online => pal.success,
            BaseStatus::Offline | BaseStatus::NotConnected => pal.text_placeholder,
        };
        p.circle_filled(Pos2::new(r.left() + 52.0, r.center().y + 9.5), 3.2, dot);
        let sub = format!("{} · {}", b.kind.label(), b.status.label());
        p.label_at(Pos2::new(r.left() + 62.0, r.center().y + 9.0), Align2::LEFT_CENTER, &p.ellipsize(&sub, font(Weight::Regular, 11.5), r.width() - 76.0), font(Weight::Regular, 11.5), pal.text_muted);
        if resp.clicked() {
            acts.push(Action::BasesSelect(b.id.clone()));
        }
        y += row_h + row_gap;
    }

    // "Add a Base" button pins to the bottom of the list column.
    let add_r = Rect::from_min_size(Pos2::new(list_rect.left(), list_rect.bottom() - add_h), Vec2::new(list_rect.width(), add_h));
    if widgets::button_at(ui, th, add_r, BtnKind::Secondary, "Add a Base", Some(Icon::Plus), None, BtnSize::Md, false, "bases-add").clicked() {
        acts.push(Action::BasesAddMode(Some(BasesAdd::Choose)));
    }

    // Right: detail or add flow.
    match st.bases_add {
        Some(BasesAdd::Choose) => add_choose(ui, th, acts, right_rect, accent),
        Some(BasesAdd::Computer) => add_computer(ui, th, st, acts, right_rect, accent, now),
        Some(BasesAdd::Colab) => add_colab(ui, th, acts, right_rect, accent),
        None => {
            let base = bases.iter().find(|b| b.id == selected_id).or_else(|| bases.first()).cloned();
            if let Some(b) = base {
                detail(ui, th, acts, right_rect, &b, accent);
            } else {
                p.label_at(Pos2::new(right_rect.left(), right_rect.top() + 20.0), Align2::LEFT_CENTER, "No Bases yet. Use \"Add a Base\" to start.", font(Weight::Regular, 13.0), pal.text_muted);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Selected Base detail
// ---------------------------------------------------------------------------

fn detail(ui: &mut Ui, th: &Theme, acts: &mut Vec<Action>, r: Rect, b: &BaseInfo, accent: Color32) {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let x = r.left();
    let w = r.width();

    // Name, status pill and one-line summary.
    p.label_at(Pos2::new(x, r.top() + 16.0), Align2::LEFT_CENTER, &b.name, font(Weight::SemiBold, 22.0), pal.text_primary);
    let (tone, plabel) = match b.status {
        BaseStatus::Online => (PillTone::Success, "Online"),
        BaseStatus::Offline => (PillTone::Neutral, "Offline"),
        BaseStatus::NotConnected => (PillTone::Neutral, "Not connected"),
    };
    widgets::pill_at(ui, th, Pos2::new(r.right(), r.top() + 16.0), Align2::RIGHT_CENTER, plabel, tone, None, true, 11.5);
    let dg = p.layout_job(markdown::plain_job(&b.detail, font(Weight::Regular, 12.5), pal.text_secondary, w - 120.0, 1.45, 12.5));
    p.galley(Pos2::new(x, r.top() + 34.0), dg, pal.text_secondary);

    // Facts card: 2 columns, 3 rows.
    let fy = r.top() + 76.0;
    let fh = 166.0;
    let fr = Rect::from_min_size(Pos2::new(x, fy), Vec2::new(w, fh));
    widgets::card_box(ui, th, fr, 14, pal.bg_card, Some(pal.border));
    let items: [(&str, &str, bool); 6] = [
        ("Kind", b.kind.label(), false),
        ("Operating system", b.os.as_str(), false),
        ("Folder", b.folder.as_str(), true),
        ("Last seen", b.last_seen.as_str(), false),
        ("Worker version", b.version.as_str(), false),
        ("Policy", b.policy.label(), false),
    ];
    let col_w = (w - 36.0) / 2.0;
    for (i, (k, v, is_path)) in items.iter().enumerate() {
        let col = i % 2;
        let row = i / 2;
        let cx = fr.left() + 18.0 + col as f32 * col_w;
        let cy = fr.top() + 18.0 + row as f32 * 50.0;
        p.label_at(Pos2::new(cx, cy + 8.0), Align2::LEFT_CENTER, k, font(Weight::Regular, 11.0), pal.text_muted);
        let vf = if *is_path { mono(12.0) } else { font(Weight::Medium, 13.0) };
        p.label_at(Pos2::new(cx, cy + 27.0), Align2::LEFT_CENTER, &p.ellipsize(v, vf.clone(), col_w - 16.0), vf, pal.text_primary);
    }
    for row in 1..3 {
        let yy = fr.top() + 18.0 + row as f32 * 50.0 - 9.0;
        p.hline((fr.left() + 18.0)..=(fr.right() - 18.0), yy, Stroke::new(1.0, pal.divider));
    }
    p.vline(fr.left() + 18.0 + col_w, (fr.top() + 12.0)..=(fr.bottom() - 12.0), Stroke::new(1.0, pal.divider));

    // Policy: three radio cards.
    let py = fr.bottom() + 18.0;
    p.label_at(Pos2::new(x, py + 8.0), Align2::LEFT_CENTER, "Policy", font(Weight::SemiBold, 13.5), pal.text_primary);
    p.label_at(Pos2::new(x, py + 26.0), Align2::LEFT_CENTER, "What Rovers may do on this Base. Changes apply at once.", font(Weight::Regular, 12.0), pal.text_muted);
    let mut oy = py + 42.0;
    for (pi, pol) in BasePolicy::ALL.iter().enumerate() {
        let pol = *pol;
        let or = Rect::from_min_size(Pos2::new(x, oy), Vec2::new(w, 48.0));
        let sel = b.policy == pol;
        let resp = ui.interact(or, Id::new(("base-policy", &b.id, pi)), Sense::click());
        let hover_t = ui.ctx().animate_bool_with_time(Id::new(("base-policy-hv", &b.id, pi)), resp.hovered(), 0.12);
        let fill = if sel {
            alpha(accent, if th.dark() { 0.14 } else { 0.07 })
        } else if hover_t > 0.01 {
            crate::theme::mix(pal.bg_card, pal.bg_hover, hover_t)
        } else {
            pal.bg_card
        };
        p.rect_filled(or, 12.0, fill);
        p.rect_stroke(or.shrink(0.5), CornerRadius::same(12), Stroke::new(if sel { 1.5 } else { 1.0 }, if sel { alpha(accent, 0.65) } else if hover_t > 0.01 { pal.border_strong } else { pal.border }), StrokeKind::Inside);
        let rc = Pos2::new(or.left() + 22.0, or.center().y);
        if sel {
            p.circle_filled(rc, 8.0, accent);
            icons::paint_at(ui, Icon::Check, rc, 11.0, pal.text_on_brand);
        } else {
            p.circle_stroke(rc, 7.5, Stroke::new(1.5, pal.border_strong));
        }
        p.label_at(Pos2::new(or.left() + 42.0, or.center().y - 9.0), Align2::LEFT_CENTER, pol.label(), font(Weight::Medium, 13.0), pal.text_primary);
        p.label_at(Pos2::new(or.left() + 42.0, or.center().y + 9.0), Align2::LEFT_CENTER, &p.ellipsize(pol.desc(), font(Weight::Regular, 11.5), w - 60.0), font(Weight::Regular, 11.5), pal.text_muted);
        if resp.clicked() && !sel {
            acts.push(Action::BasesSetPolicy(b.id.clone(), pol));
        }
        oy += 48.0 + 6.0;
    }

    // Footer notes and actions.
    match b.kind {
        BaseKind::ThisComputer => {
            icons::paint_at(ui, Icon::Lock, Pos2::new(x + 8.0, r.bottom() - 18.0), 14.0, pal.text_muted);
            p.label_at(Pos2::new(x + 24.0, r.bottom() - 18.0), Align2::LEFT_CENTER, "This is the computer you are on. It cannot be revoked.", font(Weight::Regular, 12.0), pal.text_muted);
        }
        BaseKind::RemoteComputer => {
            icons::paint_at(ui, Icon::ShieldCheck, Pos2::new(x + 8.0, r.bottom() - 56.0), 15.0, pal.text_muted);
            p.label_at(Pos2::new(x + 26.0, r.bottom() - 56.0), Align2::LEFT_CENTER, "Revoking removes the stored key. Pair again to reconnect.", font(Weight::Regular, 12.0), pal.text_muted);
            let bw = 150.0;
            let br = Rect::from_min_size(Pos2::new(r.right() - bw, r.bottom() - 36.0), Vec2::new(bw, 34.0));
            let dis = b.status == BaseStatus::NotConnected;
            if widgets::button_at(ui, th, br, BtnKind::Danger, "Revoke access", Some(Icon::Trash2), None, BtnSize::Sm, dis, ("base-revoke", &b.id)).clicked() && !dis {
                acts.push(Action::BasesRevoke(b.id.clone()));
            }
        }
        BaseKind::Colab => {
            let info = Rect::from_min_size(Pos2::new(x, r.bottom() - 86.0), Vec2::new(w, 86.0));
            p.rect_filled(info, 12.0, pal.info_bg);
            p.rect_stroke(info.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(pal.info, 0.28)), StrokeKind::Inside);
            icons::paint_at(ui, Icon::Info, Pos2::new(info.left() + 24.0, info.top() + 22.0), 15.0, pal.info);
            let msg = if b.status == BaseStatus::NotConnected {
                "Google Colab (beta). Needs a Google account and a live Colab runtime. Plan limits are set by Google (compute units vary by plan) and MARS cannot read your plan tier. Not connected. Connect from the Colab flow in a later wave."
            } else {
                "Google Colab (beta). Needs a Google account and a live Colab runtime. Plan limits are set by Google (compute units vary by plan) and MARS cannot read your plan tier."
            };
            let ig = p.layout_job(markdown::plain_job(msg, font(Weight::Regular, 11.5), pal.text_secondary, w - 62.0, 1.45, 11.5));
            p.galley(Pos2::new(info.left() + 44.0, info.top() + 12.0), ig, pal.text_secondary);
        }
    }
}

// ---------------------------------------------------------------------------
// Add a Base flows
// ---------------------------------------------------------------------------

fn add_header(ui: &mut Ui, th: &Theme, acts: &mut Vec<Action>, r: Rect, title: &str, sub: &str, back: Action) -> f32 {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let bw = 76.0;
    let br = Rect::from_min_size(Pos2::new(r.left(), r.top()), Vec2::new(bw, 28.0));
    if widgets::button_at(ui, th, br, BtnKind::Ghost, "Back", Some(Icon::ArrowLeft), None, BtnSize::Sm, false, "bases-back").clicked() {
        acts.push(back);
    }
    p.label_at(Pos2::new(r.left(), r.top() + 46.0), Align2::LEFT_CENTER, title, font(Weight::SemiBold, 20.0), pal.text_primary);
    let g = p.layout_job(markdown::plain_job(sub, font(Weight::Regular, 12.5), pal.text_secondary, r.width(), 1.45, 12.5));
    let gh = g.size().y;
    p.galley(Pos2::new(r.left(), r.top() + 62.0), g, pal.text_secondary);
    r.top() + 62.0 + gh + 16.0
}

fn step_label(ui: &Ui, th: &Theme, accent: Color32, x: f32, y: f32, n: &str, text: &str) {
    let pal = &th.pal;
    let p = ui.painter();
    let c = Pos2::new(x + 10.0, y);
    p.circle_filled(c, 10.0, alpha(accent, 0.15));
    let g = p.layout_no_wrap(n.to_string(), font(Weight::SemiBold, 11.0), accent);
    p.galley(Pos2::new(c.x - g.size().x * 0.5, c.y - g.size().y * 0.5), g, accent);
    p.label_at(Pos2::new(x + 28.0, y), Align2::LEFT_CENTER, text, font(Weight::Medium, 13.0), pal.text_primary);
}

fn add_choose(ui: &mut Ui, th: &Theme, acts: &mut Vec<Action>, r: Rect, accent: Color32) {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let y = add_header(ui, th, acts, r, "Add a Base", "Pick where the work runs. You choose the folders and policy before anything is shared.", Action::BasesAddMode(None));
    let opts: [(Icon, &str, &str, BasesAdd); 2] = [
        (Icon::HardDrive, "Another computer", "Mac, Windows or Linux. Runs a one-line worker. You approve folders and commands.", BasesAdd::Computer),
        (Icon::Cpu, "Google Colab", "A Colab GPU from your Google account. Beta. Needs a live runtime.", BasesAdd::Colab),
    ];
    let mut oy = y + 2.0;
    for (ic, title, sub, mode) in opts {
        let cr = Rect::from_min_size(Pos2::new(r.left(), oy), Vec2::new(r.width(), 96.0));
        let resp = ui.interact(cr, Id::new(("base-choose", title)), Sense::click());
        let hover_t = ui.ctx().animate_bool_with_time(Id::new(("base-choose-hv", title)), resp.hovered(), 0.12);
        let fill = if hover_t > 0.01 { crate::theme::mix(pal.bg_card, pal.bg_hover, hover_t) } else { pal.bg_card };
        p.rect_filled(cr, 14.0, fill);
        p.rect_stroke(cr.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, if hover_t > 0.01 { alpha(accent, 0.55) } else { pal.border }), StrokeKind::Inside);
        let tile = Rect::from_min_size(Pos2::new(cr.left() + 18.0, cr.top() + 18.0), Vec2::splat(38.0));
        p.rect_filled(tile, 11.0, alpha(accent, 0.13));
        icons::paint_at(ui, ic, tile.center(), 19.0, accent);
        p.label_at(Pos2::new(tile.right() + 14.0, cr.top() + 30.0), Align2::LEFT_CENTER, title, font(Weight::SemiBold, 15.0), pal.text_primary);
        let g = p.layout_job(markdown::plain_job(sub, font(Weight::Regular, 12.5), pal.text_muted, cr.width() - 120.0, 1.45, 12.5));
        p.galley(Pos2::new(tile.right() + 14.0, cr.top() + 44.0), g, pal.text_muted);
        icons::paint_at(ui, Icon::ChevronRight, Pos2::new(cr.right() - 26.0, cr.center().y), 18.0, if hover_t > 0.01 { pal.text_primary } else { pal.text_muted });
        if resp.clicked() {
            acts.push(Action::BasesAddMode(Some(mode)));
        }
        oy += 96.0 + 12.0;
    }
    p.label_at(Pos2::new(r.left(), oy + 10.0), Align2::LEFT_CENTER, "This computer (the one you are on) is always available as a Base.", font(Weight::Regular, 12.0), pal.text_muted);
}

fn add_computer(ui: &mut Ui, th: &Theme, st: &AppState, acts: &mut Vec<Action>, r: Rect, accent: Color32, now: f64) {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let mut y = add_header(ui, th, acts, r, "Pair another computer", "Run a small worker on that computer, then finish here.", Action::BasesAddMode(Some(BasesAdd::Choose)));

    // Step 1: the worker command.
    step_label(ui, th, accent, r.left(), y + 10.0, "1", "Run this command on that computer");
    if let Some(t0) = st.bases_join_at {
        let rem = (900.0 - (now - t0)).clamp(0.0, 900.0) as i64;
        let label = format!("Join key expires in {}:{:02}", rem / 60, rem % 60);
        p.label_at(Pos2::new(r.right(), y + 10.0), Align2::RIGHT_CENTER, &label, font(Weight::Regular, 11.5), if rem <= 60 { pal.warning } else { pal.text_muted });
    }
    y += 28.0;
    let box_w = r.width() - 86.0;
    let g = p.layout_job(markdown::plain_job(JOIN_CMD, mono(11.5), pal.syn_text, box_w - 24.0, 1.5, 11.5));
    let bh = (g.size().y + 24.0).max(54.0);
    let code = Rect::from_min_size(Pos2::new(r.left(), y), Vec2::new(box_w, bh));
    p.rect_filled(code, 10.0, pal.bg_code);
    p.rect_stroke(code.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, pal.border_strong), StrokeKind::Inside);
    p.galley(Pos2::new(code.left() + 12.0, code.top() + 12.0), g, pal.syn_text);
    let cb = Rect::from_min_size(Pos2::new(code.right() + 10.0, code.top() + (bh - 34.0) * 0.5), Vec2::new(76.0, 34.0));
    if widgets::button_at(ui, th, cb, BtnKind::Secondary, "Copy", Some(Icon::Copy), None, BtnSize::Sm, false, "bases-copy-cmd").clicked() {
        acts.push(Action::CopyText(JOIN_CMD.to_string(), "Worker command".into()));
    }
    y = code.bottom() + 8.0;
    let cg = p.layout_job(markdown::plain_job("The join key works once and expires in 15 minutes. The pin is the host identity key. MARS checks the pin before it sends the key.", font(Weight::Regular, 11.5), pal.text_muted, r.width() - 4.0, 1.45, 11.5));
    let cgh = cg.size().y;
    p.galley(Pos2::new(r.left(), y), cg, pal.text_muted);
    y += cgh + 16.0;

    // Step 2: safety phrase.
    step_label(ui, th, accent, r.left(), y + 12.0, "2", "Compare the safety phrase on both screens");
    y += 26.0;
    let phrase_r = Rect::from_min_size(Pos2::new(r.left() + 28.0, y), Vec2::new(168.0, 30.0));
    p.rect_filled(phrase_r, 9.0, pal.bg_card);
    p.rect_stroke(phrase_r.shrink(0.5), CornerRadius::same(9), Stroke::new(1.0, pal.border_strong), StrokeKind::Inside);
    icons::paint_at(ui, Icon::ShieldCheck, Pos2::new(phrase_r.left() + 18.0, phrase_r.center().y), 14.0, accent);
    p.label_at(Pos2::new(phrase_r.left() + 33.0, phrase_r.center().y), Align2::LEFT_CENTER, "amber-fox-42", mono(12.5), pal.text_primary);
    y += 30.0 + 16.0;

    // Steps 3 and 4.
    step_label(ui, th, accent, r.left(), y + 10.0, "3", "Choose the folders this Base may use. Nothing is shared until you approve it.");
    y += 36.0;
    step_label(ui, th, accent, r.left(), y + 10.0, "4", "Pick a policy in this sheet.");

    // Footer: demo pairing and honest note.
    let btn_label = "Simulate pairing (demo)";
    let bw = widgets::button_width(ui, th, BtnKind::Primary, btn_label, Some(Icon::Plug), None, BtnSize::Md);
    let br = Rect::from_min_size(Pos2::new(r.right() - bw, r.bottom() - 34.0), Vec2::new(bw, 34.0));
    if widgets::button_at(ui, th, br, BtnKind::Primary, btn_label, Some(Icon::Plug), None, BtnSize::Md, false, "bases-demo-join").clicked() {
        acts.push(Action::BasesDemoJoin);
    }
    let note = "Demo: no worker is running on your network. This marks the Base online so you can try the flow.";
    let ng = p.layout_job(markdown::plain_job(note, font(Weight::Regular, 11.5), pal.text_muted, r.width() - bw - 22.0, 1.4, 11.5));
    let nh = ng.size().y;
    p.galley(Pos2::new(r.left(), br.center().y - nh * 0.5), ng, pal.text_muted);
}

fn add_colab(ui: &mut Ui, th: &Theme, acts: &mut Vec<Action>, r: Rect, accent: Color32) {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let mut y = add_header(ui, th, acts, r, "Colab Base (beta)", "Use a Colab GPU from your Google account for heavy jobs. Needs a Google account and a live Colab runtime.", Action::BasesAddMode(Some(BasesAdd::Choose)));

    // Status box.
    let sr = Rect::from_min_size(Pos2::new(r.left(), y), Vec2::new(r.width(), 48.0));
    widgets::card_box(ui, th, sr, 12, pal.bg_card, Some(pal.border));
    p.circle_filled(Pos2::new(sr.left() + 22.0, sr.center().y), 4.0, pal.text_placeholder);
    p.label_at(Pos2::new(sr.left() + 36.0, sr.center().y - 8.0), Align2::LEFT_CENTER, "Not connected", font(Weight::Medium, 13.0), pal.text_primary);
    p.label_at(Pos2::new(sr.left() + 36.0, sr.center().y + 9.0), Align2::LEFT_CENTER, "No Google account is linked in this demo.", font(Weight::Regular, 11.5), pal.text_muted);
    y = sr.bottom() + 16.0;

    // Steps.
    let steps: [(&str, &str, &str); 3] = [
        ("1", "Sign in with your Google account", "Needs the live host bridge (later wave). Not available in this demo."),
        ("2", "Pick a Colab runtime", "Choose a GPU runtime on your Colab plan."),
        ("3", "Approve the folders and policy", "Nothing runs until you approve it."),
    ];
    for (n, title, sub) in steps {
        step_label(ui, th, accent, r.left(), y + 10.0, n, title);
        p.label_at(Pos2::new(r.left() + 28.0, y + 27.0), Align2::LEFT_CENTER, sub, font(Weight::Regular, 11.5), pal.text_muted);
        y += 46.0;
    }

    // Honest limits box.
    let lr = Rect::from_min_size(Pos2::new(r.left(), y + 6.0), Vec2::new(r.width(), 100.0));
    p.rect_filled(lr, 12.0, pal.info_bg);
    p.rect_stroke(lr.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(pal.info, 0.28)), StrokeKind::Inside);
    icons::paint_at(ui, Icon::Info, Pos2::new(lr.left() + 24.0, lr.top() + 22.0), 15.0, pal.info);
    p.label_at(Pos2::new(lr.left() + 44.0, lr.top() + 22.0), Align2::LEFT_CENTER, "Limits follow your Colab plan", font(Weight::Medium, 12.5), pal.text_primary);
    let g = p.layout_job(markdown::plain_job("Your Colab plan sets GPU time and compute units (for example 50, 200, 1000 or 2000 units by tier). MARS cannot read your plan tier. If the GPU quota stops, the Base goes offline and you can reconnect.", font(Weight::Regular, 12.0), pal.text_secondary, r.width() - 60.0, 1.45, 12.0));
    p.galley(Pos2::new(lr.left() + 44.0, lr.top() + 35.0), g, pal.text_secondary);

    // Footer: disabled connect button with an honest caption.
    let bw = widgets::button_width(ui, th, BtnKind::Primary, "Connect Google account", Some(Icon::Globe), None, BtnSize::Md) + 4.0;
    let br = Rect::from_min_size(Pos2::new(r.right() - bw, r.bottom() - 36.0), Vec2::new(bw, 34.0));
    let _ = widgets::button_at(ui, th, br, BtnKind::Primary, "Connect Google account", Some(Icon::Globe), None, BtnSize::Md, true, "bases-colab-connect");
    p.label_at(Pos2::new(br.left() - 12.0, br.center().y), Align2::RIGHT_CENTER, "Available when the host bridge is live (later wave).", font(Weight::Regular, 12.0), pal.text_muted);
}
