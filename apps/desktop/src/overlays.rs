//! Overlay layer: dialogs, command palette, menus (dropdown + context),
//! toasts and tooltips. Drawn in a foreground area so they sit above every
//! view and receive pointer input first.

use egui::{Align2, Color32, CornerRadius, CursorIcon, Id, Key, Order, Pos2, Rect, Sense, Stroke, Ui, Vec2};

use crate::icons::{self, Icon};
use crate::markdown::plain_job;
use crate::model::*;
use crate::state::*;
use crate::theme::{with_alpha, alpha, font, mix, motion, mono, radius, Theme, Weight};
use crate::widgets::{self, BtnKind, BtnSize, Paint};

pub fn draw(ctx: &egui::Context, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    // Drop stale tooltips (widget gone or pointer moved away).
    if let Some(tp) = &st.tooltip {
        let pointer_ok = ctx.pointer_hover_pos().map(|p| tp.rect.expand(4.0).contains(p)).unwrap_or(false);
        if !pointer_ok {
            st.tooltip = None;
        }
    }
    // Menus never float over a modal.
    if st.menu.is_some() && (st.settings_tab.is_some() || st.dialog.is_some() || st.sheet != Sheet::None || st.palette.is_some()) {
        st.menu = None;
    }
    let tooltip_ready = st.tooltip.as_ref().map(|t| now - t.since >= 0.32).unwrap_or(false);
    let any = st.sheet != Sheet::None || st.settings_tab.is_some() || st.dialog.is_some() || st.palette.is_some() || st.menu.is_some() || !st.toasts.is_empty() || tooltip_ready;
    if !any {
        st.pause_toasts = false;
        return;
    }

    egui::Area::new(Id::new("mars.overlays")).order(Order::Foreground).fixed_pos(screen.min).show(ctx, |ui| {
        let p = ui.painter().clone();
        // Sheet (lowest modal)
        if st.sheet != Sheet::None {
            crate::views::sheets::draw_sheet(ui, st, th, acts, now, screen);
        }
        if st.settings_tab.is_some() {
            crate::views::settings::draw_modal(ui, st, th, acts, now, screen);
        }
        if st.dialog.is_some() {
            draw_dialog(ui, st, th, acts, now, screen);
        }
        // Toasts sit above dialogs.
        draw_toasts(ui, st, th, acts, now, screen);
        if st.menu.is_some() && !st.any_modal_open() {
            draw_menu(ui, st, th, acts, now, screen);
        }
        if st.palette.is_some() {
            draw_palette(ui, st, th, acts, now, screen);
        }
        if let Some(tp) = st.tooltip.clone() {
            if now - tp.since >= 0.32 {
                draw_tooltip(ui, th, &tp, screen);
            } else if st.palette.is_none() && !st.any_modal_open() {
                ui.ctx().request_repaint_after(std::time::Duration::from_millis(80));
            }
        }
        let _ = p;
    });
}

fn tone_colors(th: &Theme, tone: Tone) -> (Color32, Color32) {
    let p = &th.pal;
    match tone {
        Tone::Neutral => (p.neutral_bg, p.text_secondary),
        Tone::Brand => (p.clay_soft, if p.dark { p.clay } else { p.brand }),
        Tone::Danger => (p.danger_bg, p.danger),
        Tone::Warning => (p.warning_bg, p.warning),
        Tone::Success => (p.success_bg, p.success),
        Tone::Info => (p.info_bg, p.info),
    }
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

fn draw_dialog(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let Some(d) = st.dialog.clone() else { return };
    let pal = &th.pal;
    let t = (((now - d.opened_at) / 0.16) as f32).clamp(0.0, 1.0);
    let e = motion::ease_out_cubic(t);
    if t < 1.0 {
        ui.ctx().request_repaint();
    }
    let bg = ui.interact(screen, Id::new("ov.dialog.bg"), Sense::click());
    ui.painter().rect_filled(screen, 0.0, with_alpha(pal.backdrop, e));
    if bg.clicked() || bg.secondary_clicked() {
        acts.push(Action::DialogCancel);
        return;
    }
    let p = ui.painter().clone();
    let w = if d.field.is_some() { 468.0 } else { 444.0 };
    let pad = 24.0;
    let inner_w = w - pad * 2.0;
    let (tbg, tfg) = tone_colors(th, d.tone);

    // Pre-measure.
    let tf = font(Weight::SemiBold, 17.5);
    let title_g = p.layout(d.title.clone(), tf, pal.text_primary, inner_w - 54.0);
    let head_h = 42.0f32.max(title_g.size().y + 4.0);
    let body_g = p.layout_job(plain_job(&d.body, font(Weight::Regular, 13.5), pal.text_secondary, inner_w, 1.55, 13.5));
    let bullet_gs: Vec<_> = d.bullets.iter().map(|b| p.layout_job(plain_job(b, font(Weight::Regular, 13.0), pal.text_primary, inner_w - 24.0, 1.5, 13.0))).collect();
    let bullets_h: f32 = bullet_gs.iter().map(|g| g.size().y + 8.0).sum();
    let field_block = if d.field.is_some() { 26.0 + 38.0 + 22.0 } else { 0.0 };
    let detail_g = d.detail.as_ref().map(|det| p.layout_job(plain_job(det, mono(11.5), pal.text_secondary, inner_w - 24.0, 1.5, 11.5)));
    let detail_h = detail_g.as_ref().map(|g| g.size().y + 22.0).unwrap_or(0.0);
    let show_cancel = d.cancel_label != "Close" && !d.cancel_label.is_empty();
    let buttons_h = 34.0;
    let h = pad + head_h + 12.0 + body_g.size().y + (if d.bullets.is_empty() { 0.0 } else { 14.0 + bullets_h }) + (if d.detail.is_some() { 12.0 + detail_h } else { 0.0 }) + (if d.field.is_some() { 12.0 + field_block } else { 0.0 }) + 22.0 + buttons_h + pad;
    let rect = Rect::from_min_size(Pos2::new(screen.center().x - w * 0.5, screen.center().y - h * 0.5 + (1.0 - e) * 10.0), Vec2::new(w, h));

    widgets::elevated(ui, th, rect, radius::DIALOG, pal.bg_popover);
    // Block clicks on the panel.
    let _ = ui.interact(rect, Id::new("ov.dialog.panel"), Sense::click());

    // Icon badge + title.
    let badge = Pos2::new(rect.left() + pad + 21.0, rect.top() + pad + 21.0);
    p.circle_filled(badge, 21.0, tbg);
    icons::paint_at(ui, d.icon, badge, 19.0, tfg);
    p.galley(Pos2::new(rect.left() + pad + 54.0, rect.top() + pad + (head_h - title_g.size().y) * 0.5), title_g, pal.text_primary);

    let mut y = rect.top() + pad + head_h + 12.0;
    p.galley(Pos2::new(rect.left() + pad, y), body_g.clone(), pal.text_secondary);
    y += body_g.size().y;

    if !bullet_gs.is_empty() {
        y += 14.0;
        for g in &bullet_gs {
            icons::paint_at(ui, Icon::Check, Pos2::new(rect.left() + pad + 8.0, y + 9.0), 14.0, tfg);
            p.galley(Pos2::new(rect.left() + pad + 24.0, y), g.clone(), pal.text_primary);
            y += g.size().y + 8.0;
        }
        y -= 8.0;
    }
    if let Some(g) = &detail_g {
        y += 12.0;
        let dr = Rect::from_min_size(Pos2::new(rect.left() + pad, y), Vec2::new(inner_w, g.size().y + 22.0));
        p.rect_filled(dr, 8.0, pal.bg_input);
        p.rect_stroke(dr.shrink(0.5), CornerRadius::same(8), Stroke::new(1.0, pal.border), egui::StrokeKind::Inside);
        p.galley(Pos2::new(dr.left() + 12.0, dr.top() + 11.0), g.clone(), pal.text_secondary);
        y = dr.bottom();
    }

    // Editable field (rename, export path, API key).
    let mut enter_commit = false;
    if d.field.is_some() {
        y += 12.0;
        let field_label = d.field.as_ref().map(|f| f.label.clone()).unwrap_or_default();
        p.label_at(Pos2::new(rect.left() + pad, y + 8.0), Align2::LEFT_CENTER, &field_label, font(Weight::Medium, 12.5), pal.text_secondary);
        y += 26.0;
        let (value, placeholder, password, error, focused_after) = {
            let f = st.dialog.as_mut().and_then(|d| d.field.as_mut()).unwrap();
            (f.value.clone(), f.placeholder.clone(), f.password, f.error.clone(), f.hint.clone())
        };
        let _ = focused_after;
        let mut value_mut = value;
        let out = {
            let f = st.dialog.as_mut().and_then(|d| d.field.as_mut()).unwrap();
            let opts = widgets::FieldOpts::new("dialog-field", &placeholder).height(38.0).error(error.is_some()).password(password).fill(pal.bg_input);
            // Draw with the live value, then write it back.
            let mut tmp = std::mem::take(&mut f.value);
            let out = widgets::text_field_at(ui, th, Rect::from_min_size(Pos2::new(rect.left() + pad, y), Vec2::new(inner_w, 38.0)), &mut tmp, opts);
            f.value = tmp;
            out
        };
        value_mut.clear();
        if out.edit.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter)) {
            enter_commit = true;
        }
        y += 38.0 + 6.0;
        if let Some(err) = &error {
            icons::paint_at(ui, Icon::CircleAlert, Pos2::new(rect.left() + pad + 7.0, y + 8.0), 13.0, pal.danger);
            p.label_at(Pos2::new(rect.left() + pad + 20.0, y + 8.0), Align2::LEFT_CENTER, err, font(Weight::Regular, 12.0), pal.danger);
        } else {
            let hint = st.dialog.as_ref().and_then(|d| d.field.as_ref()).map(|f| f.hint.clone()).unwrap_or_default();
            let hg = p.layout_job(plain_job(&hint, font(Weight::Regular, 12.0), pal.text_muted, inner_w, 1.45, 12.0));
            p.galley(Pos2::new(rect.left() + pad, y), hg, pal.text_muted);
        }
    }

    // Buttons.
    let by = rect.bottom() - pad - buttons_h;
    let confirm_w = {
        let f = font(Weight::SemiBold, 13.5);
        (p.measure(&d.confirm_label, f).x + 40.0).max(96.0)
    };
    let confirm_rect = Rect::from_min_size(Pos2::new(rect.right() - pad - confirm_w, by), Vec2::new(confirm_w, buttons_h));
    let kind = if d.danger { BtnKind::Danger } else { BtnKind::Primary };
    let cresp = widgets::button_at(ui, th, confirm_rect, kind, &d.confirm_label, None, None, BtnSize::Md, false, "dlg-confirm");
    if show_cancel {
        let cw = {
            let f = font(Weight::Medium, 13.5);
            (p.measure(&d.cancel_label, f).x + 32.0).max(84.0)
        };
        let cancel_rect = Rect::from_min_size(Pos2::new(confirm_rect.left() - 10.0 - cw, by), Vec2::new(cw, buttons_h));
        let xr = widgets::button_at(ui, th, cancel_rect, BtnKind::Ghost, &d.cancel_label, None, None, BtnSize::Md, false, "dlg-cancel");
        if xr.clicked() {
            acts.push(Action::DialogCancel);
            return;
        }
    }
    if cresp.clicked() || enter_commit {
        acts.push(Action::DialogConfirm);
    }
}

// ---------------------------------------------------------------------------
// Command palette
// ---------------------------------------------------------------------------

struct PalItem {
    group: &'static str,
    label: String,
    hint: String,
    icon: Icon,
    action: Action,
}

fn palette_items(st: &AppState) -> Vec<PalItem> {
    let mut v = Vec::new();
    let mut push = |group: &'static str, label: &str, hint: &str, icon: Icon, action: Action| {
        v.push(PalItem { group, label: label.to_string(), hint: hint.to_string(), icon, action });
    };
    push("Actions", "New Outpost", "⌘N", Icon::Plus, Action::NewChat);
    push("Actions", "Open Bases", "", Icon::HardDrive, Action::OpenBases);
    push("Actions", "New agent task", "⇧⌘A", Icon::Bot, Action::NewAgentTask);
    push("Actions", "Open settings", "⌘,", Icon::Settings, Action::OpenSettings(SettingsTab::General));
    push("Actions", "Change appearance", "Theme, density, chat width", Icon::Palette, Action::OpenSettings(SettingsTab::Appearance));
    push("Actions", "Toggle light or dark", "⇧⌘L", if st.settings.theme == crate::theme::ThemePref::Dark { Icon::Sun } else { Icon::Moon }, Action::ToggleTheme);
    push("Actions", "Check for updates", "", Icon::CircleArrowUp, Action::OpenUpdate);
    push("Actions", "Keyboard shortcuts", "⌘/", Icon::Keyboard, Action::OpenShortcuts);
    push("Actions", "Send a test notification", "", Icon::Bell, Action::SendTestNotification);
    push("Actions", "Export my data", "", Icon::Download, Action::ExportData);
    push("Actions", "Reset settings…", "", Icon::RotateCcw, Action::AskResetSettings);
    push("Actions", "Run onboarding again", "", Icon::Rocket, Action::OpenOnboarding);
    push("Actions", "Set up workbench components", "", Icon::Package, Action::OpenSetup);
    for ch in &st.chats {
        push("Outposts", &ch.title, if ch.starred { "Starred Outpost" } else { "Outpost" }, Icon::MessagesSquare, Action::OpenChat(ch.id.clone()));
        push("Outposts", &format!("Mission Map · {}", ch.title), "Map", Icon::Route, Action::OpenMissionMap(ch.id.clone()));
    }
    for t in &st.tasks {
        let hint = match t.status {
            TaskStatus::Running => "Running",
            TaskStatus::Pending => "Needs you",
            TaskStatus::Completed => t.effective_verdict().label(),
            _ => t.status.label(),
        };
        push("Tasks", &t.title, hint, Icon::Bot, Action::OpenTask(t.id.clone()));
    }
    for a in &st.artifacts {
        push("Artifacts", &a.title, &a.lang, Icon::FileText, Action::OpenArtifact(a.id.clone(), a.chat_id.clone()));
    }
    for tab in SettingsTab::ALL {
        push("Settings", tab.label(), "Open setting", tab.icon(), Action::OpenSettings(tab));
    }
    for ext in &st.extensions {
        push("Extensions", &ext.name, if ext.installed { "Installed" } else { ext.kind.plural() }, Icon::Blocks, Action::GoCustomize(ext.kind));
    }
    for ch in &st.team {
        if ch.is_dm {
            let name = ch.member_ids.iter().filter_map(|m| st.member(m)).map(|m| m.name.clone()).collect::<Vec<_>>().join(", ");
            push("Team", &name, "Direct message", Icon::AtSign, Action::SetTeamChannel(ch.id.clone()));
        } else {
            push("Team", &format!("# {}", ch.name), "Channel", Icon::Hash, Action::SetTeamChannel(ch.id.clone()));
        }
    }
    v
}

fn draw_palette(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let Some(mut pal_state) = st.palette.clone() else { return };
    let pal = &th.pal;
    let t = (((now - pal_state.opened_at) / 0.16) as f32).clamp(0.0, 1.0);
    let e = motion::ease_out_cubic(t);
    if t < 1.0 {
        ui.ctx().request_repaint();
    }
    // Scrim + click outside.
    let bg = ui.interact(screen, Id::new("ov.palette.bg"), Sense::click());
    ui.painter().rect_filled(screen, 0.0, with_alpha(pal.backdrop, 0.62 * e));
    if bg.clicked() || bg.secondary_clicked() {
        acts.push(Action::CloseOverlay);
        return;
    }
    let p = ui.painter().clone();
    let all = palette_items(st);
    let query = pal_state.query.trim().to_lowercase();
    let tokens: Vec<&str> = query.split_whitespace().collect();
    let mut items: Vec<PalItem> = Vec::new();
    for it in all {
        if tokens.is_empty() {
            if it.group == "Actions" && items.len() < 8 {
                items.push(it);
            }
            continue;
        }
        let hay = format!("{} {} {}", it.label, it.group, it.hint).to_lowercase();
        if tokens.iter().all(|tok| hay.contains(tok)) {
            items.push(it);
        }
        if items.len() >= 10 {
            break;
        }
    }
    let sel = pal_state.selected.min(items.len().saturating_sub(1));

    // Keyboard: arrows + enter (Esc is handled by global shortcuts).
    let mut activate: Option<usize> = None;
    if !items.is_empty() {
        ui.input_mut(|i| {
            if i.consume_key(egui::Modifiers::NONE, Key::ArrowDown) {
                st.palette.as_mut().unwrap().selected = (sel + 1) % items.len();
            }
            if i.consume_key(egui::Modifiers::NONE, Key::ArrowUp) {
                st.palette.as_mut().unwrap().selected = if sel == 0 { items.len() - 1 } else { sel - 1 };
            }
            if i.consume_key(egui::Modifiers::NONE, Key::Enter) {
                activate = Some(sel);
            }
        });
    }
    pal_state.selected = st.palette.as_ref().map(|p| p.selected).unwrap_or(0);
    let sel = pal_state.selected.min(items.len().saturating_sub(1));

    // Geometry.
    let w = 600.0f32.min(screen.width() - 32.0);
    let input_h = 54.0;
    let footer_h = 36.0;
    let mut groups: Vec<(&'static str, Vec<usize>)> = Vec::new();
    for (i, it) in items.iter().enumerate() {
        if let Some(last) = groups.last_mut() {
            if last.0 == it.group {
                last.1.push(i);
                continue;
            }
        }
        groups.push((it.group, vec![i]));
    }
    let list_h: f32 = if items.is_empty() { 112.0 } else { groups.iter().map(|(_, idxs)| 28.0 + idxs.len() as f32 * 42.0).sum() };
    let h = input_h + list_h + 8.0 + footer_h;
    let rect = Rect::from_min_size(Pos2::new(screen.center().x - w * 0.5, screen.top() + 88.0 + (1.0 - e) * 8.0), Vec2::new(w, h));
    widgets::elevated(ui, th, rect, 14, pal.bg_popover);
    let _ = ui.interact(rect, Id::new("ov.palette.panel"), Sense::click());
    p.hairline(rect, 14, pal.border_strong);

    // Search input.
    let input_id = Id::new("palette-input");
    let focus_key = Id::new("mars.palette.focus_for");
    let focused_for = ui.data(|d| d.get_temp::<f64>(focus_key));
    if focused_for != Some(pal_state.opened_at) {
        ui.memory_mut(|m| m.request_focus(input_id));
        ui.data_mut(|d| d.insert_temp(focus_key, pal_state.opened_at));
    }
    icons::paint_at(ui, Icon::Search, Pos2::new(rect.left() + 22.0, rect.top() + 28.0), 19.0, pal.text_muted);
    let edit_rect = Rect::from_min_size(Pos2::new(rect.left() + 46.0, rect.top() + 14.0), Vec2::new(w - 100.0, 26.0));
    {
        let edit = egui::TextEdit::singleline(&mut pal_state.query)
            .id(input_id)
            .frame(egui::Frame::NONE)
            .font(font(Weight::Regular, 15.5))
            .text_color(pal.text_primary)
            .desired_width(edit_rect.width())
            .margin(egui::Margin::symmetric(0, 0))
            .hint_text(egui::RichText::new("Search Outposts, tasks, artifacts, settings…").font(font(Weight::Regular, 15.5)).color(pal.text_placeholder));
        let resp = ui.put(edit_rect, edit);
        let _ = resp;
    }
    // Write the query back before any layout that depends on it (next frame).
    let query_changed = st.palette.as_ref().map(|p| p.query != pal_state.query).unwrap_or(false);
    if query_changed {
        if let Some(ps) = st.palette.as_mut() {
            ps.query = pal_state.query.clone();
            ps.selected = 0;
        }
    }
    // Clear button when there is text.
    if !pal_state.query.is_empty() {
        let cr = Rect::from_center_size(Pos2::new(rect.right() - 24.0, rect.top() + 27.0), Vec2::splat(24.0));
        let resp = ui.interact(cr, Id::new("ov.palette.clear"), Sense::click());
        let hv = ui.ctx().animate_bool_with_time(Id::new("ov.palette.clear.h"), resp.hovered(), 0.1);
        p.circle_filled(cr.center(), 10.0, with_alpha(pal.bg_hover, hv));
        icons::paint_at(ui, Icon::X, cr.center(), 13.0, mix(pal.text_muted, pal.text_primary, hv));
        if resp.clicked() {
            if let Some(ps) = st.palette.as_mut() {
                ps.query.clear();
                ps.selected = 0;
            }
            ui.memory_mut(|m| m.request_focus(input_id));
        }
    }
    let header_id = Id::new("ov.palette.sep");
    let _ = header_id;
    p.hline(rect.left()..=rect.right(), rect.top() + input_h, Stroke::new(1.0, pal.divider));

    // Results.
    let mut y = rect.top() + input_h + 8.0;
    if items.is_empty() {
        let cx = rect.center().x;
        icons::paint_at(ui, Icon::Search, Pos2::new(cx, y + 26.0), 22.0, pal.text_muted);
        p.label_at(Pos2::new(cx, y + 54.0), Align2::CENTER_CENTER, &format!("No matches for “{}”", pal_state.query.trim()), font(Weight::Medium, 13.5), pal.text_primary);
        p.label_at(Pos2::new(cx, y + 74.0), Align2::CENTER_CENTER, "Try a chat title, a task, an artifact or a setting.", font(Weight::Regular, 12.5), pal.text_muted);
    } else {
        for (_, idxs) in &groups {
            p.label_at(Pos2::new(rect.left() + 18.0, y + 13.0), Align2::LEFT_CENTER, items[idxs[0]].group, font(Weight::Medium, 11.0), pal.text_muted);
            y += 28.0;
            for &i in idxs {
                let it = &items[i];
                let row = Rect::from_min_size(Pos2::new(rect.left() + 8.0, y), Vec2::new(w - 16.0, 40.0));
                let rid = Id::new(("ov.palette.row", i));
                let resp = ui.interact(row, rid, Sense::click());
                let hv = ui.ctx().animate_bool_with_time(rid.with("h"), resp.hovered(), 0.08);
                let selected = i == sel;
                if selected {
                    p.rect_filled(row, 9.0, mix(pal.bg_selected, pal.clay, 0.10));
                } else if hv > 0.0 {
                    p.rect_filled(row, 9.0, with_alpha(pal.bg_hover, hv));
                }
                if selected {
                    // Focus bar
                    p.rect_filled(Rect::from_min_size(Pos2::new(row.left() + 1.0, row.top() + 9.0), Vec2::new(3.0, 22.0)), 2.0, th.pal.clay);
                }
                let ic = if selected { if pal.dark { pal.clay } else { pal.brand } } else { pal.text_secondary };
                icons::paint_at(ui, it.icon, Pos2::new(row.left() + 24.0, row.center().y), 17.0, ic);
                let lf = font(if selected { Weight::Medium } else { Weight::Regular }, 14.0);
                let hint_w = if it.hint.is_empty() { 0.0 } else { p.measure(&it.hint, font(Weight::Regular, 12.0)).x + 18.0 };
                let label_max = row.width() - 46.0 - hint_w - 14.0;
                let shown = p.ellipsize(&it.label, lf.clone(), label_max);
                p.label_at(Pos2::new(row.left() + 46.0, row.center().y), Align2::LEFT_CENTER, &shown, lf, pal.text_primary);
                if !it.hint.is_empty() {
                    p.label_at(Pos2::new(row.right() - 14.0, row.center().y), Align2::RIGHT_CENTER, &it.hint, font(Weight::Regular, 12.0), pal.text_muted);
                }
                if resp.hovered() {
                    ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                    if st.palette.as_ref().map(|p| p.selected != i).unwrap_or(false) {
                        if let Some(ps) = st.palette.as_mut() {
                            ps.selected = i;
                        }
                    }
                }
                if resp.clicked() {
                    activate = Some(i);
                }
                y += 42.0;
            }
            y += 6.0;
        }
    }

    // Footer.
    let fy = rect.bottom() - footer_h;
    p.hline(rect.left()..=rect.right(), fy, Stroke::new(1.0, pal.divider));
    let mut fx = rect.left() + 16.0;
    for (key, label) in [("↑", ""), ("↓", "navigate"), ("↵", "open"), ("esc", "close")] {
        if key == "↓" {
            // draw the first two keys side by side
        }
        let _ = label;
        let _ = &mut fx;
    }
    // Compact hint cluster: [↑][↓] navigate  [↵] open  [esc] close
    let cy = fy + footer_h * 0.5;
    let mut x = rect.left() + 14.0;
    for k in ["↑", "↓"] {
        let kw = widgets::kbd_width(ui, k);
        widgets::kbd_at(ui, th, Pos2::new(x + kw * 0.5, cy), Align2::CENTER_CENTER, k, false);
        x += kw + 3.0;
    }
    let t1 = p.label_at(Pos2::new(x + 2.0, cy), Align2::LEFT_CENTER, "navigate", font(Weight::Regular, 11.5), pal.text_muted);
    x = t1.right() + 12.0;
    let kw = widgets::kbd_width(ui, "↵");
    widgets::kbd_at(ui, th, Pos2::new(x + kw * 0.5, cy), Align2::CENTER_CENTER, "↵", false);
    x += kw + 5.0;
    let t2 = p.label_at(Pos2::new(x, cy), Align2::LEFT_CENTER, "open", font(Weight::Regular, 11.5), pal.text_muted);
    x = t2.right() + 12.0;
    let kw = widgets::kbd_width(ui, "esc");
    widgets::kbd_at(ui, th, Pos2::new(x + kw * 0.5, cy), Align2::CENTER_CENTER, "esc", false);
    x += kw + 5.0;
    p.label_at(Pos2::new(x, cy), Align2::LEFT_CENTER, "close", font(Weight::Regular, 11.5), pal.text_muted);
    p.label_at(Pos2::new(rect.right() - 14.0, cy), Align2::RIGHT_CENTER, "MARS command", font(Weight::Medium, 11.0), pal.text_placeholder);

    if let Some(i) = activate {
        if let Some(it) = items.get(i) {
            let action = it.action.clone();
            st.palette = None;
            acts.push(action);
        }
    }
}

// ---------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum MKind {
    Header,
    Sep,
    Row,
}

struct MGeom {
    kind: MKind,
    h: f32,
    w_need: f32,
}

fn menu_geom(ui: &Ui, items: &[MenuItem], min_w: f32) -> (f32, f32, bool, f32, Vec<MGeom>) {
    let p = ui.painter();
    let lf = font(Weight::Medium, 13.5);
    let df = font(Weight::Regular, 11.5);
    let sf = font(Weight::Regular, 11.5);
    let has_icons = items.iter().any(|it| !matches!(it.label.as_str(), "" ) || it.icon.is_some() || it.checked.is_some() || !it.submenu.is_empty());
    let icon_col = if has_icons { 26.0 } else { 0.0 };
    let mut shortcut_w = 0.0f32;
    for it in items {
        if let Some(s) = &it.shortcut {
            shortcut_w = shortcut_w.max(p.measure(s, sf.clone()).x);
        }
    }
    let mut rows = Vec::with_capacity(items.len());
    let mut total_h = 12.0f32;
    let mut w = min_w;
    for it in items {
        if it.header {
            let tw = p.measure(&it.label, font(Weight::SemiBold, 11.0)).x;
            rows.push(MGeom { kind: MKind::Header, h: 26.0, w_need: tw + icon_col + 30.0 });
            total_h += 26.0;
        } else if it.action.is_none() && it.label.is_empty() {
            rows.push(MGeom { kind: MKind::Sep, h: 9.0, w_need: 0.0 });
            total_h += 9.0;
        } else {
            let lw = p.measure(&it.label, lf.clone()).x;
            let dw = it.desc.as_ref().map(|d| p.measure(d, df.clone()).x).unwrap_or(0.0);
            let mut need = icon_col + lw.max(dw) + 30.0;
            if it.shortcut.is_some() {
                need += shortcut_w + 26.0;
            }
            if !it.submenu.is_empty() && it.checked.is_none() {
                need += 22.0;
            }
            if it.checked.is_some() {
                need += 24.0;
            }
            let h = if it.desc.is_some() { 46.0 } else { 30.0 };
            rows.push(MGeom { kind: MKind::Row, h, w_need: need });
            total_h += h;
        }
    }
    for r in &rows {
        w = w.max(r.w_need);
    }
    w = w.min(380.0);
    (w, total_h, has_icons, shortcut_w, rows)
}

fn draw_menu(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let Some(mut menu) = st.menu.clone() else { return };
    let pal = &th.pal;
    let p = ui.painter().clone();
    let t = (((now - menu.opened_at) / 0.12) as f32).clamp(0.0, 1.0);
    let e = motion::ease_swift(t);
    if t < 1.0 {
        ui.ctx().request_repaint();
    }

    // Keyboard navigation.
    let enabled: Vec<usize> = menu.items.iter().enumerate().filter(|(_, it)| !it.header && !it.disabled && it.action.is_some() || !it.submenu.is_empty()).map(|(i, _)| i).collect();
    let mut activate_idx: Option<usize> = None;
    ui.input_mut(|i| {
        if i.consume_key(egui::Modifiers::NONE, Key::ArrowDown) {
            let next = match menu.focus.and_then(|f| enabled.iter().position(|&x| x == f)) {
                Some(pos) => enabled[(pos + 1) % enabled.len().max(1)],
                None => enabled.first().copied().unwrap_or(0),
            };
            menu.focus = Some(next);
            menu.sub_open = None;
        }
        if i.consume_key(egui::Modifiers::NONE, Key::ArrowUp) {
            let prev = match menu.focus.and_then(|f| enabled.iter().position(|&x| x == f)) {
                Some(pos) => enabled[(pos + enabled.len().saturating_sub(1)) % enabled.len().max(1)],
                None => enabled.last().copied().unwrap_or(0),
            };
            menu.focus = Some(prev);
            menu.sub_open = None;
        }
        if i.consume_key(egui::Modifiers::NONE, Key::Enter) {
            if let Some(f) = menu.focus {
                activate_idx = Some(f);
            }
        }
    });

    // Click-away catcher.
    let bg = ui.interact(screen, Id::new("ov.menu.catch"), Sense::click());
    let bg_hit = bg.clicked() || bg.secondary_clicked();
    // Keep the scrim invisible: menus never dim the app.

    let (w, h, has_icons, shortcut_w, rows) = menu_geom(ui, &menu.items, menu.min_width);
    let x = menu.anchor.x.clamp(screen.left() + 8.0, (screen.right() - 8.0 - w).max(screen.left() + 8.0));
    let below = menu.anchor.y + h <= screen.bottom() - 8.0;
    let y = if below { menu.anchor.y } else { (menu.anchor.y - h).max(screen.top() + 8.0) };
    let dy = (1.0 - e) * if below { -4.0 } else { 4.0 };
    let rect = Rect::from_min_size(Pos2::new(x, y + dy), Vec2::new(w, h));

    // Shadow + panel.
    p.soft_shadow(rect, 10, 26.0, 8.0, pal.shadow);
    p.soft_shadow(rect, 10, 8.0, 2.0, alpha(Color32::BLACK, if pal.dark { 90.0 } else { 22.0 }));
    p.rect_filled(rect, 10.0, pal.bg_popover);
    p.hairline(rect, 10, pal.border_strong);
    let _ = ui.interact(rect, Id::new(("ov.menu.panel", menu.id.as_str())), Sense::click());

    let row_rects = draw_menu_items(ui, th, &menu.items, rect, &rows, has_icons, shortcut_w, menu.focus, menu.sub_open, Some(&menu.id), acts, &mut activate_idx, false);
    let mut new_focus = menu.focus;
    let mut new_sub = menu.sub_open;
    let pointer = ui.input(|i| i.pointer.hover_pos());

    // Hover handling on the top-level rows.
    for (i, rr) in row_rects.iter().enumerate() {
        let it = &menu.items[i];
        if it.header || it.disabled || (it.action.is_none() && it.label.is_empty()) {
            continue;
        }
        if rr.is_pointer_over(pointer) {
            new_focus = Some(i);
            if !it.submenu.is_empty() {
                new_sub = Some(i);
            } else if new_sub.map(|s| menu.items.get(s).map(|x| !x.submenu.is_empty()).unwrap_or(false)).unwrap_or(false) {
                new_sub = None;
            }
        }
    }
    // Click handling on top-level rows.
    for (i, rr) in row_rects.iter().enumerate() {
        let it = &menu.items[i];
        if it.header || (it.action.is_none() && it.label.is_empty()) {
            continue;
        }
        if rr.clicked && !it.disabled {
            if it.submenu.is_empty() {
                st.menu = None;
                if let Some(a) = it.action.clone() {
                    acts.push(a);
                }
                return;
            } else {
                new_sub = Some(i);
            }
        }
    }

    // Submenu.
    let mut sub_rect: Option<Rect> = None;
    if let Some(si) = new_sub {
        if let Some(parent) = menu.items.get(si) {
            if !parent.submenu.is_empty() && row_rects.get(si).map(|r| r.rect).is_some() {
                let prow = row_rects[si].rect;
                let (sw, sh, s_icons, s_sw, s_rows) = menu_geom(ui, &parent.submenu, 188.0);
                let sx = if rect.right() + 4.0 + sw <= screen.right() - 8.0 { rect.right() + 4.0 } else { (rect.left() - 4.0 - sw).max(screen.left() + 8.0) };
                let sy = (prow.top() - 6.0).min(screen.bottom() - 8.0 - sh).max(screen.top() + 8.0);
                let sr = Rect::from_min_size(Pos2::new(sx, sy), Vec2::new(sw, sh));
                p.soft_shadow(sr, 10, 24.0, 8.0, pal.shadow);
                p.soft_shadow(sr, 10, 8.0, 2.0, alpha(Color32::BLACK, if pal.dark { 90.0 } else { 22.0 }));
                p.rect_filled(sr, 10.0, pal.bg_popover);
                p.hairline(sr, 10, pal.border_strong);
                let _ = ui.interact(sr, Id::new(("ov.sub.panel", menu.id.as_str())), Sense::click());
                let mut sub_activate: Option<usize> = None;
                // Highlight: first submenu item gets keyboard focus only if parent was activated by keyboard.
                let mut sub_focus: Option<usize> = None;
                if menu.sub_open == Some(si) && menu.focus == Some(si) {
                    sub_focus = None;
                }
                let sub_rows = draw_menu_items(ui, th, &parent.submenu, sr, &s_rows, s_icons, s_sw, sub_focus, None, Some(&format!("{}:sub", menu.id)), acts, &mut sub_activate, true);
                for (j, rr) in sub_rows.iter().enumerate() {
                    let it = &parent.submenu[j];
                    if rr.clicked && !it.disabled && it.action.is_some() {
                        st.menu = None;
                        if let Some(a) = it.action.clone() {
                            acts.push(a);
                        }
                        return;
                    }
                }
                sub_rect = Some(sr);
            }
        }
    }

    // Close popup layers when the pointer leaves both panels (mouse users).
    if let Some(pp) = pointer {
        let in_parent = rect.contains(pp);
        let in_sub = sub_rect.map(|r| r.contains(pp)).unwrap_or(false);
        if !in_parent && !in_sub {
            new_sub = None;
        }
    }

    // Apply keyboard activation.
    if let Some(i) = activate_idx {
        if let Some(it) = menu.items.get(i) {
            if !it.disabled {
                if !it.submenu.is_empty() {
                    new_sub = Some(i);
                } else if let Some(a) = it.action.clone() {
                    st.menu = None;
                    acts.push(a);
                    return;
                }
            }
        }
    }

    if bg_hit {
        st.menu = None;
        return;
    }
    if let Some(m) = st.menu.as_mut() {
        m.focus = new_focus;
        m.sub_open = new_sub;
        m.anchor = menu_anchor_clamp(m.anchor, screen);
    }
}

fn menu_anchor_clamp(a: Pos2, _screen: Rect) -> Pos2 {
    a
}

fn draw_menu_items(ui: &mut Ui, th: &Theme, items: &[MenuItem], rect: Rect, rows: &[MGeom], has_icons: bool, shortcut_w: f32, focus: Option<usize>, sub_open: Option<usize>, id_prefix: Option<&str>, _acts: &mut Vec<Action>, _activate: &mut Option<usize>, _is_sub: bool) -> Vec<RowHit> {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let icon_col = if has_icons { 26.0 } else { 0.0 };
    let mut y = rect.top() + 6.0;
    let mut out = Vec::with_capacity(items.len());
    let lf = font(Weight::Medium, 13.5);

    for (i, (it, g)) in items.iter().zip(rows.iter()).enumerate() {
        match g.kind {
            MKind::Sep => {
                p.hline(rect.left() + 6.0..=rect.right() - 6.0, y + 4.5, Stroke::new(1.0, pal.divider));
                out.push(RowHit { rect: Rect::from_min_size(Pos2::new(rect.left(), y), Vec2::new(rect.width(), g.h)), clicked: false });
                y += g.h;
            }
            MKind::Header => {
                let label = p.ellipsize(&it.label, font(Weight::SemiBold, 11.0), rect.width() - 24.0);
                p.label_at(Pos2::new(rect.left() + 12.0, y + 14.0), Align2::LEFT_CENTER, &label, font(Weight::SemiBold, 11.0), pal.text_muted);
                out.push(RowHit { rect: Rect::from_min_size(Pos2::new(rect.left(), y), Vec2::new(rect.width(), g.h)), clicked: false });
                y += g.h;
            }
            MKind::Row => {
                let row = Rect::from_min_size(Pos2::new(rect.left() + 6.0, y), Vec2::new(rect.width() - 12.0, g.h));
                let rid = Id::new(("ov.mi", id_prefix.unwrap_or("m"), i));
                let resp = ui.interact(row, rid, if it.disabled { Sense::hover() } else { Sense::click() });
                let is_focus = focus == Some(i);
                let is_subs = sub_open == Some(i) && !it.submenu.is_empty();
                let hv = ui.ctx().animate_bool_with_time(rid.with("h"), resp.hovered() || is_focus || is_subs, 0.08);
                if hv > 0.0 && !it.disabled {
                    let bg = if it.danger { mix(pal.bg_hover, pal.danger_bg, 0.7) } else { with_alpha(pal.bg_hover, hv) };
                    p.rect_filled(row, 6.0, bg);
                }
                let fg = if it.disabled {
                    pal.text_disabled
                } else if it.danger {
                    pal.danger
                } else {
                    pal.text_primary
                };
                let ic_fg = if it.disabled {
                    pal.text_disabled
                } else if it.danger {
                    pal.danger
                } else {
                    mix(pal.text_secondary, pal.text_primary, hv)
                };
                let tx = row.left() + 6.0 + icon_col;
                if let Some(ic) = it.icon {
                    let cx = if has_icons { row.left() + 6.0 + 9.0 } else { row.left() + 6.0 };
                    icons::paint_at(ui, ic, Pos2::new(cx, row.center().y), 16.0, ic_fg);
                }
                let right_reserve = 10.0 + if it.shortcut.is_some() && it.checked.is_none() { shortcut_w + 16.0 } else { 0.0 } + if it.checked.is_some() { 22.0 } else { 0.0 } + if !it.submenu.is_empty() && it.checked.is_none() { 20.0 } else { 0.0 };
                let label_max = (row.right() - right_reserve - tx).max(20.0);
                let label = p.ellipsize(&it.label, lf.clone(), label_max);
                if let Some(desc) = &it.desc {
                    p.label_at(Pos2::new(tx, row.top() + 15.0), Align2::LEFT_CENTER, &label, lf.clone(), fg);
                    let df = font(Weight::Regular, 11.5);
                    let dmax = (row.right() - right_reserve - tx).max(20.0);
                    let ds = p.ellipsize(desc, df.clone(), dmax);
                    p.label_at(Pos2::new(tx, row.top() + 32.0), Align2::LEFT_CENTER, &ds, df, pal.text_muted);
                } else {
                    p.label_at(Pos2::new(tx, row.center().y), Align2::LEFT_CENTER, &label, lf.clone(), fg);
                }
                // Right side: checked state, shortcut, submenu chevron.
                let mut rx = row.right() - 10.0;
                if let Some(checked) = it.checked {
                    if checked {
                        icons::paint_at(ui, Icon::Check, Pos2::new(rx - 7.5, row.center().y), 15.0, if pal.dark { pal.clay } else { pal.brand });
                    }
                    rx -= 22.0;
                } else if !it.submenu.is_empty() {
                    icons::paint_at(ui, Icon::ChevronRight, Pos2::new(rx - 7.0, row.center().y), 15.0, ic_fg);
                    rx -= 20.0;
                }
                if let Some(s) = &it.shortcut {
                    p.label_at(Pos2::new(rx, row.center().y), Align2::RIGHT_CENTER, s, font(Weight::Regular, 11.5), pal.text_muted);
                }
                if resp.hovered() && !it.disabled {
                    ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                }
                out.push(RowHit { rect: row, clicked: resp.clicked() });
                y += g.h;
            }
        }
    }
    out
}

struct RowHit {
    rect: Rect,
    clicked: bool,
}

trait PointerOver {
    fn is_pointer_over(&self, pointer: Option<Pos2>) -> bool;
}
impl PointerOver for RowHit {
    fn is_pointer_over(&self, pointer: Option<Pos2>) -> bool {
        pointer.map(|p| self.rect.contains(p)).unwrap_or(false)
    }
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

fn draw_toasts(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let list: Vec<Toast> = st.toasts.clone();
    if list.is_empty() {
        st.pause_toasts = false;
        return;
    }
    let w = 352.0f32.min(screen.width() - 32.0);
    let pad = 12.0;
    let icon_d = 24.0;
    let content_x = pad + icon_d + 10.0;
    let close_w = 22.0;
    let text_w = w - content_x - pad - close_w;
    let pointer = ui.input(|i| i.pointer.hover_pos());

    // Measure heights (oldest first for stacking; draw newest at the bottom).
    struct Measured {
        toast: Toast,
        title_g: std::sync::Arc<egui::Galley>,
        body_g: std::sync::Arc<egui::Galley>,
        h: f32,
    }
    let mut measured: Vec<Measured> = Vec::new();
    for t in list.iter() {
        let title_g = p.layout(t.title.clone(), font(Weight::SemiBold, 13.5), pal.text_primary, text_w);
        let body_g = p.layout_job(plain_job(&t.body, font(Weight::Regular, 12.5), pal.text_secondary, text_w, 1.45, 12.5));
        let action_h = if t.action.is_some() { 8.0 + 24.0 } else { 0.0 };
        let h = pad + title_g.size().y + 2.0 + body_g.size().y + action_h + pad + 2.0;
        measured.push(Measured { toast: t.clone(), title_g, body_g, h });
    }
    // Newest at the bottom: place from the end of the list upwards.
    let mut bottom = screen.bottom() - 16.0;
    let mut over_any = false;
    let mut animating = false;
    for m in measured.iter().rev() {
        let t = &m.toast;
        let h = m.h;
        let mut dx = 0.0f32;
        let born = (((now - t.created) / 0.24) as f32).clamp(0.0, 1.0);
        if born < 1.0 {
            dx += (1.0 - motion::ease_out_cubic(born)) * 40.0;
            animating = true;
        }
        if let Some(ls) = t.leaving_since {
            let k = (((now - ls) / 0.18) as f32).clamp(0.0, 1.0);
            dx += motion::ease_in_cubic(k) * 44.0;
            animating = true;
        }
        let rect = Rect::from_min_size(Pos2::new(screen.right() - 16.0 - w + dx, bottom - h), Vec2::new(w, h));
        if let Some(pp) = pointer {
            if rect.contains(pp) {
                over_any = true;
            }
        }
        // Panel.
        p.soft_shadow(rect, 12, 22.0, 8.0, pal.shadow);
        p.soft_shadow(rect, 12, 6.0, 2.0, alpha(Color32::BLACK, if pal.dark { 80.0 } else { 20.0 }));
        p.rect_filled(rect, 12.0, pal.bg_popover);
        p.hairline(rect, 12, pal.border_strong);
        let _ = ui.interact(rect, Id::new(("ov.toast.block", t.id)), Sense::click());
        // Tone.
        let (bg, fg, icon) = match t.kind {
            ToastKind::Info => (pal.info_bg, pal.info, Icon::Info),
            ToastKind::Success => (pal.success_bg, pal.success, Icon::Check),
            ToastKind::Warning => (pal.warning_bg, pal.warning, Icon::TriangleAlert),
            ToastKind::Error => (pal.danger_bg, pal.danger, Icon::CircleAlert),
        };
        let ic_c = Pos2::new(rect.left() + pad + icon_d * 0.5, rect.top() + pad + 11.0);
        p.circle_filled(ic_c, icon_d * 0.5, bg);
        icons::paint_at(ui, icon, ic_c, 14.0, fg);
        // Text.
        let tx = rect.left() + content_x;
        let mut ty = rect.top() + pad;
        p.galley(Pos2::new(tx, ty), m.title_g.clone(), pal.text_primary);
        ty += m.title_g.size().y + 2.0;
        p.galley(Pos2::new(tx, ty), m.body_g.clone(), pal.text_secondary);
        ty += m.body_g.size().y;
        // Close.
        let cr = Rect::from_center_size(Pos2::new(rect.right() - 8.0 - 11.0, rect.top() + 8.0 + 11.0), Vec2::splat(24.0));
        let cid = Id::new(("ov.toast.close", t.id));
        let cresp = ui.interact(cr, cid, Sense::click());
        let chv = ui.ctx().animate_bool_with_time(cid.with("h"), cresp.hovered(), 0.1);
        p.rect_filled(cr, 6.0, with_alpha(pal.bg_hover, chv));
        icons::paint_at(ui, Icon::X, cr.center(), 14.0, mix(pal.text_muted, pal.text_primary, chv));
        if cresp.clicked() {
            acts.push(Action::DismissToast(t.id));
        }
        // Action link.
        if let Some((label, _)) = &t.action {
            let af = font(Weight::SemiBold, 12.5);
            let aw = p.measure(label, af.clone()).x;
            let ar = Rect::from_min_size(Pos2::new(tx, ty + 8.0), Vec2::new(aw + 8.0, 24.0));
            let aid = Id::new(("ov.toast.action", t.id));
            let aresp = ui.interact(ar, aid, Sense::click());
            let ahv = ui.ctx().animate_bool_with_time(aid.with("h"), aresp.hovered(), 0.1);
            let accent = if pal.dark { pal.clay } else { pal.brand };
            let col = mix(accent, pal.text_primary, ahv * 0.5);
            p.label_at(Pos2::new(ar.left() + 4.0, ar.center().y), Align2::LEFT_CENTER, label, af, col);
            if ahv > 0.4 {
                p.line_segment([Pos2::new(ar.left() + 4.0, ar.center().y + 9.0), Pos2::new(ar.left() + 4.0 + aw, ar.center().y + 9.0)], Stroke::new(1.0, alpha(col, ahv)));
            }
            if aresp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if aresp.clicked() {
                acts.push(Action::ToastAction(t.id));
            }
        }
        // Timer bar.
        if t.duration > 0.0 {
            let bw = w - pad * 2.0;
            let bx = rect.left() + pad;
            let by = rect.bottom() - 6.0;
            p.rect_filled(Rect::from_min_size(Pos2::new(bx, by), Vec2::new(bw, 2.5)), radius::PILL, alpha(pal.border_strong, 0.55));
            let frac = (t.remaining / t.duration).clamp(0.0, 1.0);
            if frac > 0.0 {
                p.rect_filled(Rect::from_min_size(Pos2::new(bx, by), Vec2::new((bw * frac).max(2.5), 2.5)), radius::PILL, mix(fg, pal.text_muted, 0.25));
            }
        }
        bottom -= h + 8.0;
    }
    st.pause_toasts = over_any;
    if animating || over_any {
        ui.ctx().request_repaint_after(std::time::Duration::from_millis(16));
    }
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------

fn draw_tooltip(ui: &mut Ui, th: &Theme, tp: &TooltipState, screen: Rect) {
    let pal = &th.pal;
    let p = ui.painter().clone();
    let f = font(Weight::Regular, 12.0);
    let tw = p.measure(&tp.text, f.clone()).x;
    let kbd_w = tp.shortcut.as_ref().map(|s| widgets::kbd_width(ui, s) + 8.0).unwrap_or(0.0);
    let w = 16.0 + tw + kbd_w;
    let h = 26.0;
    let x = (tp.rect.center().x - w * 0.5).clamp(screen.left() + 6.0, (screen.right() - 6.0 - w).max(screen.left() + 6.0));
    let mut y = tp.rect.bottom() + 8.0;
    if y + h > screen.bottom() - 6.0 {
        y = tp.rect.top() - 8.0 - h;
    }
    let rect = Rect::from_min_size(Pos2::new(x, y), Vec2::new(w, h));
    p.soft_shadow(rect, 6, 10.0, 3.0, alpha(Color32::BLACK, if pal.dark { 100.0 } else { 36.0 }));
    p.rect_filled(rect, 6.0, pal.tooltip_bg);
    p.hairline(rect, 6, pal.tooltip_border);
    p.label_at(Pos2::new(rect.left() + 8.0, rect.center().y), Align2::LEFT_CENTER, &tp.text, f, pal.tooltip_text);
    if let Some(s) = &tp.shortcut {
        widgets::kbd_at(ui, th, Pos2::new(rect.right() - 8.0, rect.center().y), Align2::RIGHT_CENTER, s, true);
    }
}
