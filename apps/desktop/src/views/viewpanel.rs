//! Outpost header and the View tools side panel (V0).
//!
//! The panel draws exactly `state.plan` from [`crate::viewplan`]. It never
//! invents cards or data: host-record cards (Steps, Files, Preview, Checks)
//! read their data from the Outpost records in `AppState` (tasks, artifacts).
//! Every control only sends an Action; the state layer validates it.

use egui::{Align, Align2, Color32, CornerRadius, CursorIcon, Id, Layout, Painter, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2};

use crate::app::C;
use crate::icons::{self, Icon};
use crate::model::{model_info, Artifact, ArtifactKind, Chat, CheckStatus, DroneStatus, EventStatus, Task};
use crate::state::Action;
use crate::theme::{alpha, font, mix, radius, with_alpha, Theme, Weight};
use crate::viewplan::{CardData, CardOrigin, PlanState, ViewCard, ViewPreset};
use crate::widgets::{self, BtnKind, BtnSize, Paint, PillTone};

/// Height of the Outpost header strip above the conversation.
pub const HEADER_H: f32 = 44.0;

/// Width of the side panel for a given content width. Zero when the window is too narrow.
pub fn panel_width(rect_w: f32) -> f32 {
    if rect_w >= 980.0 {
        (rect_w * 0.34).clamp(320.0, 440.0)
    } else {
        0.0
    }
}

// ---------------------------------------------------------------------------
// Small paint helpers
// ---------------------------------------------------------------------------

/// Soft background and readable foreground for a Rover avatar.
fn rover_colors(th: &Theme, idx: usize) -> (Color32, Color32) {
    let p = &th.pal;
    let bases = [p.clay, p.info, p.success, p.warning];
    let c = bases[idx % bases.len()];
    if p.dark {
        (mix(c, p.bg_card, 0.72), mix(c, Color32::WHITE, 0.28))
    } else {
        (mix(c, p.bg_card, 0.84), mix(c, Color32::BLACK, 0.38))
    }
}

fn card_icon(data: &CardData) -> Icon {
    match data {
        CardData::Plan { .. } => Icon::ListChecks,
        CardData::Steps => Icon::List,
        CardData::Files => Icon::Files,
        CardData::Preview { .. } => Icon::FileText,
        CardData::Checks => Icon::ShieldCheck,
        CardData::Table(_) => Icon::Columns2,
        CardData::Chart(_) => Icon::Activity,
        CardData::Note { .. } => Icon::NotebookPen,
        CardData::Links { .. } => Icon::Link,
    }
}

fn artifact_icon(kind: ArtifactKind) -> Icon {
    match kind {
        ArtifactKind::Markdown => Icon::FileText,
        ArtifactKind::Json => Icon::Code,
        ArtifactKind::Code => Icon::CodeXml,
        ArtifactKind::Patch => Icon::GitCommit,
    }
}

fn artifact_tint(th: &Theme, kind: ArtifactKind) -> (Color32, Color32) {
    let p = &th.pal;
    match kind {
        ArtifactKind::Markdown => (p.info_bg, p.info),
        ArtifactKind::Json => (p.warning_bg, p.warning),
        ArtifactKind::Code => (p.clay_soft, if p.dark { p.clay } else { p.brand }),
        ArtifactKind::Patch => (p.success_bg, p.success),
    }
}

fn artifact_kind_label(kind: ArtifactKind) -> &'static str {
    match kind {
        ArtifactKind::Markdown => "Markdown",
        ArtifactKind::Json => "JSON",
        ArtifactKind::Code => "Code",
        ArtifactKind::Patch => "Patch",
    }
}

fn provenance(card: &ViewCard, rover_name: &str) -> (String, PillTone) {
    match card.origin {
        CardOrigin::User => ("Pinned by you".to_string(), PillTone::Brand),
        CardOrigin::Rover => {
            if card.data.is_host_record() {
                ("From records".to_string(), PillTone::Neutral)
            } else {
                (format!("Set by {rover_name}"), PillTone::Info)
            }
        }
    }
}

fn wrap_h(p: &Painter, text: &str, f: egui::FontId, w: f32) -> f32 {
    p.wrapped(text, f, Color32::PLACEHOLDER, w).size().y
}

fn draw_muted(p: &Painter, th: &Theme, x: f32, y: f32, w: f32, msg: &str) {
    let g = p.wrapped(msg, font(Weight::Regular, 12.0), th.pal.text_muted, w);
    p.galley(Pos2::new(x, y), g, th.pal.text_muted);
}

fn link_action(target: &str, chat_id: &str, artifacts: &[Artifact]) -> Option<Action> {
    if let Some(id) = target.strip_prefix("artifact:") {
        if artifacts.iter().any(|a| a.id == id) {
            return Some(Action::OpenArtifact(id.to_string(), chat_id.to_string()));
        }
        return None;
    }
    match target {
        "route:map" => Some(Action::OpenMissionMap(chat_id.to_string())),
        "route:bases" => Some(Action::OpenBases),
        "route:outpost" => Some(Action::OpenChat(chat_id.to_string())),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Header strip
// ---------------------------------------------------------------------------

/// Top strip of an Outpost: Rover, model, role, Drones, Mission Map and Bases.
pub fn draw_header(c: &mut C, ui: &mut Ui, rect: Rect, chat: &Chat) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    p.rect_filled(rect, 0.0, pal.bg_main);
    p.hline(rect.left()..=rect.right(), rect.bottom() - 0.5, Stroke::new(1.0, pal.divider));

    let rover = c.st.rover_for_chat(chat);
    let drones = c.st.drones_for(&chat.id);
    let vs = c.st.view_state(&chat.id);

    // Right-hand controls, laid out from right to left.
    let mut rx = rect.right() - 10.0;
    let bases_r = Rect::from_center_size(Pos2::new(rx - 15.0, rect.center().y), Vec2::splat(30.0));
    if widgets::icon_button_at(ui, th, bases_r, Icon::HardDrive, 16.0, BtnKind::Ghost, false, ("vp-bases", chat.id.as_str())).clicked() {
        c.push(Action::OpenBases);
    }
    widgets::tip(&mut c.st.tooltip, ui, "vp-bases", bases_r, "Bases", None);
    rx -= 36.0;

    let mw = widgets::button_width(ui, th, BtnKind::Secondary, "Mission Map", Some(Icon::Route), None, BtnSize::Sm);
    let map_r = Rect::from_min_size(Pos2::new(rx - mw, rect.center().y - 14.0), Vec2::new(mw, 28.0));
    if widgets::button_at(ui, th, map_r, BtnKind::Secondary, "Mission Map", Some(Icon::Route), None, BtnSize::Sm, false, ("vp-map", chat.id.as_str())).clicked() {
        c.push(Action::OpenMissionMap(chat.id.clone()));
    }
    rx -= mw + 8.0;

    if !drones.is_empty() {
        let active = drones.iter().filter(|d| d.status.active()).count();
        let label = if active > 0 {
            format!("{active} of {} running", drones.len())
        } else {
            format!("{} Drone{}", drones.len(), if drones.len() == 1 { "" } else { "s" })
        };
        let w = widgets::pill_width(ui, &label, Some(Icon::Bot), false, 11.5);
        let pr = Rect::from_min_size(Pos2::new(rx - w, rect.center().y - 12.0), Vec2::new(w, 24.0));
        widgets::pill_at(
            ui,
            th,
            pr.left_top(),
            Align2::LEFT_TOP,
            &label,
            if active > 0 { PillTone::Info } else { PillTone::Neutral },
            Some(Icon::Bot),
            false,
            11.5,
        );
        // When the panel is hidden (Chat, Focus), the pill opens the Drone list in Workbench.
        if !vs.panel_shown() {
            let hit = ui.interact(pr, Id::new(("vp-drones-open", chat.id.as_str())), Sense::click());
            if hit.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            let tip_id = format!("vp-drones-tip-{}", chat.id);
            widgets::tip(&mut c.st.tooltip, ui, &tip_id, pr, "Open the Drone list", None);
            if hit.clicked() {
                c.push(Action::SetViewPreset(chat.id.clone(), ViewPreset::Workbench));
            }
        }
        rx -= w + 8.0;
    }

    // "View set by Ember · Undo" chip after a Rover change. It quiets down after 6 s and
    // stays clickable; the Outpost menu keeps the full change log.
    if let Some(last) = vs.changes.last().filter(|ch| ch.by != "You") {
        let accent_c = if pal.dark { pal.clay } else { pal.brand };
        let quiet = vs.changed_at.or(vs.last_rover_change).map(|t| c.now - t > 6.0).unwrap_or(false);
        let a = if quiet { 0.55 } else { 1.0 };
        let label = format!("View set by {} · Undo", last.by);
        let lf = font(Weight::Medium, 11.5);
        let w = 26.0 + ui.painter().measure(&label, lf.clone()).x + 18.0;
        let cr = Rect::from_min_size(Pos2::new(rx - w, rect.center().y - 13.0), Vec2::new(w, 26.0));
        let resp = ui.interact(cr, Id::new(("vp-chip", chat.id.as_str())), Sense::click());
        let cp = ui.painter();
        cp.rect_filled(cr, 13.0, with_alpha(accent_c, if quiet { 0.06 } else { 0.12 }));
        cp.rect_stroke(cr.shrink(0.5), CornerRadius::same(13), Stroke::new(1.0, with_alpha(accent_c, 0.4 * a)), StrokeKind::Inside);
        icons::paint_at(ui, Icon::Undo2, Pos2::new(cr.left() + 15.0, cr.center().y), 12.0, with_alpha(accent_c, a));
        cp.label_at(Pos2::new(cr.left() + 25.0, cr.center().y), Align2::LEFT_CENTER, &label, lf, with_alpha(pal.text_primary, a));
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() {
            c.push(Action::UndoView(chat.id.clone()));
        }
        rx -= w + 8.0;
    }

    // Chat and Focus hide the side panel, so offer a direct way into the View panel.
    if !vs.panel_shown() {
        let aw = widgets::button_width(ui, th, BtnKind::Secondary, "Arrange", Some(Icon::LayoutGrid), None, BtnSize::Sm);
        let ar = Rect::from_min_size(Pos2::new(rx - aw, rect.center().y - 14.0), Vec2::new(aw, 28.0));
        if widgets::button_at(ui, th, ar, BtnKind::Secondary, "Arrange", Some(Icon::LayoutGrid), None, BtnSize::Sm, false, ("vp-arrange", chat.id.as_str())).clicked() {
            c.push(Action::SetViewPreset(chat.id.clone(), ViewPreset::Workbench));
        }
        widgets::tip(&mut c.st.tooltip, ui, "vp-arrange", ar, "Open the View panel", None);
        rx -= aw + 8.0;
    }

    // Rover avatar.
    let av = Rect::from_center_size(Pos2::new(rect.left() + 14.0 + 15.0, rect.center().y), Vec2::splat(30.0));
    let (abg, afg) = rover_colors(th, rover.color_idx);
    p.circle_filled(av.center(), 15.0, abg);
    p.circle_stroke(av.center(), 15.0, Stroke::new(1.0, with_alpha(afg, 0.18)));
    p.label_at(av.center(), Align2::CENTER_CENTER, &rover.initial(), font(Weight::SemiBold, 13.0), afg);

    // Name, model pill and role.
    let tx = av.right() + 9.0;
    let max_w = (rx - tx - 8.0).max(60.0);
    let name_f = font(Weight::SemiBold, 13.5);
    let name = p.ellipsize(&rover.name, name_f.clone(), max_w * 0.5);
    let nr = p.label_at(Pos2::new(tx, rect.center().y), Align2::LEFT_CENTER, &name, name_f, pal.text_primary);
    let mut x = nr.right() + 8.0;
    let model = model_info(&rover.model).name;
    let mp_w = p.measure(model, font(Weight::Medium, 10.5)).x + 16.0;
    if x + mp_w < rx {
        let mr = widgets::pill_at(ui, th, Pos2::new(x, rect.center().y), Align2::LEFT_CENTER, model, PillTone::Outline, None, false, 10.5);
        x = mr.right() + 9.0;
    }
    if x + 40.0 < rx {
        let role_f = font(Weight::Regular, 12.0);
        let role = p.ellipsize(&rover.role, role_f.clone(), rx - x);
        p.label_at(Pos2::new(x, rect.center().y), Align2::LEFT_CENTER, &role, role_f, pal.text_muted);
    }
}

// ---------------------------------------------------------------------------
// Side panel
// ---------------------------------------------------------------------------

/// The View tools panel. Draws inside `rect` (already carved by the caller).
pub fn draw_panel(c: &mut C, ui: &mut Ui, rect: Rect, chat: &Chat) {
    let th = c.th;
    let pal = &th.pal;
    {
        let p = ui.painter();
        p.rect_filled(rect, 0.0, pal.bg_main);
        p.vline(rect.left() + 0.5, rect.y_range(), Stroke::new(1.0, pal.divider));
    }

    let state = c.st.view_state(&chat.id);
    let rover = c.st.rover_for_chat(chat);
    let task: Option<Task> = chat.task_id.as_deref().and_then(|id| c.st.tasks.iter().find(|t| t.id == id)).cloned();
    let artifacts: Vec<Artifact> = c.st.artifacts.iter().filter(|a| a.chat_id == chat.id).cloned().collect();
    let cid = chat.id.clone();

    let inner = Rect::from_min_max(
        Pos2::new(rect.left() + 1.0 + 14.0, rect.top() + 12.0),
        Pos2::new(rect.right() - 14.0, rect.bottom() - 12.0),
    );
    let col_w = inner.width().max(120.0);

    ui.scope_builder(UiBuilder::new().max_rect(inner).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical()
            .id_salt(("view-panel", cid.as_str()))
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.set_width(col_w);

                // --- Top row: section label + Fit view ---
                let (row, _) = ui.allocate_exact_size(Vec2::new(col_w, 28.0), Sense::hover());
                widgets::section_label(ui, th, Pos2::new(row.left(), row.center().y), "VIEW");
                let fit_w = widgets::button_width(ui, th, BtnKind::Secondary, "Fit view", Some(Icon::Sparkles), None, BtnSize::Sm);
                let fit_r = Rect::from_min_size(Pos2::new(row.right() - fit_w, row.center().y - 14.0), Vec2::new(fit_w, 28.0));
                let fit_disabled = !state.switch_on;
                if widgets::button_at(ui, th, fit_r, BtnKind::Secondary, "Fit view", Some(Icon::Sparkles), None, BtnSize::Sm, fit_disabled, ("vp-fit", cid.as_str())).clicked() {
                    c.push(Action::RoverFitView(cid.clone()));
                }
                if fit_disabled {
                    widgets::tip(&mut c.st.tooltip, ui, "vp-fit", fit_r, "Turn on “Let Rover adapt” first", None);
                }
                ui.add_space(8.0);

                // --- Preset segmented control ---
                let (seg_row, _) = ui.allocate_exact_size(Vec2::new(col_w, 32.0), Sense::hover());
                let sel = ViewPreset::ALL.iter().position(|&x| x == state.plan.preset).unwrap_or(0);
                let labels = ["Chat", "Workbench", "Review", "Board", "Focus"];
                if let Some(i) = widgets::segmented_at(ui, th, seg_row, &labels[..], sel, ("vp-preset", cid.as_str())) {
                    if i != sel {
                        c.push(Action::SetViewPreset(cid.clone(), ViewPreset::ALL[i]));
                    }
                }
                ui.add_space(8.0);
                let desc_g = ui.painter().wrapped(state.plan.preset.desc(), font(Weight::Regular, 11.5), pal.text_muted, col_w);
                let dh = desc_g.size().y;
                let (dr, _) = ui.allocate_exact_size(Vec2::new(col_w, dh), Sense::hover());
                ui.painter().galley(Pos2::new(dr.left(), dr.top()), desc_g, pal.text_muted);
                ui.add_space(10.0);

                // --- Undo, Reset and the per-Outpost adapt switch ---
                let (ctl, _) = ui.allocate_exact_size(Vec2::new(col_w, 28.0), Sense::hover());
                let mut lx = ctl.left();
                let buttons: [(&str, Icon, bool, Action, &str); 2] = [
                    ("Undo", Icon::Undo2, !state.history.is_empty(), Action::UndoView(cid.clone()), "vp-undo"),
                    ("Reset", Icon::RotateCcw, !state.is_default(), Action::ResetView(cid.clone()), "vp-reset"),
                ];
                for (label, icon, enabled, act, salt) in buttons {
                    let w = widgets::button_width(ui, th, BtnKind::Ghost, label, Some(icon), None, BtnSize::Sm);
                    let br = Rect::from_min_size(Pos2::new(lx, ctl.center().y - 14.0), Vec2::new(w, 28.0));
                    if widgets::button_at(ui, th, br, BtnKind::Ghost, label, Some(icon), None, BtnSize::Sm, !enabled, (salt, cid.as_str())).clicked() {
                        c.push(act);
                    }
                    lx += w + 2.0;
                }
                let sw = Rect::from_center_size(Pos2::new(ctl.right() - 19.0, ctl.center().y), Vec2::new(38.0, 22.0));
                let sresp = widgets::switch_at(ui, th, sw, state.switch_on, false, ("vp-adapt", cid.as_str()));
                let lbl = "Let Rover adapt";
                let lbl_f = font(Weight::Medium, 12.0);
                let lw = ui.painter().measure(lbl, lbl_f.clone()).x;
                let lr = Rect::from_min_size(Pos2::new(sw.left() - 8.0 - lw, ctl.center().y - 10.0), Vec2::new(lw, 20.0));
                let guard = ui.interact(lr, Id::new(("vp-adapt-lbl", cid.as_str())), Sense::click());
                ui.painter().label_at(Pos2::new(lr.left(), ctl.center().y), Align2::LEFT_CENTER, lbl, lbl_f, pal.text_primary);
                if sresp.clicked() || guard.clicked() {
                    c.push(Action::SetViewAdapt(cid.clone(), !state.switch_on));
                }
                if sresp.hovered() || guard.hovered() {
                    ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                }
                ui.add_space(6.0);
                let hint = if state.switch_on {
                    "The Rover can change this layout. You can undo each change."
                } else {
                    "The Rover cannot change this layout. Pick a layout yourself."
                };
                let hint_g = ui.painter().wrapped(hint, font(Weight::Regular, 11.5), pal.text_muted, col_w);
                let hh = hint_g.size().y;
                let (hr, _) = ui.allocate_exact_size(Vec2::new(col_w, hh), Sense::hover());
                ui.painter().galley(Pos2::new(hr.left(), hr.top()), hint_g, pal.text_muted);
                ui.add_space(14.0);

                // --- Drones in this Outpost (D0) ---
                let drones = c.st.drones_for(&chat.id);
                if !drones.is_empty() {
                    let active = drones.iter().filter(|d| d.status.active()).count();
                    let (dr_row, _) = ui.allocate_exact_size(Vec2::new(col_w, 24.0), Sense::hover());
                    widgets::section_label(ui, th, Pos2::new(dr_row.left(), dr_row.center().y), "DRONES");
                    if active > 0 {
                        let sw = widgets::button_width(ui, th, BtnKind::Ghost, "Stop all", Some(Icon::Square), None, BtnSize::Sm);
                        let sr = Rect::from_min_size(Pos2::new(dr_row.right() - sw, dr_row.center().y - 14.0), Vec2::new(sw, 28.0));
                        if widgets::button_at(ui, th, sr, BtnKind::Ghost, "Stop all", Some(Icon::Square), None, BtnSize::Sm, false, ("vp-stop-drones", cid.as_str())).clicked() {
                            c.push(Action::StopAllDrones(cid.clone()));
                        }
                    } else {
                        ui.painter().label_at(Pos2::new(dr_row.right(), dr_row.center().y), Align2::RIGHT_CENTER, &format!("{} total", drones.len()), font(Weight::Regular, 11.0), pal.text_muted);
                    }
                    ui.add_space(6.0);
                    for d in &drones {
                        let d_col = match d.status {
                            DroneStatus::Running => if pal.dark { pal.clay } else { pal.brand },
                            DroneStatus::Waiting => pal.warning,
                            DroneStatus::Done => pal.success,
                            DroneStatus::Failed => pal.danger,
                            DroneStatus::Stopped => pal.text_muted,
                        };
                        let brief = ui.painter().wrapped(&d.brief, font(Weight::Regular, 11.5), pal.text_secondary, col_w - 24.0);
                        let bh = brief.size().y;
                        let card_h = 46.0 + bh + 22.0;
                        let (cr, _) = ui.allocate_exact_size(Vec2::new(col_w, card_h), Sense::hover());
                        let pr = ui.painter();
                        pr.rect_filled(cr, 12.0, pal.bg_card);
                        pr.rect_stroke(cr.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
                        pr.circle_filled(Pos2::new(cr.left() + 16.0, cr.top() + 18.0), 4.0, d_col);
                        pr.label_at(Pos2::new(cr.left() + 26.0, cr.top() + 18.0), Align2::LEFT_CENTER, &d.name, font(Weight::SemiBold, 12.5), pal.text_primary);
                        pr.label_at(Pos2::new(cr.right() - 12.0, cr.top() + 18.0), Align2::RIGHT_CENTER, d.status.label(), font(Weight::Medium, 10.5), d_col);
                        pr.galley(Pos2::new(cr.left() + 12.0, cr.top() + 32.0), brief, pal.text_secondary);
                        pr.label_at(Pos2::new(cr.left() + 12.0, cr.bottom() - 12.0), Align2::LEFT_CENTER, &pr.ellipsize(&d.progress, font(Weight::Regular, 11.0), col_w - 24.0), font(Weight::Regular, 11.0), pal.text_muted);
                        ui.add_space(6.0);
                    }
                    ui.add_space(8.0);
                }

                // --- Cards ---
                let (ch_row, _) = ui.allocate_exact_size(Vec2::new(col_w, 20.0), Sense::hover());
                widgets::section_label(ui, th, Pos2::new(ch_row.left(), ch_row.center().y), "CARDS");
                let count = format!("{} of {}", state.plan.cards.len(), crate::viewplan::MAX_CARDS);
                ui.painter().label_at(Pos2::new(ch_row.right(), ch_row.center().y), Align2::RIGHT_CENTER, &count, font(Weight::Regular, 11.0), pal.text_muted);
                ui.add_space(6.0);

                if state.plan.cards.is_empty() {
                    let msg = if state.switch_on {
                        "No cards yet. Select Fit view to let the Rover fit this Outpost to its job, or pick a layout above."
                    } else {
                        "No cards yet. Pick a layout above, or turn on “Let Rover adapt”."
                    };
                    let g = ui.painter().wrapped(msg, font(Weight::Regular, 12.0), pal.text_secondary, col_w - 24.0);
                    let h = g.size().y + 24.0;
                    let (er, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
                    let pr = ui.painter();
                    pr.rect_filled(er, radius::CARD, alpha(pal.bg_card, if pal.dark { 0.55 } else { 0.75 }));
                    pr.rect_stroke(er.shrink(0.5), CornerRadius::same(radius::CARD), Stroke::new(1.0, pal.border), StrokeKind::Inside);
                    pr.galley(Pos2::new(er.left() + 12.0, er.top() + 12.0), g, pal.text_secondary);
                } else {
                    for card in &state.plan.cards {
                        draw_card(c, ui, col_w, card, &rover.name, &cid, task.as_ref(), &artifacts);
                        ui.add_space(8.0);
                    }
                }

                // --- Last change ---
                ui.add_space(2.0);
                if let Some(last) = state.changes.last() {
                    let line = format!("Last change: {} {}.", last.by, last.label);
                    let g = ui.painter().wrapped(&line, font(Weight::Regular, 11.0), pal.text_muted, col_w);
                    let h = g.size().y;
                    let (fr, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
                    ui.painter().galley(Pos2::new(fr.left(), fr.top()), g, pal.text_muted);
                }
                ui.add_space(4.0);
            });
    });
}

// ---------------------------------------------------------------------------
// One card
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn draw_card(c: &mut C, ui: &mut Ui, col_w: f32, card: &ViewCard, rover_name: &str, chat_id: &str, task: Option<&Task>, artifacts: &[Artifact]) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let bw = col_w - 24.0;

    // 1. Measure the body so the card keeps a stable height.
    let body_h: f32 = match &card.data {
        CardData::Plan { items } => {
            let sum: f32 = items.iter().map(|it| wrap_h(&p, &it.text, font(Weight::Regular, 12.0), bw - 22.0).max(16.0) + 5.0).sum();
            (sum - 5.0).max(16.0)
        }
        CardData::Steps => match task {
            Some(t) if !t.timeline.is_empty() => {
                let sum: f32 = t
                    .timeline
                    .iter()
                    .map(|ev| {
                        let title_h = wrap_h(&p, &ev.title, font(Weight::Regular, 12.0), bw - 24.0).max(16.0);
                        let detail_h = if ev.detail.trim().is_empty() { 0.0 } else { wrap_h(&p, &ev.detail, font(Weight::Regular, 11.0), bw - 24.0) + 1.0 };
                        title_h + detail_h + 5.0
                    })
                    .sum();
                (sum - 5.0).max(16.0)
            }
            _ => 16.0,
        },
        CardData::Files => match task {
            Some(t) if !t.files.is_empty() => t.files.len() as f32 * 23.0 - 3.0,
            _ => 16.0,
        },
        CardData::Checks => match task {
            Some(t) if !t.checks.is_empty() => t.checks.len() as f32 * 23.0 - 3.0,
            _ => 16.0,
        },
        CardData::Preview { artifact_id } => {
            if artifacts.iter().any(|a| &a.id == artifact_id) {
                34.0 + 8.0 + 17.0 + 10.0 + 28.0
            } else {
                16.0
            }
        }
        CardData::Table(t) => {
            if t.columns.is_empty() {
                16.0
            } else {
                23.0 + t.rows.len() as f32 * 22.0
            }
        }
        CardData::Chart(ch) => {
            if ch.points.is_empty() {
                16.0
            } else {
                52.0 + 8.0 + 15.0 + 13.0
            }
        }
        CardData::Note { text } => wrap_h(&p, text, font(Weight::Regular, 12.0), bw).max(16.0),
        CardData::Links { items } => {
            if items.is_empty() {
                16.0
            } else {
                items.len() as f32 * 24.0 - 3.0
            }
        }
    };

    let card_h = 12.0 + 18.0 + 8.0 + body_h + 12.0;
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, card_h), Sense::hover());
    let p = ui.painter().clone();
    p.rect_filled(r, radius::CARD, pal.bg_card);
    p.rect_stroke(r.shrink(0.5), CornerRadius::same(radius::CARD), Stroke::new(1.0, pal.border), StrokeKind::Inside);

    // 2. Title row with provenance badge.
    let icon = card_icon(&card.data);
    let title_y = r.top() + 12.0 + 9.0;
    icons::paint_at(ui, icon, Pos2::new(r.left() + 12.0 + 7.0, title_y), 14.0, pal.text_muted);
    let (badge, tone) = provenance(card, rover_name);
    let badge_w = widgets::pill_width(ui, &badge, None, false, 10.5);
    let bpr = Rect::from_min_size(Pos2::new(r.right() - 10.0 - badge_w, r.top() + 9.0), Vec2::new(badge_w, 22.5));
    widgets::pill_at(ui, th, bpr.left_top(), Align2::LEFT_TOP, &badge, tone, None, false, 10.5);
    let title_w = (r.width() - 24.0 - 14.0 - 7.0 - badge_w - 8.0).max(40.0);
    let title_f = font(Weight::SemiBold, 12.5);
    let title = p.ellipsize(&card.title, title_f.clone(), title_w);
    p.label_at(Pos2::new(r.left() + 12.0 + 14.0 + 7.0, title_y), Align2::LEFT_CENTER, &title, title_f, pal.text_primary);

    // 3. Body.
    let bx = r.left() + 12.0;
    let mut y = r.top() + 12.0 + 18.0 + 8.0;

    match &card.data {
        CardData::Plan { items } => {
            for it in items {
                let center = Pos2::new(bx + 7.0, y + 8.0);
                match it.state {
                    PlanState::Done => {
                        p.circle_filled(center, 6.0, mix(pal.success, pal.bg_card, 0.82));
                        icons::paint_at(ui, Icon::Check, center, 10.0, pal.success);
                    }
                    PlanState::Doing => {
                        p.circle_stroke(center, 5.5, Stroke::new(1.5, pal.clay));
                        p.circle_filled(center, 2.2, pal.clay);
                    }
                    PlanState::Todo => {
                        p.circle_stroke(center, 5.5, Stroke::new(1.25, pal.border_strong));
                    }
                }
                let col = if it.state == PlanState::Done { pal.text_secondary } else { pal.text_primary };
                let g = p.wrapped(&it.text, font(Weight::Regular, 12.0), col, bw - 22.0);
                let h = g.size().y.max(16.0);
                p.galley(Pos2::new(bx + 22.0, y), g, col);
                y += h + 5.0;
            }
        }
        CardData::Steps => match task {
            Some(t) if !t.timeline.is_empty() => {
                for (i, ev) in t.timeline.iter().enumerate() {
                    let col = match ev.status {
                        EventStatus::Running => pal.clay,
                        EventStatus::Success => pal.success,
                        EventStatus::Failed => pal.warning,
                        _ => pal.text_muted,
                    };
                    let center = Pos2::new(bx + 7.0, y + 8.0);
                    p.circle_filled(center, 7.5, with_alpha(col, 0.14));
                    p.label_at(center, Align2::CENTER_CENTER, &(i + 1).to_string(), font(Weight::SemiBold, 9.0), col);
                    let g = p.wrapped(&ev.title, font(Weight::Regular, 12.0), pal.text_primary, bw - 24.0);
                    let th_ = g.size().y.max(16.0);
                    p.galley(Pos2::new(bx + 22.0, y), g, pal.text_primary);
                    let mut yy = y + th_;
                    if !ev.detail.trim().is_empty() {
                        let dg = p.wrapped(&ev.detail, font(Weight::Regular, 11.0), pal.text_muted, bw - 24.0);
                        let dh = dg.size().y;
                        p.galley(Pos2::new(bx + 22.0, yy + 1.0), dg, pal.text_muted);
                        yy += 1.0 + dh;
                    }
                    y = yy + 5.0;
                }
            }
            _ => draw_muted(&p, th, bx, y, bw, "No steps in the records yet."),
        },
        CardData::Files => match task {
            Some(t) if !t.files.is_empty() => {
                let f = font(Weight::Regular, 11.5);
                for fd in &t.files {
                    icons::paint_at(ui, Icon::FileCode, Pos2::new(bx + 6.0, y + 9.0), 12.0, pal.text_muted);
                    let stats = format!("+{} −{}", fd.added, fd.removed);
                    let sf = font(Weight::Medium, 10.5);
                    let sw = p.measure(&stats, sf.clone()).x;
                    p.label_at(Pos2::new(r.right() - 12.0, y + 9.0), Align2::RIGHT_CENTER, &stats, sf, pal.text_muted);
                    let path = p.ellipsize(&fd.path, f.clone(), (bw - 18.0 - sw - 8.0).max(30.0));
                    p.label_at(Pos2::new(bx + 17.0, y + 9.0), Align2::LEFT_CENTER, &path, f.clone(), pal.text_primary);
                    y += 23.0;
                }
            }
            _ => draw_muted(&p, th, bx, y, bw, "No changed files in the records yet."),
        },
        CardData::Checks => match task {
            Some(t) if !t.checks.is_empty() => {
                let f = font(Weight::Regular, 11.5);
                for ck in &t.checks {
                    let (ic, col) = match ck.status {
                        CheckStatus::Passed => (Icon::CircleCheck, pal.success),
                        CheckStatus::Failed => (Icon::CircleX, pal.danger),
                        CheckStatus::Running => (Icon::LoaderCircle, pal.info),
                        CheckStatus::Queued => (Icon::CircleDot, pal.text_muted),
                        CheckStatus::Skipped => (Icon::CircleMinus, pal.text_muted),
                    };
                    icons::paint_at(ui, ic, Pos2::new(bx + 7.0, y + 9.0), 13.0, col);
                    let rf = font(Weight::Regular, 10.5);
                    let right = ck.status.label();
                    let rw = p.measure(right, rf.clone()).x;
                    p.label_at(
                        Pos2::new(r.right() - 12.0, y + 9.0),
                        Align2::RIGHT_CENTER,
                        right,
                        rf,
                        if ck.status == CheckStatus::Failed { pal.danger } else { pal.text_muted },
                    );
                    let name = p.ellipsize(&ck.name, f.clone(), (bw - 19.0 - rw - 8.0).max(30.0));
                    p.label_at(Pos2::new(bx + 19.0, y + 9.0), Align2::LEFT_CENTER, &name, f.clone(), pal.text_primary);
                    y += 23.0;
                }
            }
            _ => draw_muted(&p, th, bx, y, bw, "No checks in the records yet."),
        },
        CardData::Preview { artifact_id } => match artifacts.iter().find(|a| &a.id == artifact_id) {
            Some(art) => {
                let (tbg, tfg) = artifact_tint(th, art.kind);
                let ir = Rect::from_min_size(Pos2::new(bx, y), Vec2::splat(34.0));
                p.rect_filled(ir, radius::PANEL, tbg);
                icons::paint_at(ui, artifact_icon(art.kind), ir.center(), 17.0, tfg);
                let tx = ir.right() + 9.0;
                let tw = (r.right() - 12.0 - tx).max(40.0);
                let ttl = p.ellipsize(&art.title, font(Weight::Medium, 12.5), tw);
                p.label_at(Pos2::new(tx, y + 10.0), Align2::LEFT_CENTER, &ttl, font(Weight::Medium, 12.5), pal.text_primary);
                let sub = format!("{} · {}", artifact_kind_label(art.kind), art.lang);
                let sub = p.ellipsize(&sub, font(Weight::Regular, 11.0), tw);
                p.label_at(Pos2::new(tx, y + 26.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 11.0), pal.text_muted);
                y += 34.0 + 8.0;
                let first: String = art.content.lines().map(|l| l.trim()).find(|l| !l.is_empty()).unwrap_or("").chars().take(120).collect();
                let line = p.ellipsize(&first, font(Weight::Regular, 11.5), bw);
                p.label_at(Pos2::new(bx, y + 8.0), Align2::LEFT_CENTER, &line, font(Weight::Regular, 11.5), pal.text_secondary);
                y += 17.0 + 10.0;
                let bwid = widgets::button_width(ui, th, BtnKind::Secondary, "Open artifact", Some(Icon::ArrowUpRight), None, BtnSize::Sm);
                let br = Rect::from_min_size(Pos2::new(bx, y), Vec2::new(bwid, 28.0));
                if widgets::button_at(ui, th, br, BtnKind::Secondary, "Open artifact", Some(Icon::ArrowUpRight), None, BtnSize::Sm, false, ("vp-preview", card.id.as_str(), chat_id)).clicked() {
                    c.push(Action::OpenArtifact(art.id.clone(), chat_id.to_string()));
                }
            }
            None => draw_muted(&p, th, bx, y, bw, "No preview in the records yet."),
        },
        CardData::Table(t) => {
            if t.columns.is_empty() {
                draw_muted(&p, th, bx, y, bw, "No table rows in the records yet.");
            } else {
                let ncol = t.columns.len().max(1);
                let cw = bw / ncol as f32;
                p.rect_filled(Rect::from_min_size(Pos2::new(bx, y), Vec2::new(bw, 23.0)), radius::SM, pal.bg_table_head);
                let hf = font(Weight::SemiBold, 10.5);
                for (ci, colname) in t.columns.iter().enumerate() {
                    let s = p.ellipsize(colname, hf.clone(), (cw - 10.0).max(12.0));
                    p.label_at(Pos2::new(bx + 6.0 + ci as f32 * cw, y + 11.5), Align2::LEFT_CENTER, &s, hf.clone(), pal.text_muted);
                }
                y += 23.0;
                let cf = font(Weight::Regular, 11.5);
                for (ri, row) in t.rows.iter().enumerate() {
                    for ci in 0..ncol {
                        let cell = row.get(ci).map(|s| s.as_str()).unwrap_or("");
                        let s = p.ellipsize(cell, cf.clone(), (cw - 10.0).max(12.0));
                        p.label_at(Pos2::new(bx + 6.0 + ci as f32 * cw, y + 11.0), Align2::LEFT_CENTER, &s, cf.clone(), pal.text_primary);
                    }
                    y += 22.0;
                    if ri + 1 < t.rows.len() {
                        p.hline(bx..=(r.right() - 12.0), y - 0.5, Stroke::new(1.0, pal.divider));
                    }
                }
            }
        }
        CardData::Chart(ch) => {
            if ch.points.is_empty() {
                draw_muted(&p, th, bx, y, bw, "No chart data yet.");
            } else {
                let maxv = ch.points.iter().map(|pt| pt.value).fold(0.0f32, f32::max).max(0.0001);
                let n = ch.points.len();
                let gap = 4.0;
                let bar_w = ((bw - gap * (n - 1) as f32) / n as f32).max(2.0);
                let base_y = y + 52.0;
                let col = if pal.dark { pal.clay } else { pal.brand };
                p.hline(bx..=(r.right() - 12.0), base_y + 0.5, Stroke::new(1.0, pal.divider));
                for (i, pt) in ch.points.iter().enumerate() {
                    let h = (pt.value / maxv * 46.0).clamp(1.5, 46.0);
                    let x = bx + i as f32 * (bar_w + gap);
                    let bar = Rect::from_min_max(Pos2::new(x, base_y - h), Pos2::new(x + bar_w, base_y));
                    p.rect_filled(bar, 2.0, with_alpha(col, 0.85));
                }
                let step = (n + 7) / 8;
                let lf = font(Weight::Regular, 9.5);
                for (i, pt) in ch.points.iter().enumerate() {
                    if n <= 8 || i % step == 0 {
                        let x = bx + i as f32 * (bar_w + gap) + bar_w * 0.5;
                        let s = p.ellipsize(&pt.label, lf.clone(), (bar_w * step as f32).max(24.0));
                        let anchor = if i == 0 { Align2::LEFT_CENTER } else { Align2::CENTER_CENTER };
                        let lx = if i == 0 { bx } else { x };
                        p.label_at(Pos2::new(lx, base_y + 15.0), anchor, &s, lf.clone(), pal.text_muted);
                    }
                }
                if !ch.unit.trim().is_empty() {
                    let uf = font(Weight::Regular, 10.0);
                    let u = p.ellipsize(&ch.unit, uf.clone(), bw);
                    p.label_at(Pos2::new(bx, base_y + 28.0), Align2::LEFT_CENTER, &u, uf, pal.text_muted);
                }
            }
        }
        CardData::Note { text } => {
            let g = p.wrapped(text, font(Weight::Regular, 12.0), pal.text_secondary, bw);
            p.galley(Pos2::new(bx, y), g, pal.text_secondary);
        }
        CardData::Links { items } => {
            if items.is_empty() {
                draw_muted(&p, th, bx, y, bw, "No links yet.");
            } else {
                for (i, link) in items.iter().enumerate() {
                    let row = Rect::from_min_size(Pos2::new(bx, y), Vec2::new(bw, 21.0));
                    let action = link_action(&link.target, chat_id, artifacts);
                    let rid = Id::new(("vp-link", chat_id, card.id.as_str(), i));
                    let resp = ui.interact(row, rid, if action.is_some() { Sense::click() } else { Sense::hover() });
                    if resp.hovered() && action.is_some() {
                        p.rect_filled(row, radius::SM, pal.bg_hover);
                        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                    }
                    let (col, ic_col) = if action.is_some() { (pal.text_link, pal.text_link) } else { (pal.text_secondary, pal.text_muted) };
                    icons::paint_at(ui, Icon::Link, Pos2::new(bx + 7.0, y + 10.0), 12.0, ic_col);
                    let lf = font(Weight::Medium, 11.5);
                    let label = p.ellipsize(&link.label, lf.clone(), (bw - 44.0).max(30.0));
                    p.label_at(Pos2::new(bx + 19.0, y + 10.0), Align2::LEFT_CENTER, &label, lf, col);
                    if action.is_some() {
                        icons::paint_at(ui, Icon::ChevronRight, Pos2::new(r.right() - 12.0 - 6.0, y + 10.0), 11.0, pal.text_muted);
                    }
                    if resp.clicked() {
                        if let Some(a) = action {
                            c.push(a);
                        }
                    }
                    y += 24.0;
                }
            }
        }
    }
    let _ = y;
}