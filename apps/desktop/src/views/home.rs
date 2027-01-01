//! Home (greeting + composer), conversation view and the shared composer.

use std::time::Duration;

use chrono::Timelike;
use egui::text::{LayoutJob, TextFormat};
use egui::{Align, Align2, Color32, CornerRadius, CursorIcon, Id, Key, Layout, Modifiers, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2};

use crate::app::C;
use crate::icons::{self, Icon};
use crate::markdown;
use crate::model::*;
use crate::state::*;
use crate::theme::{with_alpha, alpha, font, mix, mono, radius, serif, serif_italic, Weight};
use crate::widgets::{self, BtnKind, BtnSize, Paint, PillTone};
use crate::views::library;

const COMPOSER_SIZE: f32 = 15.0;
const COMPOSER_LINE: f32 = 22.5;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CompKind {
    Chat,
    Agent,
}

fn comp_text<'a>(st: &'a AppState, kind: CompKind) -> &'a String {
    match kind {
        CompKind::Chat => &st.composer_text,
        CompKind::Agent => &st.agent_draft,
    }
}

/// Height of the composer card for the current draft and width.
pub fn composer_height(ui: &Ui, st: &AppState, width: f32, kind: CompKind) -> f32 {
    let text = comp_text(st, kind).clone();
    let inner = (width - 36.0).max(60.0);
    let g = ui.painter().layout(text, font(Weight::Regular, COMPOSER_SIZE), Color32::PLACEHOLDER, inner);
    let rows = ((g.size().y / COMPOSER_LINE).ceil() as usize).clamp(1, 9);
    12.0 + rows as f32 * COMPOSER_LINE + 8.0 + 34.0 + 10.0
}

/// Reserve a slot in the current column layout for the composer and draw it.
pub fn composer_in_layout(ui: &mut Ui, c: &mut C, col_w: f32, kind: CompKind) {
    let h = composer_height(ui, c.st, col_w, kind);
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    composer(ui, c, r, kind);
    // `ui.put` inside the composer moves the layout cursor to the text editor;
    // re-reserve the full slot so content below starts after the card.
    let _ = ui.allocate_rect(r, Sense::hover());
}

/// Paint the composer card into `rect`. Emits nothing; pushes actions.
pub fn composer(ui: &mut Ui, c: &mut C, rect: Rect, kind: CompKind) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let now = c.now;
    let is_agent = kind == CompKind::Agent;
    let editor_id = Id::new(("mars.composer", is_agent));

    // Keyboard submit is handled before the editor sees the key.
    let focused = ui.memory(|m| m.has_focus(editor_id));
    let has_text = !comp_text(c.st, kind).trim().is_empty();
    let mut submit = false;
    if focused {
        if !is_agent && c.st.settings.send_on_enter && ui.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Enter)) {
            submit = true;
        }
        if is_agent && ui.input_mut(|i| i.consume_key(Modifiers::COMMAND, Key::Enter)) {
            submit = true;
        }
    }

    let streaming_here = !is_agent && c.st.stream.is_some() && matches!(c.st.view, View::Chat(_));
    let border = if focused { alpha(pal.clay, 0.8) } else { pal.border_strong };
    if focused {
        p.rect_stroke(rect.expand(3.0), CornerRadius::same(23), Stroke::new(3.0, alpha(pal.clay, 0.13)), StrokeKind::Outside);
    }
    // Soft resting shadow (warm in light mode, deep in dark).
    let shadow_col = if pal.dark { alpha(Color32::BLACK, 0.22) } else { alpha(crate::theme::rgb(0x0A1222), 0.06) };
    p.soft_shadow(rect, radius::COMPOSER, 24.0, 6.0, shadow_col);
    p.soft_shadow(rect, radius::COMPOSER, 8.0, 2.0, alpha(Color32::BLACK, if pal.dark { 44.0 } else { 9.0 }));
    p.rect_filled(rect, radius::COMPOSER, pal.bg_card);
    p.rect_stroke(rect.shrink(0.5), CornerRadius::same(radius::COMPOSER), Stroke::new(1.0, border), StrokeKind::Inside);

    // ---- Text editor ----
    let inner_w = (rect.width() - 36.0).max(60.0);
    let rows = {
        let g = p.layout(comp_text(c.st, kind).clone(), font(Weight::Regular, COMPOSER_SIZE), Color32::PLACEHOLDER, inner_w);
        ((g.size().y / COMPOSER_LINE).ceil() as usize).clamp(1, 9)
    };
    let edit_rect = Rect::from_min_size(Pos2::new(rect.left() + 18.0, rect.top() + 12.0), Vec2::new(inner_w, rows as f32 * COMPOSER_LINE));
    {
        let hint_text = match kind {
            CompKind::Agent => "Describe the task. MARS plans, edits, runs checks and keeps a verdict.",
            CompKind::Chat => {
                if matches!(c.st.view, View::Home) {
                    "How can I help you today?"
                } else {
                    "Reply to MARS…"
                }
            }
        };
        let mut text = std::mem::take(comp_text_mut(c.st, kind));
        let edit = egui::TextEdit::multiline(&mut text)
            .id(editor_id)
            .frame(egui::Frame::NONE)
            .font(font(Weight::Regular, COMPOSER_SIZE))
            .text_color(pal.text_primary)
            .desired_width(inner_w)
            .desired_rows(rows)
            .margin(egui::Margin::symmetric(0, 0))
            .hint_text(egui::RichText::new(hint_text).font(font(Weight::Regular, COMPOSER_SIZE)).color(pal.text_placeholder));
        let resp = ui.put(edit_rect, edit);
        let _ = resp;
        *comp_text_mut(c.st, kind) = text;
    }
    // Clicking empty space inside the card focuses the editor.
    let card_click = ui.interact(Rect::from_min_max(rect.min, Pos2::new(rect.right(), rect.top() + 12.0 + rows as f32 * COMPOSER_LINE)), Id::new(("composer-blank", is_agent)), Sense::click());
    if card_click.clicked() {
        ui.memory_mut(|m| m.request_focus(editor_id));
    }

    // ---- Toolbar ----
    let bar = Rect::from_min_size(Pos2::new(rect.left() + 10.0, rect.bottom() - 10.0 - 34.0), Vec2::new(rect.width() - 20.0, 34.0));
    let cy = bar.center().y;
    let mut x = bar.left();

    // Attach (plus) button + menu
    let attach = Rect::from_center_size(Pos2::new(x + 15.0, cy), Vec2::new(30.0, 30.0));
    let ar = widgets::icon_button_at(ui, th, attach, Icon::Plus, 18.0, BtnKind::Ghost, c.st.menu.as_ref().map(|m| m.id == "composer-attach").unwrap_or(false), "composer-attach");
    if ar.clicked() {
        if c.st.menu.as_ref().map(|m| m.id == "composer-attach").unwrap_or(false) {
            c.st.menu = None;
        } else {
            let items = vec![
                MenuItem::header("Add context"),
                MenuItem::icon(Icon::Paperclip, "Add files…", Action::Noop).desc("Not available in this local demo").disabled(true),
                MenuItem::icon(Icon::FolderOpen, "Add a folder…", Action::Noop).desc("Not available in this local demo").disabled(true),
                MenuItem::icon(Icon::Maximize2, "Take a screenshot", Action::Noop).desc("Not available in this local demo").disabled(true),
                MenuItem::sep_line(),
                MenuItem::icon(Icon::FileText, "Artifacts in this chat", Action::Noop).desc("Use the panel button in the title bar").disabled(true),
            ];
            c.st.open_menu("composer-attach", Pos2::new(attach.left() - 4.0, attach.top() - 8.0), items, 264.0);
        }
    }
    widgets::tip(&mut c.st.tooltip, ui, "composer-attach", attach, "Add context", None);
    x += 34.0;

    // Mode switch on Home and Agent views.
    let mode_sel = if matches!(c.st.view, View::Agent | View::Task(_)) { 1 } else { 0 };
    if matches!(c.st.view, View::Home | View::Agent) {
        let seg_rect = Rect::from_min_size(Pos2::new(x, cy - 14.0), Vec2::new(132.0, 28.0));
        if let Some(idx) = widgets::segmented_at(ui, th, seg_rect, &["Chat", "Agent"], mode_sel, "composer-mode") {
            if idx == 0 && mode_sel == 1 {
                c.push(Action::GoHome);
            } else if idx == 1 && mode_sel == 0 {
                c.push(Action::GoAgent);
            }
        }
        x += 140.0;
    }

    // Model chip
    let model_id = match kind {
        CompKind::Chat => c.st.chat_model.clone(),
        CompKind::Agent => c.st.agent_model.clone(),
    };
    let model = model_info(&model_id);
    let mf = font(Weight::Medium, 12.5);
    let mw = 10.0 + 14.0 + 5.0 + p.measure(model.name, mf.clone()).x + 4.0 + 12.0 + 8.0;
    let chip = Rect::from_min_size(Pos2::new(x, cy - 14.0), Vec2::new(mw, 28.0));
    let cid = Id::new(("chip-model", is_agent));
    let cr = ui.interact(chip, cid, Sense::click());
    let menu_open = c.st.menu.as_ref().map(|m| m.id == "model").unwrap_or(false);
    let hv = ui.ctx().animate_bool_with_time(cid.with("h"), cr.hovered() || menu_open, 0.1);
    p.rect_filled(chip, 8.0, with_alpha(pal.bg_hover, hv));
    icons::paint_at(ui, Icon::Sparkles, Pos2::new(chip.left() + 10.0 + 7.0, cy), 14.0, if pal.dark { pal.clay } else { pal.brand });
    p.label_at(Pos2::new(chip.left() + 29.0, cy), Align2::LEFT_CENTER, model.name, mf.clone(), mix(pal.text_secondary, pal.text_primary, hv));
    icons::paint_at(ui, Icon::ChevronDown, Pos2::new(chip.right() - 14.0, cy), 12.0, pal.text_muted);
    if cr.hovered() {
        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
    }
    if cr.clicked() {
        if menu_open {
            c.st.menu = None;
        } else {
            let mut items = vec![MenuItem::header("Model")];
            for m in MODELS {
                let action = match kind {
                    CompKind::Chat => Action::SetChatModel(m.id.into()),
                    CompKind::Agent => Action::SetAgentModel(m.id.into()),
                };
                let mut it = MenuItem::icon(Icon::Sparkles, m.name, action).desc(m.note).checked(m.id == model_id);
                if m.id != model_id {
                    it.checked = Some(false);
                }
                items.push(it);
            }
            c.st.open_menu("model", Pos2::new(chip.left(), chip.top() - 8.0), items, 300.0);
        }
    }
    widgets::tip(&mut c.st.tooltip, ui, if is_agent { "chip-model-agent" } else { "chip-model-chat" }, chip, &format!("{} · {}", model.provider, model.price), None);
    x += mw + 2.0;

    // Effort chip (chat only)
    if !is_agent {
        let ef = font(Weight::Medium, 12.5);
        let label = c.st.effort.label();
        let ew = 9.0 + 14.0 + 5.0 + p.measure(label, ef.clone()).x + 4.0 + 12.0 + 7.0;
        let chip = Rect::from_min_size(Pos2::new(x, cy - 14.0), Vec2::new(ew, 28.0));
        let eid = Id::new("chip-effort");
        let er = ui.interact(chip, eid, Sense::click());
        let eopen = c.st.menu.as_ref().map(|m| m.id == "effort").unwrap_or(false);
        let ehv = ui.ctx().animate_bool_with_time(eid.with("h"), er.hovered() || eopen, 0.1);
        p.rect_filled(chip, 8.0, with_alpha(pal.bg_hover, ehv));
        icons::paint_at(ui, Icon::Gauge, Pos2::new(chip.left() + 9.0 + 7.0, cy), 14.0, mix(pal.text_muted, pal.text_secondary, ehv));
        p.label_at(Pos2::new(chip.left() + 28.0, cy), Align2::LEFT_CENTER, label, ef.clone(), mix(pal.text_secondary, pal.text_primary, ehv));
        icons::paint_at(ui, Icon::ChevronDown, Pos2::new(chip.right() - 13.0, cy), 12.0, pal.text_muted);
        if er.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if er.clicked() {
            if eopen {
                c.st.menu = None;
            } else {
                let mut items = vec![MenuItem::header("Thinking effort")];
                for e in [Effort::Low, Effort::Standard, Effort::High] {
                    items.push(MenuItem::new(e.label(), Action::SetEffort(e)).desc(e.note()).checked(e == c.st.effort));
                }
                c.st.open_menu("effort", Pos2::new(chip.left(), chip.top() - 8.0), items, 272.0);
            }
        }
        widgets::tip(&mut c.st.tooltip, ui, "chip-effort", chip, c.st.effort.note(), None);
        x += ew;
    }

    // Send / stop button.
    let btn_c = Pos2::new(bar.right() - 17.0, cy);
    let btn_rect = Rect::from_center_size(btn_c, Vec2::splat(34.0));
    if streaming_here {
        let resp = ui.interact(btn_rect, Id::new("composer-stop"), Sense::click());
        let hv = ui.ctx().animate_bool_with_time(Id::new("composer-stop.h"), resp.hovered(), 0.1);
        p.circle_filled(btn_c, 17.0, mix(pal.text_primary, pal.text_secondary, hv * 0.4));
        let sq = Rect::from_center_size(btn_c, Vec2::splat(10.0));
        p.rect_filled(sq, 2.5, pal.bg_card);
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        widgets::tip(&mut c.st.tooltip, ui, "composer-stop", btn_rect, "Stop generating", Some("⌘."));
        if resp.clicked() {
            c.push(Action::StopStreaming);
        }
    } else {
        let enabled = has_text;
        let sid = Id::new(("composer-send", is_agent));
        let resp = ui.interact(btn_rect, sid, Sense::click());
        let hv = if enabled { ui.ctx().animate_bool_with_time(sid.with("h"), resp.hovered(), 0.1) } else { 0.0 };
        let pr = if enabled { ui.ctx().animate_bool_with_time(sid.with("p"), resp.is_pointer_button_down_on(), 0.07) } else { 0.0 };
        let base = if enabled { mix(pal.brand, pal.brand_hover, hv) } else { pal.neutral_bg };
        let radius_c = 17.0 - pr * 0.6;
        if enabled {
            p.circle_filled(btn_c + Vec2::new(0.0, 1.0), radius_c + 1.0, alpha(pal.brand_active, 0.25));
        }
        p.circle_filled(btn_c, radius_c, base);
        icons::paint_at(ui, Icon::ArrowUp, btn_c, 17.0, if enabled { Color32::WHITE } else { pal.text_disabled });
        if enabled && resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        widgets::tip(&mut c.st.tooltip, ui, if is_agent { "composer-send-a" } else { "composer-send-c" }, btn_rect, if is_agent { "Start task" } else { "Send message" }, Some(if is_agent { "⌘↵" } else { "↵" }));
        if resp.clicked() && enabled {
            submit = true;
        }
    }

    if submit {
        match kind {
            CompKind::Chat => {
                if has_text && !streaming_here {
                    c.push(Action::SendComposer);
                    ui.data_mut(|d| d.insert_temp(Id::new("mars.chat.jump"), now));
                    if matches!(c.st.view, View::Home) {
                        // SendComposer switches to the conversation view.
                    }
                }
            }
            CompKind::Agent => {
                if has_text {
                    c.push(Action::StartAgentFromComposer);
                }
            }
        }
    }
    let _ = now;
    let _ = Duration::from_millis(0);
}

fn comp_text_mut<'a>(st: &'a mut AppState, kind: CompKind) -> &'a mut String {
    match kind {
        CompKind::Chat => &mut st.composer_text,
        CompKind::Agent => &mut st.agent_draft,
    }
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

pub fn draw_home(c: &mut C, ui: &mut Ui, rect: Rect) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let col_w = (rect.width() - 64.0).clamp(320.0, 760.0);
    let x = rect.center().x - col_w * 0.5;

    // Greeting in Instrument Serif, name in italic.
    let hour = chrono::Local::now().hour();
    let greeting = greeting_for_hour(hour, &c.st.settings.user_name);
    let (lead, name_part) = match greeting.find(", ") {
        Some(i) => (format!("{},", &greeting[..i]), greeting[i + 2..].to_string()),
        None => (greeting.clone(), String::new()),
    };
    let size = 46.0;
    let mut job = LayoutJob::default();
    job.append(&lead, 0.0, TextFormat { font_id: serif(size), color: pal.text_primary, ..Default::default() });
    if !name_part.is_empty() {
        job.append(" ", 0.0, TextFormat { font_id: serif(size), color: pal.text_primary, ..Default::default() });
        job.append(&name_part, 0.0, TextFormat { font_id: serif_italic(size), color: pal.text_primary, ..Default::default() });
    }
    let g = p.layout_job(job);
    let hero_y = rect.top() + (rect.height() * 0.185).clamp(44.0, 160.0);
    let gx = rect.center().x - g.size().x * 0.5;
    let _ = x;
    p.galley(Pos2::new(gx, hero_y), g.clone(), pal.text_primary);
    let sub_y = hero_y + g.size().y + 4.0;
    p.label_at(Pos2::new(rect.center().x, sub_y + 10.0), Align2::CENTER_CENTER, "Ask anything, or hand a whole task to the agent.", font(Weight::Regular, 14.0), pal.text_secondary);

    // Rover picker: who runs the next Outpost.
    let rovers = c.st.rovers.clone();
    let sel_rover = c.st.new_outpost_rover.clone();
    let lead = "Start an Outpost with";
    let lead_f = font(Weight::Regular, 12.0);
    let lw = p.measure(lead, lead_f.clone()).x;
    let chip_h = 28.0;
    let chip_gap = 6.0;
    let mut widths: Vec<f32> = Vec::new();
    for r in &rovers {
        let tw = p.measure(&r.name, font(Weight::Medium, 12.0)).x;
        widths.push(28.0 + tw + 14.0);
    }
    let total: f32 = lw + 10.0 + widths.iter().sum::<f32>() + chip_gap * (rovers.len().saturating_sub(1)) as f32;
    let picker_h = 38.0;
    let pick_y = sub_y + 34.0;
    let comp_y = sub_y + 36.0 + picker_h + 4.0;
    if total <= col_w && !rovers.is_empty() {
        let base = [pal.clay, pal.info, pal.success, pal.warning];
        let mut px = rect.center().x - total * 0.5;
        p.label_at(Pos2::new(px, pick_y + chip_h * 0.5), Align2::LEFT_CENTER, lead, lead_f, pal.text_muted);
        px += lw + 10.0;
        for (i, r) in rovers.iter().enumerate() {
            let w = widths[i];
            let cr = Rect::from_min_size(Pos2::new(px, pick_y), Vec2::new(w, chip_h));
            let id = Id::new(("home-rover", r.id.as_str()));
            let resp = ui.interact(cr, id, Sense::click());
            let selected = r.id == sel_rover;
            let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.12);
            let fill = if selected { pal.bg_selected } else { mix(pal.bg_card, pal.bg_hover, hv) };
            let stroke = if selected { pal.clay } else if resp.hovered() { pal.border_strong } else { pal.border };
            p.rect_filled(cr, 14.0, fill);
            p.rect_stroke(cr.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, stroke), StrokeKind::Inside);
            let col = base[r.color_idx % base.len()];
            p.circle_filled(Pos2::new(cr.left() + 16.0, cr.center().y), 8.5, crate::theme::with_alpha(col, 0.22));
            p.label_at(Pos2::new(cr.left() + 16.0, cr.center().y), Align2::CENTER_CENTER, &r.initial(), font(Weight::SemiBold, 9.5), col);
            p.label_at(Pos2::new(cr.left() + 29.0, cr.center().y), Align2::LEFT_CENTER, &r.name, font(Weight::Medium, 12.0), pal.text_primary);
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if resp.clicked() {
                c.push(Action::SetNewOutpostRover(r.id.clone()));
            }
            px += w + chip_gap;
        }
    }

    // Composer.
    let ch = composer_height(ui, c.st, col_w, CompKind::Chat);
    let comp_rect = Rect::from_min_size(Pos2::new(x, comp_y), Vec2::new(col_w, ch));
    composer(ui, c, comp_rect, CompKind::Chat);

    // Honest demo note.
    let note_y = comp_rect.bottom() + 12.0;
    let note = if c.st.settings.api_key_saved { "Local demo · replies are simulated on this computer and nothing is sent." } else { "Local demo · nothing you type leaves this computer." };
    p.label_at(Pos2::new(rect.center().x, note_y + 6.0), Align2::CENTER_CENTER, note, font(Weight::Regular, 11.5), pal.text_muted);

    // Suggestion cards.
    let sugg: [(Icon, &str, &str, &str); 4] = [
        (Icon::Pencil, "Draft", "Write a migration plan for the CSV parser", "Draft a migration plan for the CSV parser"),
        (Icon::ListChecks, "Review", "Check open tasks and what needs me", "Review my open tasks and tell me what needs me first"),
        (Icon::FileText, "Summarize", "Turn release notes into a short brief", "Summarize the 0.4.1 release notes into a short brief"),
        (Icon::Bug, "Fix", "Explain a failing test and propose a patch", "Explain why the CSV parser test fails and propose a patch"),
    ];
    let gap = 10.0;
    let cw = (col_w - gap * 3.0) / 4.0;
    let ch_card = 92.0;
    let sy = note_y + 30.0;
    if sy + ch_card < rect.bottom() - 44.0 {
        for (i, (icon, label, desc, prompt)) in sugg.iter().enumerate() {
            let r = Rect::from_min_size(Pos2::new(x + (cw + gap) * i as f32, sy), Vec2::new(cw, ch_card));
            let id = Id::new(("home-sugg", i));
            let resp = ui.interact(r, id, Sense::click());
            let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.12);
            let pr = ui.ctx().animate_bool_with_time(id.with("p"), resp.is_pointer_button_down_on(), 0.07);
            let rr = r.translate(Vec2::new(0.0, -1.5 * hv + 0.8 * pr));
            p.soft_shadow(rr, 12, 14.0 * hv, 4.0, alpha(Color32::BLACK, if pal.dark { 60.0 * hv } else { 22.0 * hv }));
            p.rect_filled(rr, 12.0, mix(pal.bg_card, pal.bg_table_head, hv * 0.5));
            p.rect_stroke(rr.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, mix(pal.border, pal.border_strong, hv)), StrokeKind::Inside);
            let ic_col = if pal.dark { pal.clay } else { pal.brand };
            icons::paint_at(ui, *icon, Pos2::new(rr.left() + 14.0 + 8.0, rr.top() + 18.0), 16.0, ic_col);
            p.label_at(Pos2::new(rr.left() + 44.0, rr.top() + 18.0), Align2::LEFT_CENTER, label, font(Weight::SemiBold, 13.0), pal.text_primary);
            let dg = p.layout_job(markdown::plain_job(desc, font(Weight::Regular, 11.5), pal.text_muted, cw - 28.0, 1.45, 11.5));
            p.galley(Pos2::new(rr.left() + 14.0, rr.top() + 36.0), dg, pal.text_muted);
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if resp.clicked() {
                c.push(Action::UseSuggestion(prompt.to_string()));
            }
        }
    }

    // Footer line.
    let foot = format!("MARS Desktop {} · Local demo workspace · {}", crate::update::CURRENT_VERSION, c.st.settings.project_name);
    p.label_at(Pos2::new(rect.center().x, rect.bottom() - 18.0), Align2::CENTER_CENTER, &foot, font(Weight::Regular, 11.5), pal.text_muted);
}

// ---------------------------------------------------------------------------
// Chat view
// ---------------------------------------------------------------------------

pub fn draw_chat(c: &mut C, ui: &mut Ui, rect: Rect, chat_id: &str) {
    let Some(chat) = c.st.chat(chat_id).cloned() else {
        let th = c.th;
        ui.painter().label_at(rect.center(), Align2::CENTER_CENTER, "This chat no longer exists.", font(Weight::Regular, 14.0), th.pal.text_secondary);
        return;
    };
    let th = c.th;
    let pal = &th.pal;
    let now = c.now;

    // Outpost header strip: Rover, model, Drones, Mission Map and Bases.
    let header_rect = Rect::from_min_size(rect.min, Vec2::new(rect.width(), crate::views::viewpanel::HEADER_H));
    crate::views::viewpanel::draw_header(c, ui, header_rect, &chat);
    let body = Rect::from_min_max(Pos2::new(rect.left(), rect.top() + crate::views::viewpanel::HEADER_H), rect.max);

    // Artifact side pane (takes priority over the View panel).
    let pane = match &c.st.right_pane {
        Some(RightPane::Artifact { id, chat_id: cid }) if cid == chat_id => Some(id.clone()),
        _ => None,
    };
    let mut main_rect = body;
    if let Some(art_id) = pane {
        let pw = c.st.right_pane_width.clamp(320.0, 680.0).min((body.width() - 380.0).max(280.0));
        let pane_rect = Rect::from_min_max(Pos2::new(body.right() - pw, body.top()), body.max);
        main_rect = Rect::from_min_max(body.min, Pos2::new(body.right() - pw, body.bottom()));
        library::artifact_pane(c, ui, pane_rect, rect, &art_id, true);
    } else {
        // View tools side panel (V0). Hidden in the plain Chat layout until it has cards or history.
        let vw = crate::views::viewpanel::panel_width(body.width());
        if vw > 0.0 {
            let vs = c.st.view_state(&chat.id);
            if vs.plan.preset.uses_panel() || !vs.plan.cards.is_empty() || !vs.history.is_empty() || !c.st.drones_for(&chat.id).is_empty() {
                let panel_rect = Rect::from_min_max(Pos2::new(body.right() - vw, body.top()), body.max);
                main_rect = Rect::from_min_max(body.min, Pos2::new(body.right() - vw, body.bottom()));
                crate::views::viewpanel::draw_panel(c, ui, panel_rect, &chat);
            }
        }
    }

    let col_w = (main_rect.width() - 48.0).clamp(300.0, c.st.settings.chat_width.px());
    let col_x = main_rect.center().x - col_w * 0.5;

    // Composer geometry.
    let ch = composer_height(ui, c.st, col_w, CompKind::Chat);
    let comp_rect = Rect::from_min_size(Pos2::new(col_x, main_rect.bottom() - 32.0 - ch), Vec2::new(col_w, ch));

    // Scroll area above the composer.
    let scroll_rect = Rect::from_min_max(main_rect.min, Pos2::new(main_rect.right(), comp_rect.top() - 4.0));
    let inner_x = ((main_rect.width() - col_w) * 0.5).max(12.0);
    let jump_at = ui.data(|d| d.get_temp::<f64>(Id::new("mars.chat.jump")));
    let force_bottom = jump_at.map(|t| now - t < 0.3).unwrap_or(false);
    let mut out_rect = scroll_rect;
    let mut at_bottom = true;
    let p = ui.painter().clone();

    ui.scope_builder(UiBuilder::new().max_rect(scroll_rect).layout(Layout::top_down(Align::LEFT)), |ui| {
        let mut area = egui::ScrollArea::vertical().id_salt(("chat-scroll", chat.id.as_str())).auto_shrink([false, false]).stick_to_bottom(true);
        if force_bottom {
            area = area.vertical_scroll_offset(f32::INFINITY);
        }
        let out = area.show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.add_space(inner_x);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    ui.set_width(col_w);
                    ui.add_space(22.0);
                    draw_messages(ui, c, &chat, col_w);
                    ui.add_space(26.0);
                });
            });
        });
        out_rect = out.inner_rect;
        let content_h = out.content_size.y;
        let max_off = (content_h - out_rect.height()).max(0.0);
        let off = out.state.offset().y;
        at_bottom = max_off - off <= 40.0;
    });
    // Trust egui's stickiness as the source of truth for "pinned".
    c.st.scroll_pinned = at_bottom;

    // Edge fades (Claude-style masks): top under title bar, bottom above composer.
    widgets::scroll_fade(&p, Rect::from_min_size(scroll_rect.min, Vec2::new(scroll_rect.width(), 22.0)), pal.bg_main, true, false, 22.0);
    widgets::scroll_fade(&p, Rect::from_min_max(Pos2::new(scroll_rect.left(), scroll_rect.bottom() - 22.0), scroll_rect.max), pal.bg_main, false, true, 22.0);

    // Composer + hint.
    composer(ui, c, comp_rect, CompKind::Chat);
    let hint = if c.st.stream.is_some() {
        "MARS is replying · press ⌘. or the stop button to interrupt".to_string()
    } else if c.st.settings.send_on_enter {
        "↵ to send · ⇧↵ for a new line · replies are simulated in this local demo".to_string()
    } else {
        "Click send to submit · ⇧↵ or click to add a new line · ⌘↵ also sends".to_string()
    };
    ui.painter().label_at(Pos2::new(comp_rect.center().x, comp_rect.bottom() + 10.0), Align2::CENTER_CENTER, &hint, font(Weight::Regular, 11.0), pal.text_muted);

    // Jump-to-latest pill.
    if !at_bottom {
        let label = "Jump to latest";
        let f = font(Weight::Medium, 12.5);
        let tw = p.measure(label, f.clone()).x;
        let w = 14.0 + 14.0 + 6.0 + tw + 14.0;
        let pr = Rect::from_center_size(Pos2::new(main_rect.center().x, scroll_rect.bottom() - 22.0), Vec2::new(w, 32.0));
        let resp = ui.interact(pr, Id::new("chat-jump-btn"), Sense::click());
        let hv = ui.ctx().animate_bool_with_time(Id::new("chat-jump-btn.h"), resp.hovered(), 0.1);
        p.soft_shadow(pr, 16, 16.0, 4.0, pal.shadow);
        p.rect_filled(pr, 16.0, pal.bg_popover);
        p.rect_stroke(pr.shrink(0.5), CornerRadius::same(16), Stroke::new(1.0, mix(pal.border_strong, pal.clay, hv * 0.6)), StrokeKind::Inside);
        icons::paint_at(ui, Icon::ArrowDown, Pos2::new(pr.left() + 14.0 + 7.0, pr.center().y), 14.0, mix(pal.text_secondary, pal.text_primary, hv));
        p.label_at(Pos2::new(pr.left() + 14.0 + 14.0 + 6.0, pr.center().y), Align2::LEFT_CENTER, label, f, pal.text_primary);
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() {
            ui.data_mut(|d| d.insert_temp(Id::new("mars.chat.jump"), now));
            c.st.scroll_pinned = true;
        }
    }
}

fn draw_messages(ui: &mut Ui, c: &mut C, chat: &Chat, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let now = c.now;
    let msgs = chat.messages.clone();
    let streaming = c.st.stream.as_ref().filter(|s| s.chat_id == chat.id).cloned();

    if msgs.is_empty() {
        let p = ui.painter().clone();
        let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 150.0), Sense::hover());
        widgets::asterisk(ui, th, Pos2::new(r.center().x, r.top() + 44.0), 30.0, now, false, None);
        p.label_at(Pos2::new(r.center().x, r.top() + 86.0), Align2::CENTER_CENTER, "Start the conversation", serif(30.0), pal.text_primary);
        p.label_at(Pos2::new(r.center().x, r.top() + 116.0), Align2::CENTER_CENTER, "Ask a question, paste an error, or describe what you want to build.", font(Weight::Regular, 13.5), pal.text_secondary);
    }

    for (mi, msg) in msgs.iter().enumerate() {
        let is_last = mi + 1 == msgs.len();
        match msg.role {
            Role::User => draw_user_message(ui, c, msg, col_w),
            Role::Assistant => draw_assistant_message(ui, c, chat, msg, col_w, is_last, &streaming, msgs.len()),
        }
        ui.add_space(if msg.role == Role::User { 26.0 } else { 30.0 });
    }
}

fn draw_user_message(ui: &mut Ui, c: &mut C, msg: &Message, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let text = msg.text();
    let max_bubble = (col_w * 0.76).min(540.0);
    let g = p.layout_job(markdown::plain_job(&text, font(Weight::Regular, 15.0), pal.text_primary, max_bubble - 34.0, 1.55, 15.0));
    let bw = g.size().x + 34.0;
    let bh = g.size().y + 22.0;
    let (row, _) = ui.allocate_exact_size(Vec2::new(col_w, bh), Sense::hover());
    let bubble = Rect::from_min_size(Pos2::new(row.right() - bw, row.top()), Vec2::new(bw, bh));
    p.rect_filled(bubble, radius::BUBBLE, pal.bg_user_bubble);
    p.galley(Pos2::new(bubble.left() + 17.0, bubble.top() + 11.0), g, pal.text_primary);

    // Hover: metadata line + copy affordance.
    let id = Id::new(("usermsg", msg.id.as_str()));
    let resp = ui.interact(bubble, id, Sense::click_and_drag());
    let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.12);
    let (meta, _) = ui.allocate_exact_size(Vec2::new(col_w, 22.0), Sense::hover());
    if hv > 0.01 {
        let cy = meta.center().y + 3.0;
        let label = if c.st.settings.show_timestamps { format!("{} · {}", c.st.settings.user_name, clock_label(msg.created_at)) } else { c.st.settings.user_name.clone() };
        p.label_at(Pos2::new(meta.right() - 4.0, cy), Align2::RIGHT_CENTER, &label, font(Weight::Regular, 11.5), alpha(pal.text_muted, hv));
        // Copy button left of the label.
        let tw = p.measure(&label, font(Weight::Regular, 11.5)).x;
        let cb = Rect::from_center_size(Pos2::new(meta.right() - 4.0 - tw - 16.0, cy), Vec2::splat(22.0));
        let cr = ui.interact(cb, id.with("copy"), Sense::click());
        let chv = ui.ctx().animate_bool_with_time(id.with("ch"), cr.hovered(), 0.1);
        p.rect_filled(cb, 6.0, with_alpha(pal.bg_hover, chv));
        icons::paint_at(ui, Icon::Copy, cb.center(), 13.0, alpha(mix(pal.text_muted, pal.text_primary, chv), hv));
        if cr.clicked() {
            c.push(Action::CopyText(text.clone(), "Message".into()));
        }
    }
    if resp.secondary_clicked() {
        if let Some(pos) = ui.input(|i| i.pointer.interact_pos()) {
            let items = vec![
                MenuItem::icon(Icon::Copy, "Copy message", Action::CopyText(text.clone(), "Message".into())).shortcut("⌘C"),
                MenuItem::icon(Icon::Pencil, "Edit in composer", Action::Noop).desc("Not available in this local demo").disabled(true),
            ];
            let mid = format!("usermsg:{}", msg.id);
            c.st.open_menu(&mid, pos, items, 220.0);
        }
    }
    if msg.edited {
        let _ = hv;
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_assistant_message(ui: &mut Ui, c: &mut C, chat: &Chat, msg: &Message, col_w: f32, is_last: bool, streaming: &Option<StreamRun>, _total: usize) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let now = c.now;
    let is_streaming_this = streaming.as_ref().map(|s| s.msg_id == msg.id).unwrap_or(false);
    let phase = streaming.as_ref().filter(|s| s.msg_id == msg.id).map(|s| s.phase);

    let mut drew_text = false;
    let mut bi = 0usize;
    while bi < msg.blocks.len() {
        let block = &msg.blocks[bi];
        match block {
            Block::Thinking(text) => {
                if !c.st.settings.show_thinking {
                    bi += 1;
                    continue;
                }
                let thinking_now = is_streaming_this && phase == Some(StreamPhase::Thinking);
                if thinking_now {
                    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 28.0), Sense::hover());
                    widgets::asterisk(ui, th, Pos2::new(r.left() + 9.0, r.center().y), 16.0, now, true, None);
                    p.label_at(Pos2::new(r.left() + 26.0, r.center().y), Align2::LEFT_CENTER, "Thinking", font(Weight::Medium, 13.5), pal.text_secondary);
                    let lw = p.measure("Thinking", font(Weight::Medium, 13.5)).x;
                    widgets::dot_wave(ui, th, Pos2::new(r.left() + 26.0 + lw + 10.0, r.center().y + 0.5), now, pal.text_secondary);
                    ui.add_space(10.0);
                } else {
                    let secs = msg.thinking_secs.unwrap_or_else(|| (text.len() as f32 / 46.0).clamp(2.0, 42.0));
                    let secs_label = if secs < 1.0 { "under 1s".to_string() } else { format!("{:.0}s", secs) };
                    let label = format!("Thought for {secs_label}");
                    let lf = font(Weight::Medium, 13.0);
                    let lw = p.measure(&label, lf.clone()).x;
                    let tid = Id::new(("think", msg.id.as_str()));
                    let open = ui.data(|d| d.get_temp::<bool>(tid.with("open")).unwrap_or(false));
                    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 28.0), Sense::hover());
                    let row_r = Rect::from_min_size(r.min, Vec2::new(lw + 58.0, 28.0));
                    let resp = ui.interact(row_r, tid.with("btn"), Sense::click());
                    let hv = ui.ctx().animate_bool_with_time(tid.with("h"), resp.hovered(), 0.1);
                    p.rect_filled(row_r.expand2(Vec2::new(0.0, 0.0)) , 8.0, with_alpha(pal.bg_hover, hv));
                    icons::paint_at(ui, Icon::Brain, Pos2::new(row_r.left() + 14.0, row_r.center().y), 15.0, mix(pal.text_muted, pal.text_secondary, hv.max(0.4)));
                    p.label_at(Pos2::new(row_r.left() + 26.0, row_r.center().y), Align2::LEFT_CENTER, &label, lf, mix(pal.text_secondary, pal.text_primary, hv));
                    icons::paint_at(ui, if open { Icon::ChevronUp } else { Icon::ChevronDown }, Pos2::new(row_r.left() + 26.0 + lw + 10.0, row_r.center().y), 14.0, pal.text_muted);
                    if resp.hovered() {
                        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                        widgets::tip(&mut c.st.tooltip, ui, &format!("think-tip-{}", msg.id), row_r, if open { "Hide reasoning" } else { "Show reasoning" }, None);
                    }
                    if resp.clicked() {
                        ui.data_mut(|d| d.insert_temp(tid.with("open"), !open));
                    }
                    if open {
                        let g = p.layout_job(markdown::plain_job(text, font(Weight::Regular, 13.5), pal.text_secondary, col_w - 30.0, 1.62, 13.5));
                        let (br, _) = ui.allocate_exact_size(Vec2::new(col_w, g.size().y + 8.0), Sense::hover());
                        p.rect_filled(Rect::from_min_size(Pos2::new(br.left() + 10.0, br.top() + 2.0), Vec2::new(2.0, g.size().y + 2.0)), 1.0, alpha(pal.border_strong, 0.8));
                        p.galley(Pos2::new(br.left() + 26.0, br.top() + 3.0), g, pal.text_secondary);
                        ui.add_space(8.0);
                    }
                    ui.add_space(8.0);
                }
            }
            Block::Text(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    bi += 1;
                    continue;
                }
                drew_text = true;
                let blocks = markdown::parse_blocks(text);
                let salt = format!("{}-{bi}", msg.id);
                markdown::draw_blocks(ui, th, &blocks, col_w, 15.0, pal.text_primary, 1.62, &salt, c.acts);
            }
            Block::Tool(tc) => draw_tool_card(ui, c, msg, bi, tc, col_w),
            Block::TaskCard { task_id, title } => draw_task_card(ui, c, task_id, title, col_w),
            Block::Error { title, detail } => {
                let df = font(Weight::Regular, 13.0);
                let dg = p.layout_job(markdown::plain_job(detail, df.clone(), pal.text_primary, col_w - 14.0 - 40.0 - 104.0, 1.5, 13.0));
                let h = (14.0 + 18.0 + 3.0 + dg.size().y + 14.0).max(62.0);
                let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
                let card = r;
                p.rect_filled(card, 12.0, pal.danger_bg);
                p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, alpha(pal.danger, 0.35)), StrokeKind::Inside);
                icons::paint_at(ui, Icon::CircleAlert, Pos2::new(card.left() + 14.0 + 9.0, card.top() + 14.0 + 9.0), 18.0, pal.danger);
                p.label_at(Pos2::new(card.left() + 42.0, card.top() + 14.0 + 9.0), Align2::LEFT_CENTER, title, font(Weight::SemiBold, 13.5), pal.text_primary);
                p.galley(Pos2::new(card.left() + 42.0, card.top() + 14.0 + 21.0), dg, pal.text_primary);
                let br = Rect::from_min_size(Pos2::new(card.right() - 14.0 - 92.0, card.center().y - 15.0), Vec2::new(92.0, 30.0));
                if widgets::button_at(ui, th, br, BtnKind::Secondary, "Retry", Some(Icon::RotateCcw), None, BtnSize::Sm, false, "msg-retry").clicked() {
                    c.push(Action::RetryMessage(msg.id.clone()));
                }
                ui.add_space(12.0);
            }
            Block::Suggestions(list) => {
                let cf = font(Weight::Medium, 12.5);
                let mut xx = 0.0f32;
                let mut yy = 0.0f32;
                let mut placed: Vec<(Rect, String)> = Vec::new();
                for s in list {
                    let w = p.measure(s, cf.clone()).x + 24.0;
                    if xx + w > col_w && xx > 0.0 {
                        xx = 0.0;
                        yy += 36.0;
                    }
                    placed.push((Rect::from_min_size(Pos2::new(xx, yy), Vec2::new(w, 30.0)), s.clone()));
                    xx += w + 8.0;
                }
                let total_h = yy + 30.0;
                let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, total_h), Sense::hover());
                for (k, (pr, s)) in placed.iter().enumerate() {
                    let rr = pr.translate(r.min.to_vec2());
                    let sid = Id::new(("sugg", msg.id.as_str(), k));
                    let resp = ui.interact(rr, sid, Sense::click());
                    let hv = ui.ctx().animate_bool_with_time(sid.with("h"), resp.hovered(), 0.1);
                    p.rect_filled(rr, radius::PILL, mix(pal.bg_card, pal.bg_hover, hv));
                    p.rect_stroke(rr.shrink(0.5), CornerRadius::same(radius::PILL), Stroke::new(1.0, mix(pal.border_strong, pal.clay, hv * 0.6)), StrokeKind::Inside);
                    p.label_at(rr.center(), Align2::CENTER_CENTER, s, cf.clone(), mix(pal.text_secondary, pal.text_primary, hv));
                    if resp.hovered() {
                        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                    }
                    if resp.clicked() {
                        c.push(Action::UseSuggestion(s.clone()));
                    }
                }
                ui.add_space(12.0);
            }
        }
        bi += 1;
    }

    // Streaming footer.
    if is_streaming_this && phase == Some(StreamPhase::Writing) {
        let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
        widgets::asterisk(ui, th, Pos2::new(r.left() + 8.0, r.center().y), 14.0, now, true, None);
        p.label_at(Pos2::new(r.left() + 24.0, r.center().y), Align2::LEFT_CENTER, "Writing", font(Weight::Medium, 12.5), pal.text_secondary);
        let lw = p.measure("Writing", font(Weight::Medium, 12.5)).x;
        widgets::dot_wave(ui, th, Pos2::new(r.left() + 24.0 + lw + 9.0, r.center().y + 0.5), now, pal.text_secondary);
        ui.add_space(8.0);
    }

    // Action bar for finished replies.
    if !msg.streaming && !is_streaming_this && (drew_text || !msg.blocks.is_empty()) {
        let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 28.0), Sense::hover());
        let mut x = r.left() - 4.0;
        let cy = r.center().y;
        let copy_text = msg.text();
        let btns: [(&str, Icon, bool, Option<Action>); 4] = [
            ("copy", Icon::Copy, false, Some(Action::CopyText(copy_text.clone(), "Message".into()))),
            ("up", Icon::ThumbsUp, msg.feedback == Some(Feedback::Up), Some(Action::Feedback(chat.id.clone(), msg.id.clone(), Feedback::Up))),
            ("down", Icon::ThumbsDown, msg.feedback == Some(Feedback::Down), Some(Action::Feedback(chat.id.clone(), msg.id.clone(), Feedback::Down))),
            ("retry", Icon::RotateCcw, false, if is_last && streaming.is_none() { Some(Action::RetryMessage(msg.id.clone())) } else { None }),
        ];
        let mut first_feedback_anchor: Option<Rect> = None;
        for (name, icon, active, action) in btns {
            if action.is_none() && name == "retry" {
                continue;
            }
            let br = Rect::from_center_size(Pos2::new(x + 14.0, cy), Vec2::new(28.0, 28.0));
            let id = Id::new(("msg-act", msg.id.as_str(), name));
            let resp = ui.interact(br, id, Sense::click());
            let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
            let is_last_btn = name == "retry";
            if !is_last_btn {
                p.rect_filled(br, 7.0, with_alpha(pal.bg_hover, hv));
            }
            let col = if active { c.accent() } else { mix(pal.text_muted, pal.text_primary, hv) };
            icons::paint_at(ui, icon, br.center(), 15.0, col);
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            let tip_text = match name {
                "copy" => "Copy reply",
                "up" => "Good reply",
                "down" => "Bad reply",
                _ => "Regenerate reply",
            };
            widgets::tip(&mut c.st.tooltip, ui, &format!("act-{}-{}-{}", msg.id, name, is_last as u8), br, tip_text, None);
            if resp.clicked() {
                if let Some(a) = action {
                    if active {
                        // Toggle feedback off.
                        c.push(Action::Feedback(chat.id.clone(), msg.id.clone(), if name == "up" { Feedback::Up } else { Feedback::Down }));
                    } else {
                        c.push(a);
                    }
                }
            }
            if name == "down" {
                first_feedback_anchor = Some(br);
            }
            x += 30.0;
        }
        let _ = first_feedback_anchor;
        let meta = if c.st.settings.show_timestamps { format!("{} · {}", model_info(&chat.model).name, clock_label(msg.created_at)) } else { model_info(&chat.model).name.to_string() };
        p.label_at(Pos2::new(r.right() - 2.0, cy), Align2::RIGHT_CENTER, &meta, font(Weight::Regular, 11.5), pal.text_secondary);
    }
    let _ = c.st.tooltip.is_some();
    let _ = now;
    let _ = Duration::from_millis(0);
}

fn tool_icon(name: &str) -> Icon {
    let n = name.to_lowercase();
    if n.contains("read") || n.contains("open") {
        Icon::FileText
    } else if n.contains("search") || n.contains("grep") || n.contains("find") {
        Icon::Search
    } else if n.contains("bash") || n.contains("shell") || n.contains("run") || n.contains("test") {
        Icon::Terminal
    } else if n.contains("write") || n.contains("edit") || n.contains("patch") {
        Icon::SquarePen
    } else {
        Icon::Wrench
    }
}

fn draw_tool_card(ui: &mut Ui, c: &mut C, msg: &Message, bi: usize, tc: &ToolCall, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let tid = Id::new(("tool", msg.id.as_str(), bi));
    let stored = ui.data(|d| d.get_temp::<bool>(tid.with("open")));
    let expanded = stored.unwrap_or(tc.expanded);
    let body_g = if expanded && !tc.output.trim().is_empty() {
        Some(p.layout_job(markdown::plain_job(&tc.output, mono(12.0), pal.text_secondary, col_w - 30.0, 1.58, 12.0)))
    } else {
        None
    };
    let head_h = 38.0;
    let body_h = body_g.as_ref().map(|g| g.size().y + 20.0).unwrap_or(0.0);
    let total = head_h + body_h;
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, total), Sense::hover());
    p.rect_filled(r, 10.0, pal.bg_card);
    p.rect_stroke(r.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let head = Rect::from_min_size(r.min, Vec2::new(col_w, head_h));
    let resp = ui.interact(head, tid.with("btn"), Sense::click());
    let hv = ui.ctx().animate_bool_with_time(tid.with("h"), resp.hovered(), 0.1);
    if hv > 0.0 {
        p.rect_filled(head.shrink(1.0), 9.0, with_alpha(pal.bg_hover, hv * 0.7));
    }
    let cy = head.center().y;
    icons::paint_at(ui, tool_icon(&tc.name), Pos2::new(head.left() + 14.0 + 8.0, cy), 16.0, mix(pal.text_secondary, pal.text_primary, hv));
    let nf = font(Weight::Medium, 12.5);
    let name_rect = p.label_at(Pos2::new(head.left() + 38.0, cy), Align2::LEFT_CENTER, &tc.name, nf.clone(), pal.text_primary);
    let status_x = head.right() - 42.0;
    let target_x = name_rect.right() + 9.0;
    let target_max = (status_x - 8.0 - target_x).max(20.0);
    let target = p.ellipsize(&tc.target, mono(12.0), target_max);
    p.label_at(Pos2::new(target_x, cy), Align2::LEFT_CENTER, &target, mono(12.0), pal.text_muted);
    match tc.status {
        ToolStatus::Running => {
            widgets::asterisk(ui, th, Pos2::new(status_x, cy), 14.0, c.now, true, None);
        }
        ToolStatus::Success => icons::paint_at(ui, Icon::CircleCheck, Pos2::new(status_x, cy), 16.0, pal.success),
        ToolStatus::Failed => icons::paint_at(ui, Icon::CircleX, Pos2::new(status_x, cy), 16.0, pal.danger),
    }
    icons::paint_at(ui, if expanded { Icon::ChevronUp } else { Icon::ChevronDown }, Pos2::new(head.right() - 18.0, cy), 15.0, pal.text_muted);
    if resp.hovered() {
        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
    }
    if resp.clicked() {
        ui.data_mut(|d| d.insert_temp(tid.with("open"), !expanded));
    }
    if let Some(g) = body_g {
        let by = r.top() + head_h;
        p.hline(r.left() + 1.0..=r.right() - 1.0, by, Stroke::new(1.0, pal.divider));
        p.with_clip_rect(Rect::from_min_size(Pos2::new(r.left() + 1.0, by), Vec2::new(col_w - 2.0, body_h))).galley(Pos2::new(r.left() + 15.0, by + 10.0), g, pal.text_secondary);
    }
    ui.add_space(10.0);
}

fn draw_task_card(ui: &mut Ui, c: &mut C, task_id: &str, title: &str, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let task = c.st.task(task_id).cloned();
    let running = task.as_ref().map(|t| t.status == TaskStatus::Running).unwrap_or(false);
    let h = if running { 84.0 } else { 76.0 };
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    let cid = Id::new(("taskcard", task_id));
    let resp = ui.interact(r, cid, Sense::click());
    let hv = ui.ctx().animate_bool_with_time(cid.with("h"), resp.hovered(), 0.12);
    p.soft_shadow(r, 12, 14.0 * hv, 4.0, alpha(Color32::BLACK, if pal.dark { 55.0 * hv } else { 20.0 * hv }));
    p.rect_filled(r, 12.0, mix(pal.bg_card, pal.bg_table_head, hv * 0.45));
    p.rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, mix(pal.border, pal.border_strong, hv)), StrokeKind::Inside);
    // Icon tile.
    let tile = Rect::from_min_size(Pos2::new(r.left() + 14.0, r.top() + 14.0), Vec2::splat(34.0));
    let (tbg, tfg, ticon) = match task.as_ref().map(|t| t.status) {
        Some(TaskStatus::Running) => (pal.clay_soft, c.accent(), Icon::Bot),
        Some(TaskStatus::Completed) => (pal.success_bg, pal.success, Icon::ShieldCheck),
        Some(TaskStatus::Failed) => (pal.danger_bg, pal.danger, Icon::CircleX),
        Some(TaskStatus::Pending) => (pal.warning_bg, pal.warning, Icon::Clock),
        _ => (pal.neutral_bg, pal.text_secondary, Icon::Bot),
    };
    p.rect_filled(tile, 9.0, tbg);
    if running {
        widgets::asterisk(ui, th, tile.center(), 18.0, c.now, true, Some(tfg));
    } else {
        icons::paint_at(ui, ticon, tile.center(), 17.0, tfg);
    }
    let tx = tile.right() + 12.0;
    let btn_w = 104.0;
    let title_max = (r.right() - 14.0 - btn_w - 10.0 - tx).max(60.0);
    let tf = font(Weight::SemiBold, 14.0);
    let shown = p.ellipsize(title, tf.clone(), title_max);
    p.label_at(Pos2::new(tx, r.top() + 14.0 + 9.0), Align2::LEFT_CENTER, &shown, tf, pal.text_primary);
    // Second line: pills + meta.
    let py = r.top() + 14.0 + 18.0 + 11.0;
    match &task {
        Some(t) => {
            let mut px = tx;
            let (tone, dot) = match t.status {
                TaskStatus::Running => (PillTone::Brand, true),
                TaskStatus::Pending => (PillTone::Warning, false),
                TaskStatus::Completed => (PillTone::Success, false),
                TaskStatus::Failed => (PillTone::Danger, false),
                _ => (PillTone::Neutral, false),
            };
            let pr = widgets::pill_at(ui, th, Pos2::new(px, py), Align2::LEFT_CENTER, t.status.label(), tone, None, dot, 11.5);
            px = pr.right() + 6.0;
            if t.status == TaskStatus::Completed {
                let v = t.effective_verdict();
                let tone = match v {
                    VerdictState::Verified => PillTone::Success,
                    VerdictState::Failed | VerdictState::Stale => PillTone::Danger,
                    _ => PillTone::Outline,
                };
                let vr = widgets::pill_at(ui, th, Pos2::new(px, py), Align2::LEFT_CENTER, v.label(), tone, None, false, 11.5);
                px = vr.right() + 8.0;
            }
            let meta = format!("{} · r{}", model_info(&t.model).name, t.revision);
            p.label_at(Pos2::new(px, py + 0.5), Align2::LEFT_CENTER, &meta, font(Weight::Regular, 11.5), pal.text_muted);
        }
        None => {
            p.label_at(Pos2::new(tx, py), Align2::LEFT_CENTER, "Task details are not available.", font(Weight::Regular, 12.0), pal.text_muted);
        }
    }
    // Open button.
    let br = Rect::from_min_size(Pos2::new(r.right() - 14.0 - btn_w, r.top() + 14.0), Vec2::new(btn_w, 32.0));
    if widgets::button_at(ui, th, br, BtnKind::Secondary, "Open task", None, Some(Icon::ArrowRight), BtnSize::Sm, false, format!("open-{}", task_id)).clicked() {
        c.push(Action::OpenTask(task_id.to_string()));
    }
    if resp.clicked() && !br.contains(ui.input(|i| i.pointer.interact_pos()).unwrap_or(Pos2::new(f32::NEG_INFINITY, f32::NEG_INFINITY))) {
        c.push(Action::OpenTask(task_id.to_string()));
    }
    if resp.hovered() {
        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
    }
    if running {
        let bar = Rect::from_min_size(Pos2::new(r.left() + 14.0, r.bottom() - 12.0), Vec2::new(col_w - 28.0, 3.0));
        widgets::progress_bar(ui, th, bar, 0.0, true, alpha(c.accent(), 0.8));
    }
    ui.add_space(12.0);
}
