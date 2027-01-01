//! Settings modal: tabs in a two-pane window with live previews.

use egui::{Align, Align2, Color32, CornerRadius, CursorIcon, Id, Layout, Painter, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2};

use crate::icons::{self, Icon};
use crate::markdown;
use crate::model::*;
use crate::state::*;
use crate::theme::{with_alpha, alpha, font, mix, mono, motion, num, radius, Palette, Theme, ThemePref, Weight};
use crate::update::CURRENT_VERSION;
use crate::widgets::{self, BtnKind, BtnSize, FieldOpts, Paint, PillTone};
use crate::views::sheets::shortcut_groups;

pub fn draw_modal(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let Some(tab) = st.settings_tab else { return };
    let pal = &th.pal;
    let p = ui.painter().clone();
    let opened = st.settings_just_opened_at.unwrap_or(now);
    let t = (((now - opened) / 0.18) as f32).clamp(0.0, 1.0);
    let e = motion::ease_out_cubic(t);
    if t < 1.0 {
        ui.ctx().request_repaint();
    }
    let bg = ui.interact(screen, Id::new("ov.settings.bg"), Sense::click());
    p.rect_filled(screen, 0.0, with_alpha(pal.backdrop, 0.72 * e));
    if bg.clicked() || bg.secondary_clicked() {
        acts.push(Action::CloseSettings);
        return;
    }

    // Geometry (leave room for a dialog drawn on top; settings stay put).
    let w = (screen.width() - 72.0).clamp(760.0, 980.0).min(screen.width() - 24.0);
    let h = (screen.height() - 84.0).clamp(520.0, 680.0).min(screen.height() - 24.0);
    let rect = Rect::from_min_size(Pos2::new(screen.center().x - w * 0.5, screen.center().y - h * 0.5 + (1.0 - e) * 10.0), Vec2::new(w, h));
    // Continuous-feeling 18 px corners and a deep, soft two-part shadow (Apple sheet depth).
    p.soft_shadow(rect, 18, 54.0, 20.0, alpha(Color32::BLACK, if pal.dark { 124.0 } else { 36.0 }));
    p.soft_shadow(rect, 18, 14.0, 3.0, alpha(Color32::BLACK, if pal.dark { 82.0 } else { 18.0 }));
    let _ = ui.interact(rect, Id::new("ov.settings.panel"), Sense::click());

    let nav_w = 220.0f32.min(w * 0.3);
    let nav = Rect::from_min_size(rect.min, Vec2::new(nav_w, h));
    let nav_bg = pal.bg_sidebar;
    // Grouped canvas: cards float on a slightly deeper cool surface in daylight, page navy at night.
    let content_bg = if pal.dark { pal.bg_main } else { mix(pal.bg_sidebar, pal.text_primary, 0.045) };
    p.rect_filled(rect, 18, content_bg);
    p.rect_filled(nav, CornerRadius { nw: 18, ne: 0, sw: 18, se: 0 }, nav_bg);
    let rim = if pal.dark { mix(pal.border, pal.border_strong, 0.35) } else { alpha(pal.text_primary, 0.12) };
    p.hairline(rect, 18, rim);
    p.vline(nav.right() - 0.5, nav.y_range(), Stroke::new(1.0, pal.divider));

    // ---- Left navigation ----
    p.label_at(Pos2::new(nav.left() + 18.0, nav.top() + 26.0), Align2::LEFT_CENTER, "Settings", font(Weight::SemiBold, 16.0), pal.text_primary);
    let mut y = nav.top() + 52.0;
    for t_ in SettingsTab::ALL {
        let r = Rect::from_min_size(Pos2::new(nav.left() + 8.0, y), Vec2::new(nav_w - 16.0, 34.0));
        let id = Id::new(("set-nav", t_.label()));
        let resp = ui.interact(r, id, Sense::click());
        let active = t_ == tab;
        let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
        if active {
            p.rect_filled(r, 9.0, if pal.dark { pal.bg_selected } else { mix(pal.bg_sidebar, pal.text_primary, 0.075) });
        } else if hv > 0.0 {
            p.rect_filled(r, 9.0, with_alpha(pal.bg_hover, hv));
        }
        let ic = if active { c_accent(th) } else { pal.text_secondary };
        icons::paint_at(ui, t_.icon(), Pos2::new(r.left() + 12.0 + 8.0, r.center().y), 17.0, ic);
        p.label_at(Pos2::new(r.left() + 38.0, r.center().y), Align2::LEFT_CENTER, t_.label(), font(if active { Weight::Medium } else { Weight::Regular }, 13.5), if active { pal.text_primary } else { pal.text_secondary });
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() {
            if let Some(s) = st.settings_tab.as_mut() {
                *s = t_;
            }
        }
        y += 34.0;
    }
    // Nav footer
    p.label_at(Pos2::new(nav.left() + 18.0, nav.bottom() - 40.0), Align2::LEFT_CENTER, &format!("MARS Desktop {CURRENT_VERSION}"), font(Weight::Regular, 11.5), pal.text_muted);
    let nr = Rect::from_min_size(Pos2::new(nav.left() + 8.0, nav.bottom() - 32.0), Vec2::new(nav_w - 16.0, 26.0));
    let nresp = ui.interact(nr, Id::new("set-user"), Sense::click());
    let _ = nresp;
    p.label_at(Pos2::new(nav.left() + 18.0, nav.bottom() - 19.0), Align2::LEFT_CENTER, &format!("{} · {}", st.settings.user_name, st.settings.user_email), font(Weight::Regular, 11.0), pal.text_muted);

    // ---- Right content ----
    let content = Rect::from_min_max(Pos2::new(nav.right(), rect.top()), rect.max);
    let hdr = Rect::from_min_size(content.min, Vec2::new(content.width(), 60.0));
    p.label_at(Pos2::new(hdr.left() + 26.0, hdr.center().y), Align2::LEFT_CENTER, tab.label(), font(Weight::SemiBold, 18.0), pal.text_primary);
    let xr = Rect::from_center_size(Pos2::new(hdr.right() - 26.0, hdr.center().y), Vec2::splat(30.0));
    if widgets::icon_button_at(ui, th, xr, Icon::X, 17.0, BtnKind::Ghost, false, "set-close").clicked() {
        acts.push(Action::CloseSettings);
    }
    widgets::tip(&mut st.tooltip, ui, "set-close", xr, "Close settings", Some("esc"));
    // Detail level: lets each person choose how many settings they see.
    let cur_lvl = st.settings.detail_level;
    let lvl_labels = ["Simple", "Balanced", "Everything"];
    let seg_w = 258.0;
    let lvl_rect = Rect::from_center_size(Pos2::new(xr.left() - 14.0 - seg_w * 0.5, hdr.center().y), Vec2::new(seg_w, 28.0));
    if hdr.width() >= 720.0 {
        p.label_at(Pos2::new(lvl_rect.left() - 10.0, hdr.center().y), Align2::RIGHT_CENTER, "Detail", font(Weight::Regular, 11.5), pal.text_muted);
    }
    if let Some(i) = widgets::segmented_at(ui, th, lvl_rect, &lvl_labels, cur_lvl.rank() as usize, "set-detail-top") {
        let next = DetailLevel::ALL[i];
        if next != cur_lvl {
            acts.push(Action::SetSetting(SettingChange::DetailLevel(next)));
        }
    }
    widgets::tip(&mut st.tooltip, ui, "set-detail-top", lvl_rect, &format!("{} settings: {}", cur_lvl.label(), cur_lvl.desc()), None);
    p.hline(hdr.left()..=hdr.right(), hdr.bottom(), Stroke::new(1.0, pal.divider));

    let body = Rect::from_min_max(Pos2::new(content.left(), hdr.bottom()), content.max);
    let col_w = (body.width() - 52.0).min(640.0);
    let ix = ((body.width() - col_w) * 0.5).max(20.0);
    // The settings modal needs a small context object that mirrors app::C.
    let mut c = Ctx { st, th, acts, now };
    ui.scope_builder(UiBuilder::new().max_rect(body).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt(("set-scroll", tab.label())).auto_shrink([false, false]).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.add_space(ix);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    ui.set_width(col_w);
                    ui.add_space(20.0);
                    let mut simple_done = false;
                    if c.st.settings.detail_level == DetailLevel::Simple {
                        simple_done = simple_tab(ui, &mut c, col_w, tab);
                    }
                    if !simple_done {
                        match tab {
                            SettingsTab::General => tab_general(ui, &mut c, col_w),
                            SettingsTab::Appearance => tab_appearance(ui, &mut c, col_w, screen),
                            SettingsTab::Models => tab_models(ui, &mut c, col_w),
                            SettingsTab::Agent => tab_agent(ui, &mut c, col_w),
                            SettingsTab::Extensions => tab_extensions(ui, &mut c, col_w),
                            SettingsTab::Notifications => tab_notifications(ui, &mut c, col_w),
                            SettingsTab::Bases => tab_bases(ui, &mut c, col_w),
                            SettingsTab::Host => tab_host(ui, &mut c, col_w),
                            SettingsTab::Shortcuts => tab_shortcuts(ui, th, col_w),
                            SettingsTab::Privacy => tab_privacy(ui, &mut c, col_w),
                            SettingsTab::About => tab_about(ui, &mut c, col_w),
                        }
                    }
                    depth_footer(ui, &mut c, col_w, tab);
                    ui.add_space(26.0);
                });
                ui.add_space(ix);
            });
        });
    });
    // Fade the last few pixels of the scrolling area so cut-off cards soften into the edge.
    widgets::scroll_fade(&p, Rect::from_min_max(Pos2::new(content.left(), body.bottom() - 28.0), body.max), pal.bg_popover, false, true, 28.0);
}

fn c_accent(th: &Theme) -> Color32 {
    if th.dark() { th.pal.clay } else { th.pal.brand }
}

/// Small local context (same shape as `app::C`, kept here so the modal can be
/// driven from the overlay layer with its own action list).
pub struct Ctx<'a> {
    pub st: &'a mut AppState,
    pub th: &'a Theme,
    pub acts: &'a mut Vec<Action>,
    pub now: f64,
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

fn section(ui: &mut Ui, th: &Theme, text: &str, col_w: f32) -> f32 {
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 28.0), Sense::hover());
    ui.painter().label_at(Pos2::new(r.left() + 2.0, r.bottom() - 10.0), Align2::LEFT_CENTER, text, font(Weight::SemiBold, 12.0), th.pal.text_muted);
    28.0
}

/// Hairline used on cards: a whisper of ink in daylight, a whisper of light at night.
fn card_line(pal: &Palette) -> Color32 {
    if pal.dark { alpha(Color32::WHITE, 0.065) } else { alpha(pal.text_primary, 0.06) }
}

fn panel(ui: &mut Ui, th: &Theme, col_w: f32, h: f32, fill: Option<Color32>, border: Option<Color32>) -> Rect {
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    let pal = &th.pal;
    ui.painter().rect_filled(r, 14.0, fill.unwrap_or(pal.bg_card));
    ui.painter().rect_stroke(r.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, border.unwrap_or_else(|| card_line(pal))), StrokeKind::Inside);
    r
}

fn para(ui: &mut Ui, w: f32, text: &str, size: f32, color: Color32, weight: Weight, leading: f32) -> (Rect, f32) {
    let g = ui.painter().layout_job(markdown::plain_job(text, font(weight, size), color, w, leading, size));
    let h = g.size().y;
    let (r, _) = ui.allocate_exact_size(Vec2::new(w, h), Sense::hover());
    ui.painter().galley(r.min, g, color);
    (r, h)
}

fn card_hover(pal: &Palette, base: Color32, hv: f32) -> Color32 {
    let to = if pal.dark { mix(base, pal.bg_hover, 0.6) } else { mix(base, pal.bg_table_head, 0.8) };
    mix(base, to, hv)
}

fn toggle_row(ui: &mut Ui, c: &mut Ctx, col_w: f32, title: &str, desc: &str, on: bool, change: SettingChange, id_salt: &str) {
    let th = c.th;
    let pal = &th.pal;
    let desc_g = ui.painter().layout_job(markdown::plain_job(desc, font(Weight::Regular, 12.5), pal.text_muted, col_w - 36.0 - 68.0, 1.45, 12.5));
    let h = (desc_g.size().y + 22.0 + 26.0).max(64.0);
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    let row_id = Id::new(("setrow", id_salt));
    let guard = ui.interact(r, row_id, Sense::click());
    // The switch sits above the row, so hover checks the whole rect, not only the guard.
    let hovered = guard.hovered() || ui.rect_contains_pointer(r);
    let hv = ui.ctx().animate_bool_with_time(row_id.with("h"), hovered, 0.12);
    ui.painter().rect_filled(r, 14.0, card_hover(pal, pal.bg_card, hv));
    ui.painter().rect_stroke(r.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, card_line(pal)), StrokeKind::Inside);
    ui.painter().label_at(Pos2::new(r.left() + 18.0, r.top() + 22.0), Align2::LEFT_CENTER, title, font(Weight::Medium, 13.5), pal.text_primary);
    ui.painter().galley(Pos2::new(r.left() + 18.0, r.top() + 36.0), desc_g, pal.text_muted);
    let sw = Rect::from_center_size(Pos2::new(r.right() - 18.0 - 19.0, r.center().y), Vec2::new(38.0, 22.0));
    let sresp = widgets::switch_at(ui, th, sw, on, false, id_salt);
    let ptr = ui.input(|i| i.pointer.interact_pos()).unwrap_or(Pos2::new(f32::NEG_INFINITY, f32::NEG_INFINITY));
    if sresp.clicked() || (guard.clicked() && !sw.expand(4.0).contains(ptr)) {
        c.acts.push(Action::SetSetting(change));
    }
    if hovered {
        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
    }
    ui.add_space(8.0);
}

/// Total width for a segmented row: each label gets its measured width plus 18 px of
/// padding, with a 196 px floor so short labels keep a comfortable target.
fn seg_fit(widest: f32, n: usize, min_total: f32) -> f32 {
    ((widest + 18.0) * n as f32 + 5.0).max(min_total).ceil()
}

fn choice_row(ui: &mut Ui, c: &mut Ctx, col_w: f32, title: &str, desc: &str, options: &[&str], selected: usize, id_salt: &str) -> Option<usize> {
    // Size segments from the widest label (SemiBold is the widest state) so no option
    // can spill into its neighbour or shift a click to the wrong option.
    let f = font(Weight::SemiBold, 12.5);
    let widest = options.iter().map(|o| ui.painter().measure(o, f.clone()).x).fold(0.0f32, f32::max);
    let w = seg_fit(widest, options.len(), 196.0);
    choice_row_w(ui, c, col_w, title, desc, options, selected, id_salt, w)
}

fn choice_row_w(ui: &mut Ui, c: &mut Ctx, col_w: f32, title: &str, desc: &str, options: &[&str], selected: usize, id_salt: &str, seg_w: f32) -> Option<usize> {
    let th = c.th;
    let pal = &th.pal;
    let desc_g = ui.painter().layout_job(markdown::plain_job(desc, font(Weight::Regular, 12.5), pal.text_muted, col_w - 36.0 - seg_w - 24.0, 1.45, 12.5));
    let h = (desc_g.size().y + 44.0).max(64.0);
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    let row_id = Id::new(("setrow", id_salt));
    let guard = ui.interact(r, row_id, Sense::hover());
    let hovered = guard.hovered() || ui.rect_contains_pointer(r);
    let hv = ui.ctx().animate_bool_with_time(row_id.with("h"), hovered, 0.12);
    ui.painter().rect_filled(r, 14.0, card_hover(pal, pal.bg_card, hv));
    ui.painter().rect_stroke(r.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, card_line(pal)), StrokeKind::Inside);
    ui.painter().label_at(Pos2::new(r.left() + 18.0, r.top() + 22.0), Align2::LEFT_CENTER, title, font(Weight::Medium, 13.5), pal.text_primary);
    ui.painter().galley(Pos2::new(r.left() + 18.0, r.top() + 36.0), desc_g, pal.text_muted);
    let seg = Rect::from_min_size(Pos2::new(r.right() - 16.0 - seg_w, r.center().y - 15.0), Vec2::new(seg_w, 30.0));
    let res = widgets::segmented_at(ui, th, seg, options, selected, id_salt);
    ui.add_space(8.0);
    res
}

fn show(c: &Ctx, lvl: DetailLevel) -> bool {
    c.st.settings.detail_level.rank() >= lvl.rank()
}

/// True when this tab keeps at least one row hidden at the chosen level.
fn tab_has_more(tab: SettingsTab, lvl: DetailLevel) -> bool {
    match lvl {
        DetailLevel::Complete => false,
        DetailLevel::Simple => !matches!(tab, SettingsTab::Shortcuts | SettingsTab::About | SettingsTab::Bases | SettingsTab::Host),
        DetailLevel::Balanced => matches!(tab, SettingsTab::Appearance | SettingsTab::Models | SettingsTab::Agent | SettingsTab::Privacy | SettingsTab::About),
    }
}

/// Soft nudge at the end of a tab when the chosen detail level hides more settings.
fn depth_footer(ui: &mut Ui, c: &mut Ctx, col_w: f32, tab: SettingsTab) {
    let cur = c.st.settings.detail_level;
    if !tab_has_more(tab, cur) {
        return;
    }
    let next = DetailLevel::ALL[(cur.rank() as usize + 1).min(2)];
    let th = c.th;
    let pal = &th.pal;
    ui.add_space(14.0);
    let tint = if pal.dark { 0.08 } else { 0.05 };
    let r = panel(ui, th, col_w, 56.0, Some(mix(pal.bg_card, pal.brand, tint)), Some(alpha(pal.brand, 0.22)));
    icons::paint_at(ui, Icon::SlidersHorizontal, Pos2::new(r.left() + 18.0 + 8.0, r.center().y), 16.0, c_accent(th));
    let msg = format!("Showing {} settings. More controls are hidden at this level.", cur.label().to_lowercase());
    let mg = ui.painter().layout_job(markdown::plain_job(&msg, font(Weight::Regular, 12.5), pal.text_secondary, col_w - 46.0 - 190.0, 1.4, 12.5));
    let label = if cur == DetailLevel::Simple { "Show more settings" } else { "Show everything" };
    let bw = widgets::button_width(ui, th, BtnKind::Secondary, label, None, None, BtnSize::Sm);
    let br = Rect::from_min_size(Pos2::new(r.right() - 14.0 - bw, r.center().y - 15.0), Vec2::new(bw, 30.0));
    ui.painter().galley(Pos2::new(r.left() + 46.0, r.center().y - mg.size().y * 0.5), mg, pal.text_secondary);
    if widgets::button_at(ui, th, br, BtnKind::Secondary, label, None, None, BtnSize::Sm, false, "depth-next").clicked() {
        c.acts.push(Action::SetSetting(SettingChange::DetailLevel(next)));
    }
}

/// Curated essentials shown when the detail level is "Simple".
/// Returns false for tabs that always show their full content.
fn simple_tab(ui: &mut Ui, c: &mut Ctx, col_w: f32, tab: SettingsTab) -> bool {
    let th = c.th;
    match tab {
        SettingsTab::General => {
            section(ui, th, "Essentials", col_w);
            toggle_row(ui, c, col_w, "Open MARS at login", "Start with your computer and stay in the menu bar.", c.st.settings.open_at_login, SettingChange::OpenAtLogin(!c.st.settings.open_at_login), "s-open-login");
            let sel = match c.st.settings.start_view.as_str() {
                "agent" => 1,
                "artifacts" => 2,
                "team" => 3,
                _ => 0,
            };
            if let Some(i) = choice_row(ui, c, col_w, "Open on launch", "The view MARS shows when it starts.", &["Outposts", "Agent", "Artifacts", "Team"], sel, "s-start") {
                c.acts.push(Action::SetStartView(["home", "agent", "artifacts", "team"][i].to_string()));
            }
        }
        SettingsTab::Appearance => {
            section(ui, th, "Essentials", col_w);
            let tsel = match c.st.settings.theme {
                ThemePref::Light => 0,
                ThemePref::Dark => 1,
                ThemePref::System => 2,
            };
            if let Some(i) = choice_row(ui, c, col_w, "Theme", "Daylight navy, MARS night, or follow the system.", &["Light", "Dark", "System"], tsel, "s-theme") {
                c.acts.push(Action::SetSetting(SettingChange::Theme([ThemePref::Light, ThemePref::Dark, ThemePref::System][i])));
            }
            let fsel = if c.st.settings.font_scale <= 0.95 { 0 } else if c.st.settings.font_scale >= 1.05 { 2 } else { 1 };
            if let Some(i) = choice_row(ui, c, col_w, "Text size", "Scales the whole interface.", &["Small", "Default", "Large"], fsel, "s-font") {
                c.acts.push(Action::SetSetting(SettingChange::FontScale([0.92, 1.0, 1.08][i])));
            }
            toggle_row(ui, c, col_w, "Reduce motion", "Shortens fades and slide-ins.", c.st.settings.reduce_motion, SettingChange::ReduceMotion(!c.st.settings.reduce_motion), "s-motion");
        }
        SettingsTab::Models => {
            section(ui, th, "Essentials", col_w);
            let def = c.st.settings.default_model.clone();
            let ids = ["mars-ember", "mars-comet", "mars-apex", "local-qwen"];
            let sel = ids.iter().position(|id| *id == def).unwrap_or(0);
            if let Some(i) = choice_row(ui, c, col_w, "Default model", "Free routes first. Paid models ask before they run.", &["Ember", "Comet", "Apex", "Local"], sel, "s-model") {
                c.acts.push(Action::SetDefaultModel(ids[i].to_string()));
            }
            toggle_row(ui, c, col_w, "Allow paid models", "Let tasks run on paid models when you choose one.", c.st.settings.allow_paid, SettingChange::AllowPaid(!c.st.settings.allow_paid), "s-paid");
        }
        SettingsTab::Agent => {
            section(ui, th, "Essentials", col_w);
            toggle_row(ui, c, col_w, "Run unit tests on new tasks", "bun test in the sandbox. A pass backs the verified verdict.", c.st.settings.check_unit, SettingChange::CheckUnit(!c.st.settings.check_unit), "s-unit");
            toggle_row(ui, c, col_w, "Run typecheck on new tasks", "tsc --noEmit. Stops a task on any type error.", c.st.settings.check_typecheck, SettingChange::CheckTypecheck(!c.st.settings.check_typecheck), "s-type");
            let ready = c.st.settings.sandbox_ready;
            let r = panel(ui, th, col_w, 56.0, None, None);
            let col = if ready { th.pal.success } else { th.pal.warning };
            icons::paint_at(ui, if ready { Icon::ShieldCheck } else { Icon::ShieldAlert }, Pos2::new(r.left() + 16.0 + 9.0, r.center().y), 18.0, col);
            let txt = if ready { "Verification sandbox is ready. Checks run offline in the pinned image." } else { "Verification sandbox is not installed. Host checks cannot run yet." };
            ui.painter().label_at(Pos2::new(r.left() + 46.0, r.center().y), Align2::LEFT_CENTER, txt, font(Weight::Regular, 12.5), th.pal.text_secondary);
        }
        SettingsTab::Extensions => {
            section(ui, th, "Installed", col_w);
            let litems: Vec<Extension> = c.st.extensions.iter().filter(|e| e.installed).cloned().collect();
            let r = panel(ui, th, col_w, 62.0, None, None);
            icons::paint_at(ui, Icon::Blocks, Pos2::new(r.left() + 16.0 + 9.0, r.center().y), 18.0, c_accent(th));
            let title = format!("{} extensions installed", litems.len());
            ui.painter().label_at(Pos2::new(r.left() + 46.0, r.center().y - 8.0), Align2::LEFT_CENTER, &title, font(Weight::Medium, 13.5), th.pal.text_primary);
            let names = litems.iter().map(|e| e.name.clone()).collect::<Vec<_>>().join(" · ");
            let sub = ui.painter().ellipsize(&names, font(Weight::Regular, 12.0), col_w - 46.0 - 16.0);
            ui.painter().label_at(Pos2::new(r.left() + 46.0, r.center().y + 9.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 12.0), th.pal.text_muted);
        }
        SettingsTab::Notifications => {
            section(ui, th, "Essentials", col_w);
            toggle_row(ui, c, col_w, "A task finishes", "Show a toast with a shortcut to the changes, checks or log.", c.st.settings.notify_task_finished, SettingChange::NotifyTaskFinished(!c.st.settings.notify_task_finished), "s-notify-finished");
            toggle_row(ui, c, col_w, "A task needs my approval", "Tell me when a task is waiting for a go-ahead or a decision.", c.st.settings.notify_needs_you, SettingChange::NotifyNeedsYou(!c.st.settings.notify_needs_you), "s-notify-needs");
        }
        _ => return false,
    }
    true
}


// ---------------------------------------------------------------------------
// General
// ---------------------------------------------------------------------------

fn tab_general(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    section(ui, th, "Customization", col_w);
    let lvl = c.st.settings.detail_level;
    if let Some(i) = choice_row_w(ui, c, col_w, "How much control do you want?", lvl.desc(), &["Simple", "Balanced", "Everything"], lvl.rank() as usize, "detail-level", 252.0) {
        c.acts.push(Action::SetSetting(SettingChange::DetailLevel(DetailLevel::ALL[i])));
    }
    ui.add_space(16.0);

    section(ui, th, "Profile", col_w);
    let r = panel(ui, th, col_w, 72.0, None, None);
    widgets::avatar_at(ui, th, Pos2::new(r.left() + 16.0 + 20.0, r.center().y), 20.0, &c.st.settings.user_name.clone(), 0, None);
    ui.painter().label_at(Pos2::new(r.left() + 68.0, r.center().y - 9.0), Align2::LEFT_CENTER, &c.st.settings.user_name, font(Weight::SemiBold, 14.0), pal.text_primary);
    ui.painter().label_at(Pos2::new(r.left() + 68.0, r.center().y + 10.0), Align2::LEFT_CENTER, &format!("{} · local profile", c.st.settings.user_email), font(Weight::Regular, 12.5), pal.text_muted);
    let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 124.0, r.center().y - 15.0), Vec2::new(124.0, 30.0));
    if widgets::button_at(ui, th, br, BtnKind::Secondary, "Edit profile", Some(Icon::Pencil), None, BtnSize::Sm, false, "set-edit-profile").clicked() {
        c.acts.push(Action::Noop);
        c.st.toast(ToastKind::Info, "Profile is read-only in the demo", "Names and avatars come from your local MARS account.");
    }
    ui.add_space(16.0);

    section(ui, th, "Startup", col_w);
    toggle_row(ui, c, col_w, "Open MARS at login", "Start with your computer and stay in the menu bar.", c.st.settings.open_at_login, SettingChange::OpenAtLogin(!c.st.settings.open_at_login), "open-login");

    let cur = c.st.settings.start_view.clone();
    let options = ["Outposts", "Agent", "Artifacts", "Team"];
    let sel = match cur.as_str() {
        "agent" => 1,
        "artifacts" => 2,
        "team" => 3,
        _ => 0,
    };
    if let Some(i) = choice_row(ui, c, col_w, "Open on launch", "The view MARS shows when it starts.", &options, sel, "start-view") {
        let v = ["home", "agent", "artifacts", "team"][i];
        c.acts.push(Action::SetStartView(v.to_string()));
    }
    ui.add_space(16.0);

    section(ui, th, "Language", col_w);
    let r = panel(ui, th, col_w, 58.0, None, None);
    let pid = Id::new("set-language-row");
    let pr = ui.interact(r, pid, Sense::click());
    let lang = c.st.settings.language.clone();
    ui.painter().label_at(Pos2::new(r.left() + 16.0, r.top() + 22.0), Align2::LEFT_CENTER, "Display language", font(Weight::Medium, 13.5), pal.text_primary);
    // The menu draws real, clickable options in every supported language.
    // (The demo content itself stays English.)
    let open = c.st.menu.as_ref().map(|m| m.id == "settings-language").unwrap_or(false);
    ui.painter().label_at(Pos2::new(r.left() + 16.0, r.top() + 40.0), Align2::LEFT_CENTER, "The app interface language. Demo content stays English.", font(Weight::Regular, 12.0), pal.text_muted);
    let cr = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 156.0, r.center().y - 15.0), Vec2::new(156.0, 30.0));
    ui.painter().rect_filled(cr, 8.0, if open { pal.bg_hover } else { pal.bg_card });
    ui.painter().rect_stroke(cr.shrink(0.5), CornerRadius::same(8), Stroke::new(1.0, if open { pal.border_strong } else { pal.border_strong }), StrokeKind::Inside);
    ui.painter().label_at(Pos2::new(cr.left() + 10.0, cr.center().y), Align2::LEFT_CENTER, &lang, font(Weight::Medium, 12.5), pal.text_primary);
    icons::paint_at(ui, Icon::ChevronsUpDown, Pos2::new(cr.right() - 14.0, cr.center().y), 13.0, pal.text_muted);
    if pr.hovered() {
        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
    }
    if pr.clicked() {
        if open {
            c.st.menu = None;
        } else {
            let items: Vec<MenuItem> = ["English (US)", "Deutsch", "Français", "日本語"].iter().map(|l| MenuItem::new(l, Action::SetLanguage(l.to_string())).checked(*l == lang)).collect();
            c.st.open_menu("settings-language", Pos2::new(cr.left() - 4.0, cr.bottom() + 4.0), items, 190.0);
        }
    }
    ui.add_space(16.0);

    section(ui, th, "Project", col_w);
    let r = panel(ui, th, col_w, 76.0, None, None);
    let rows = [("Project", c.st.settings.project_name.clone()), ("Path", c.st.settings.project_path.clone())];
    for (i, (k, v)) in rows.iter().enumerate() {
        let yy = r.top() + 22.0 + i as f32 * 30.0;
        ui.painter().label_at(Pos2::new(r.left() + 16.0, yy), Align2::LEFT_CENTER, k, font(Weight::Regular, 12.5), pal.text_muted);
        ui.painter().label_at(Pos2::new(r.left() + 104.0, yy), Align2::LEFT_CENTER, &ui.painter().ellipsize(v, if i == 1 { mono(12.0) } else { font(Weight::Medium, 13.0) }, col_w - 120.0), if i == 1 { mono(12.0) } else { font(Weight::Medium, 13.0) }, pal.text_primary);
    }
    ui.add_space(16.0);

    section(ui, th, "Guided flows", col_w);
    let r = panel(ui, th, col_w, 62.0, None, None);
    let w1 = widgets::button_width(ui, th, BtnKind::Secondary, "Run onboarding again", Some(Icon::Rocket), None, BtnSize::Sm);
    let w2 = widgets::button_width(ui, th, BtnKind::Secondary, "Reinstall components…", Some(Icon::Package), None, BtnSize::Sm);
    let total = w1 + 8.0 + w2;
    let x0 = r.left() + ((r.width() - total) * 0.5).max(14.0);
    let br1 = Rect::from_min_size(Pos2::new(x0, r.center().y - 15.0), Vec2::new(w1, 30.0));
    if widgets::button_at(ui, th, br1, BtnKind::Secondary, "Run onboarding again", Some(Icon::Rocket), None, BtnSize::Sm, false, "set-onboarding").clicked() {
        c.acts.push(Action::OpenOnboarding);
    }
    let br2 = Rect::from_min_size(Pos2::new(br1.right() + 8.0, r.center().y - 15.0), Vec2::new(w2, 30.0));
    if widgets::button_at(ui, th, br2, BtnKind::Secondary, "Reinstall components…", Some(Icon::Package), None, BtnSize::Sm, false, "set-setup").clicked() {
        c.acts.push(Action::OpenSetup);
        c.acts.push(Action::CloseSettings);
    }
    ui.add_space(16.0);

    section(ui, th, "Reset", col_w);
    let r = panel(ui, th, col_w, 62.0, None, None);
    ui.painter().label_at(Pos2::new(r.left() + 16.0, r.center().y), Align2::LEFT_CENTER, "Return every preference to its default. Chats and tasks stay.", font(Weight::Regular, 12.5), pal.text_secondary);
    let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 130.0, r.center().y - 15.0), Vec2::new(130.0, 30.0));
    if widgets::button_at(ui, th, br, BtnKind::Secondary, "Reset settings…", Some(Icon::RotateCcw), None, BtnSize::Sm, false, "set-reset").clicked() {
        c.acts.push(Action::AskResetSettings);
    }
}

// ---------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------

/// Miniature app window drawn with the given palette: sidebar, greeting bar
/// and composer. `corner` rounds the outer corners (left or right side only).
fn mini_window(p: &Painter, r: Rect, pal: &crate::theme::Palette, corner: CornerRadius) {
    p.rect_filled(r, corner, pal.bg_main);
    let sb_w = (r.width() * 0.30).min(34.0);
    let sb = Rect::from_min_size(r.min, Vec2::new(sb_w, r.height()));
    p.rect_filled(sb, corner, pal.bg_sidebar);
    p.vline(sb.right(), sb.y_range(), Stroke::new(1.0, pal.border));
    for i in 0..3 {
        let w = sb_w * (0.58 - i as f32 * 0.09);
        p.rect_filled(Rect::from_min_size(Pos2::new(r.left() + 6.0, r.top() + 9.0 + i as f32 * 8.0), Vec2::new(w, 2.5)), 1.5, alpha(pal.text_primary, 0.34 - i as f32 * 0.07));
    }
    let mx = sb.right() + 8.0;
    let mw = r.right() - 8.0 - mx;
    p.rect_filled(Rect::from_min_size(Pos2::new(mx + mw * 0.5 - mw * 0.32, r.top() + 13.0), Vec2::new(mw * 0.64, 3.5)), 2.0, alpha(pal.text_primary, 0.78));
    p.rect_filled(Rect::from_min_size(Pos2::new(mx + mw * 0.5 - mw * 0.22, r.top() + 21.0), Vec2::new(mw * 0.44, 2.5)), 1.5, alpha(pal.text_muted, 0.55));
    let cr = Rect::from_min_size(Pos2::new(mx, r.bottom() - 22.0), Vec2::new(mw, 14.0));
    p.rect_filled(cr, 5.0, pal.bg_card);
    p.rect_stroke(cr.shrink(0.5), CornerRadius::same(5), Stroke::new(1.0, pal.border_strong), StrokeKind::Inside);
    p.circle_filled(Pos2::new(cr.right() - 7.0, cr.center().y), 3.0, pal.brand);
}

fn mini_preview(ui: &Ui, rect: Rect, mode: u8) {
    // mode: 0 light, 1 dark, 2 system (split)
    let pl = crate::theme::Palette::light();
    let pd = crate::theme::Palette::dark();
    let inner = rect.shrink(1.0);
    match mode {
        0 => mini_window(ui.painter(), inner, &pl, CornerRadius::same(8)),
        1 => mini_window(ui.painter(), inner, &pd, CornerRadius::same(8)),
        _ => {
            let left = Rect::from_min_max(inner.min, Pos2::new(inner.center().x, inner.bottom()));
            let right = Rect::from_min_max(Pos2::new(inner.center().x, inner.top()), inner.max);
            let lp = ui.painter().with_clip_rect(left);
            let sb_w = (inner.width() * 0.30).min(34.0);
            let full_left = Rect::from_min_max(inner.min, Pos2::new(inner.left() + sb_w, inner.bottom()));
            lp.rect_filled(left, 0.0, pl.bg_main);
            lp.rect_filled(full_left, CornerRadius { nw: 8, ne: 0, sw: 8, se: 0 }, pl.bg_sidebar);
            lp.vline(full_left.right(), full_left.y_range(), Stroke::new(1.0, pl.border));
            for i in 0..3 {
                let w = sb_w * (0.58 - i as f32 * 0.09);
                lp.rect_filled(Rect::from_min_size(Pos2::new(inner.left() + 6.0, inner.top() + 9.0 + i as f32 * 8.0), Vec2::new(w, 2.5)), 1.5, alpha(pl.text_primary, 0.34 - i as f32 * 0.07));
            }
            let rp = ui.painter().with_clip_rect(right);
            let mx = full_left.right() + 8.0;
            let mw = inner.right() - 8.0 - mx;
            rp.rect_filled(right, 0.0, pd.bg_main);
            rp.rect_filled(Rect::from_min_size(Pos2::new(mx + mw * 0.5 - mw * 0.32, inner.top() + 13.0), Vec2::new(mw * 0.64, 3.5)), 2.0, alpha(pd.text_primary, 0.78));
            rp.rect_filled(Rect::from_min_size(Pos2::new(mx + mw * 0.5 - mw * 0.22, inner.top() + 21.0), Vec2::new(mw * 0.44, 2.5)), 1.5, alpha(pd.text_muted, 0.55));
            let cr = Rect::from_min_size(Pos2::new(mx, inner.bottom() - 22.0), Vec2::new(mw, 14.0));
            rp.rect_filled(cr, 5.0, pd.bg_card);
            rp.rect_stroke(cr.shrink(0.5), CornerRadius::same(5), Stroke::new(1.0, pd.border_strong), StrokeKind::Inside);
            rp.circle_filled(Pos2::new(cr.right() - 7.0, cr.center().y), 3.0, pd.clay);
            // Soft divider where the two themes meet.
            ui.painter().vline(inner.center().x, inner.y_range(), Stroke::new(1.0, alpha(Color32::BLACK, 0.18)));
        }
    }
    ui.painter().rect_stroke(inner, CornerRadius::same(8), Stroke::new(1.0, alpha(Color32::BLACK, if mode == 1 { 0.35 } else { 0.12 })), StrokeKind::Inside);
}

fn tab_appearance(ui: &mut Ui, c: &mut Ctx, col_w: f32, screen: Rect) {
    let th = c.th;
    let pal = &th.pal;
    let _ = screen;
    section(ui, th, "Theme", col_w);
    let gap = 12.0;
    let cw = (col_w - gap * 2.0) / 3.0;
    let ch = 130.0;
    let (row, _) = ui.allocate_exact_size(Vec2::new(col_w, ch), Sense::hover());
    let cur = c.st.settings.theme;
    let opts = [(ThemePref::Light, "Light", "Daylight navy on white", 0u8), (ThemePref::Dark, "Dark", "Deep navy workspace", 1), (ThemePref::System, "Match system", "Follows your OS", 2)];
    for (i, (pref, name, desc, mode)) in opts.iter().enumerate() {
        let r = Rect::from_min_size(Pos2::new(row.left() + (cw + gap) * i as f32, row.top()), Vec2::new(cw, ch));
        let id = Id::new(("theme-card", i));
        let resp = ui.interact(r, id, Sense::click());
        let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.12);
        let active = cur == *pref;
        ui.painter().rect_filled(r, 12.0, mix(pal.bg_card, pal.bg_hover, hv * 0.5));
        ui.painter().rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(if active { 2.0 } else { 1.0 }, if active { c_accent(th) } else { mix(pal.border, pal.border_strong, hv) }), StrokeKind::Inside);
        let prev = Rect::from_min_size(Pos2::new(r.left() + 10.0, r.top() + 10.0), Vec2::new(cw - 20.0, 74.0));
        mini_preview(ui, prev, *mode);
        ui.painter().label_at(Pos2::new(r.left() + 12.0, r.top() + 100.0), Align2::LEFT_CENTER, name, font(Weight::Medium, 13.0), pal.text_primary);
        ui.painter().label_at(Pos2::new(r.left() + 12.0, r.top() + 116.0), Align2::LEFT_CENTER, desc, font(Weight::Regular, 11.0), pal.text_muted);
        if active {
            let cc = Pos2::new(r.right() - 17.0, r.top() + 17.0);
            ui.painter().circle_filled(cc, 9.0, c_accent(th));
            icons::paint_at(ui, Icon::Check, cc, 12.0, Color32::WHITE);
        }
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() && !active {
            c.acts.push(Action::SetSetting(SettingChange::Theme(*pref)));
        }
    }
    ui.add_space(18.0);

    section(ui, th, "MARS mods", col_w);
    // Local appearance mods shipped with MARS Shell: each one only changes this machine.
    let compact = c.st.settings.density == Density::Compact;
    toggle_row(ui, c, col_w, "Compact layout", "Local mod · tightens list rows and menus so more fits on screen.", compact, SettingChange::Density(if compact { Density::Comfortable } else { Density::Compact }), "mod-compact");
    let midnight = c.st.settings.theme == ThemePref::Dark;
    toggle_row(ui, c, col_w, "Midnight", "Local mod · keeps the workspace in the MARS night palette.", midnight, SettingChange::Theme(if midnight { ThemePref::Light } else { ThemePref::Dark }), "mod-midnight");
    let focus = c.st.settings.focus_mode;
    toggle_row(ui, c, col_w, "Focus mode", "Local mod · hides the sidebar so the conversation gets the whole window.", focus, SettingChange::FocusMode(!focus), "mod-focus");
    ui.add_space(18.0);

    section(ui, th, "Layout", col_w);
    let width_sel = match c.st.settings.chat_width {
        ChatWidth::Narrow => 0,
        ChatWidth::Standard => 1,
        ChatWidth::Wide => 2,
    };
    if let Some(i) = choice_row(ui, c, col_w, "Chat width", "How wide replies and the composer grow on a large window.", &["Narrow", "Standard", "Wide"], width_sel, "chat-width") {
        c.acts.push(Action::SetSetting(SettingChange::ChatWidth([ChatWidth::Narrow, ChatWidth::Standard, ChatWidth::Wide][i])));
    }
    ui.add_space(18.0);

    section(ui, th, "Reading", col_w);
    toggle_row(ui, c, col_w, "Show thinking summaries", "Show a collapsible “Thought for 6s” row above replies. Turn off to hide them.", c.st.settings.show_thinking, SettingChange::ShowThinking(!c.st.settings.show_thinking), "show-thinking");
    toggle_row(ui, c, col_w, "Send with Enter", "Enter sends a chat message. Shift+Enter adds a new line. Cmd+Enter always sends.", c.st.settings.send_on_enter, SettingChange::SendOnEnter(!c.st.settings.send_on_enter), "send-enter");
    toggle_row(ui, c, col_w, "Reduce motion", "Shortens fades and slide-ins. The thinking asterisk still turns while MARS works.", c.st.settings.reduce_motion, SettingChange::ReduceMotion(!c.st.settings.reduce_motion), "reduce-motion");
    let fsel = if c.st.settings.font_scale <= 0.95 { 0 } else if c.st.settings.font_scale >= 1.05 { 2 } else { 1 };
    if let Some(i) = choice_row(ui, c, col_w, "Text size", "Scales the whole interface like a browser zoom.", &["Small", "Default", "Large"], fsel, "font-scale") {
        c.acts.push(Action::SetSetting(SettingChange::FontScale([0.92, 1.0, 1.08][i])));
    }
    toggle_row(ui, c, col_w, "Show timestamps", "Show the local time next to each reply. Turn off for a quieter transcript.", c.st.settings.show_timestamps, SettingChange::ShowTimestamps(!c.st.settings.show_timestamps), "show-timestamps");
    if show(c, DetailLevel::Complete) {
        ui.add_space(18.0);
        section(ui, th, "Advanced appearance", col_w);
        toggle_row(ui, c, col_w, "Interface sounds", "Play a quiet chime when a task finishes or a key connects.", c.st.settings.ui_sound, SettingChange::UiSound(!c.st.settings.ui_sound), "ui-sound");
    }
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

fn tab_models(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    section(ui, th, "OpenRouter API key", col_w);
    if c.st.settings.api_key_saved {
        let r = panel(ui, th, col_w, 66.0, Some(pal.success_bg), Some(alpha(pal.success, 0.3)));
        icons::paint_at(ui, Icon::CircleCheck, Pos2::new(r.left() + 16.0 + 9.0, r.center().y), 19.0, pal.success);
        ui.painter().label_at(Pos2::new(r.left() + 46.0, r.center().y - 9.0), Align2::LEFT_CENTER, "OpenRouter key saved", font(Weight::SemiBold, 13.5), pal.text_primary);
        let sub = format!("sk-or-…{} · OS keychain · live requests stay off in demo mode", c.st.settings.api_key_last4);
        let sub = ui.painter().ellipsize(&sub, font(Weight::Regular, 12.0), col_w - 46.0 - 16.0 - 92.0 - 8.0 - 78.0 - 14.0);
        ui.painter().label_at(Pos2::new(r.left() + 46.0, r.center().y + 10.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 12.0), pal.text_secondary);
        let rr = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 78.0 - 8.0 - 92.0, r.center().y - 15.0), Vec2::new(92.0, 30.0));
        if widgets::button_at(ui, th, rr, BtnKind::Secondary, "Replace", Some(Icon::Pencil), None, BtnSize::Sm, false, "key-replace").clicked() {
            c.acts.push(Action::AskEditApiKey);
        }
        let cr = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 78.0, r.center().y - 15.0), Vec2::new(78.0, 30.0));
        if widgets::button_at(ui, th, cr, BtnKind::Secondary, "Remove", Some(Icon::Trash2), None, BtnSize::Sm, false, "key-remove").clicked() {
            c.acts.push(Action::ClearApiKey);
        }
    } else {
        let h = 162.0;
        let r = panel(ui, th, col_w, h, None, None);
        let mut key = std::mem::take(&mut c.st.settings_api_input);
        let testing = matches!(c.st.api_test, AsyncTest::Testing { .. });
        let fr = Rect::from_min_size(Pos2::new(r.left() + 16.0, r.top() + 16.0), Vec2::new(col_w - 32.0 - 8.0 - 100.0, 38.0));
        let out = widgets::text_field_at(ui, th, fr, &mut key, FieldOpts::new("api-key", "sk-or-v1-…").password(!c.st.settings_api_visible).trailing(if c.st.settings_api_visible { Icon::EyeOff } else { Icon::Eye }).leading(Icon::KeyRound).height(38.0));
        if out.trailing_clicked {
            c.st.settings_api_visible = !c.st.settings_api_visible;
        }
        let has_key = !key.trim().is_empty();
        // Save / test buttons
        let sr = Rect::from_min_size(Pos2::new(fr.right() + 8.0, fr.top()), Vec2::new(100.0, 38.0));
        if widgets::button_at(ui, th, sr, BtnKind::Primary, "Save key", None, None, BtnSize::Md, !has_key, "api-save").clicked() && has_key {
            c.st.settings_api_input = key.clone();
            c.acts.push(Action::SaveApiKey);
        }
        c.st.settings_api_input = key.clone();
        let tr = Rect::from_min_size(Pos2::new(r.left() + 16.0, fr.bottom() + 10.0), Vec2::new(104.0, 30.0));
        if widgets::button_at(ui, th, tr, BtnKind::Secondary, "Test key", Some(Icon::Zap), None, BtnSize::Sm, !has_key || testing, "api-test").clicked() && has_key && !testing {
            c.st.settings_api_input = key.clone();
            c.acts.push(Action::TestApiKey);
        }
        ui.painter().label_at(Pos2::new(tr.right() + 12.0, tr.center().y), Align2::LEFT_CENTER, "1.35s simulated call to OpenRouter", font(Weight::Regular, 11.5), pal.text_muted);
        // Result line
        let ry = fr.bottom() + 52.0;
        match &c.st.api_test {
            AsyncTest::Idle => {
                ui.painter().label_at(Pos2::new(r.left() + 16.0, ry), Align2::LEFT_CENTER, "Keys start with sk-or-. MARS never logs or syncs your key.", font(Weight::Regular, 12.0), pal.text_muted);
            }
            AsyncTest::Testing { .. } => {
                widgets::asterisk(ui, th, Pos2::new(r.left() + 16.0 + 8.0, ry), 15.0, c.now, true, None);
                ui.painter().label_at(Pos2::new(r.left() + 16.0 + 24.0, ry), Align2::LEFT_CENTER, "Checking the key with OpenRouter…", font(Weight::Regular, 12.5), pal.text_secondary);
            }
            AsyncTest::Ok { latency_ms } => {
                icons::paint_at(ui, Icon::CircleCheck, Pos2::new(r.left() + 16.0 + 8.0, ry), 16.0, pal.success);
                ui.painter().label_at(Pos2::new(r.left() + 16.0 + 24.0, ry), Align2::LEFT_CENTER, &format!("Key works · responded in {latency_ms} ms"), font(Weight::Medium, 12.5), pal.success);
            }
            AsyncTest::Err { message } => {
                let g = ui.painter().layout_job(markdown::plain_job(message, font(Weight::Regular, 12.0), pal.danger, col_w - 32.0 - 26.0, 1.45, 12.0));
                let top = ry - g.size().y * 0.5;
                icons::paint_at(ui, Icon::CircleAlert, Pos2::new(r.left() + 16.0 + 8.0, top + 9.0), 16.0, pal.danger);
                ui.painter().galley(Pos2::new(r.left() + 16.0 + 24.0, top), g, pal.danger);
            }
        }
    }
    ui.add_space(18.0);

    section(ui, th, "Default model", col_w);
    let def = c.st.settings.default_model.clone();
    for m in MODELS {
        let h = 76.0;
        let r = panel(ui, th, col_w, h, None, Some(if m.id == def { alpha(pal.clay, 0.7) } else { pal.border }));
        let id = Id::new(("model-row", m.id));
        let resp = ui.interact(r, id, Sense::click());
        let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
        if hv > 0.0 {
            ui.painter().rect_filled(r.shrink(1.0), 11.0, with_alpha(pal.bg_hover, hv * 0.5));
        }
        let radio = Pos2::new(r.left() + 16.0 + 9.0, r.top() + 22.0);
        if m.id == def {
            ui.painter().circle_filled(radio, 9.0, c_accent(th));
            ui.painter().circle_filled(radio, 3.5, Color32::WHITE);
        } else {
            ui.painter().circle_stroke(radio, 8.5, Stroke::new(1.5, pal.border_strong));
        }
        ui.painter().label_at(Pos2::new(r.left() + 46.0, r.top() + 22.0), Align2::LEFT_CENTER, m.name, font(Weight::SemiBold, 14.0), pal.text_primary);
        let nw = ui.painter().measure(m.name, font(Weight::SemiBold, 14.0)).x;
        let tone = match m.tier {
            ModelTier::Free => PillTone::Success,
            ModelTier::Paid => PillTone::Warning,
            ModelTier::Local => PillTone::Info,
        };
        widgets::pill_at(ui, th, Pos2::new(r.left() + 46.0 + nw + 10.0, r.top() + 22.0), Align2::LEFT_CENTER, m.tier.label(), tone, None, false, 10.5);
        ui.painter().label_at(Pos2::new(r.right() - 16.0, r.top() + 22.0), Align2::RIGHT_CENTER, m.price, font(Weight::Medium, 12.0), pal.text_secondary);
        ui.painter().label_at(Pos2::new(r.left() + 46.0, r.top() + 42.0), Align2::LEFT_CENTER, &format!("{} · {} context", m.provider, m.context), font(Weight::Regular, 12.0), pal.text_secondary);
        let note = ui.painter().ellipsize(m.note, font(Weight::Regular, 12.0), col_w - 46.0 - 16.0);
        ui.painter().label_at(Pos2::new(r.left() + 46.0, r.top() + 59.0), Align2::LEFT_CENTER, &note, font(Weight::Regular, 12.0), pal.text_muted);
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() && m.id != def {
            c.acts.push(Action::SetDefaultModel(m.id.to_string()));
        }
        ui.add_space(8.0);
    }
    ui.add_space(10.0);
    toggle_row(ui, c, col_w, "Allow paid models", "Let tasks run on paid models without a separate consent step for each task.", c.st.settings.allow_paid, SettingChange::AllowPaid(!c.st.settings.allow_paid), "allow-paid");
    toggle_row(ui, c, col_w, "Free-first routing", "Try free routes first, even when a paid model is allowed. Free and local routes never cost money.", c.st.settings.free_first, SettingChange::FreeFirst(!c.st.settings.free_first), "free-first");
    if show(c, DetailLevel::Complete) {
        ui.add_space(18.0);
        section(ui, th, "Advanced models", col_w);
        toggle_row(ui, c, col_w, "Stream replies", "Show a reply while it is written. Turn off to show each reply only when it is complete.", c.st.settings.stream_replies, SettingChange::StreamReplies(!c.st.settings.stream_replies), "stream-replies");
        let esel = match c.st.settings.default_effort.as_str() {
            "low" => 0,
            "high" => 2,
            _ => 1,
        };
        if let Some(i) = choice_row(ui, c, col_w, "Default effort", "How hard new chats think before they answer. You can change this per chat.", &["Low", "Standard", "High"], esel, "default-effort") {
            c.acts.push(Action::SetSetting(SettingChange::DefaultEffort(["low", "standard", "high"][i].to_string())));
        }
    }
}

// ---------------------------------------------------------------------------
// Agent & sandbox
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Local host (X0/X1)
// ---------------------------------------------------------------------------

fn host_pill_tone(status: &str) -> PillTone {
    match status {
        "completed" => PillTone::Success,
        "running" => PillTone::Brand,
        "failed" => PillTone::Danger,
        "paused" => PillTone::Warning,
        _ => PillTone::Neutral,
    }
}

fn tab_host(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let host = c.st.host.clone();
    let last_action = c.st.host_last_action.clone();
    let connected = matches!(host, HostUi::Connected { .. });
    let has_client = c.st.host_client.is_some();

    // ---- Connection status ----
    section(ui, th, "Local host connection", col_w);
    let r = panel(ui, th, col_w, 96.0, None, None);
    let (ic, col, title, body) = match &host {
        HostUi::Offline => (
            Icon::Monitor,
            pal.text_muted,
            "Not connected".to_string(),
            "Connect to the local MARS host to list, start and watch real Outposts here. The bearer token stays in the 0600 connection file and never enters logs, toasts or state.".to_string(),
        ),
        HostUi::Connected { owner_id, project_id, workspace_label } => (
            Icon::CircleCheck,
            pal.success,
            "Connected to the local host".to_string(),
            format!("{} · {} · {}", host_clean_text(owner_id, 48), host_clean_text(project_id, 48), host_clean_text(workspace_label, 48)),
        ),
        HostUi::Failed(msg) => (Icon::CircleStop, pal.danger, "Connection failed".to_string(), host_clean_text(msg, 220)),
    };
    icons::paint_at(ui, ic, Pos2::new(r.left() + 16.0 + 10.0, r.top() + 26.0), 21.0, col);
    ui.painter().label_at(Pos2::new(r.left() + 48.0, r.top() + 26.0), Align2::LEFT_CENTER, &title, font(Weight::SemiBold, 14.0), pal.text_primary);
    let g = ui.painter().layout_job(markdown::plain_job(&body, font(Weight::Regular, 12.5), pal.text_secondary, col_w - 48.0 - 16.0 - 104.0, 1.45, 12.5));
    ui.painter().galley(Pos2::new(r.left() + 48.0, r.top() + 40.0), g, pal.text_secondary);
    let (tone, plabel) = match &host {
        HostUi::Offline => (PillTone::Outline, "Offline"),
        HostUi::Connected { .. } => (PillTone::Success, "Connected"),
        HostUi::Failed(_) => (PillTone::Danger, "Failed"),
    };
    widgets::pill_at(ui, th, Pos2::new(r.right() - 16.0, r.top() + 26.0), Align2::RIGHT_CENTER, plabel, tone, None, true, 11.5);
    if let Some(msg) = &last_action {
        ui.add_space(8.0);
        let short = host_clean_text(msg, 200);
        para(ui, col_w - 4.0, &short, 12.0, pal.text_muted, Weight::Regular, 1.4);
    }
    ui.add_space(12.0);

    // ---- Connection file ----
    section(ui, th, "Connection file", col_w);
    let pr = panel(ui, th, col_w, 104.0, None, None);
    let original_path = std::mem::take(&mut c.st.host_connection_path);
    let mut path = original_path.clone();
    let fr = Rect::from_min_size(Pos2::new(pr.left() + 16.0, pr.top() + 16.0), Vec2::new(col_w - 32.0, 38.0));
    let _ = widgets::text_field_at(ui, th, fr, &mut path, FieldOpts::new("host-connection-path", "~/.mars/connection.json").leading(Icon::Monitor).height(38.0));
    c.st.host_connection_path = path.clone();
    if path != original_path {
        c.acts.push(Action::HostSetPath(path));
    }
    let hint = "Start the local host with `bun packages/workbench/scripts/demo-host.ts --connection <path>`, then Connect. MARS reads the 0600 file only when you ask.";
    let hg = ui.painter().layout_job(markdown::plain_job(hint, font(Weight::Regular, 12.0), pal.text_muted, col_w - 32.0, 1.4, 12.0));
    ui.painter().galley(Pos2::new(pr.left() + 16.0, fr.bottom() + 8.0), hg, pal.text_muted);
    ui.add_space(10.0);

    // ---- Connection actions ----
    let br = panel(ui, th, col_w, 54.0, None, None);
    let connect_label = if connected { "Reconnect" } else { "Connect" };
    let w1 = widgets::button_width(ui, th, BtnKind::Primary, connect_label, Some(Icon::Play), None, BtnSize::Sm);
    let w2 = widgets::button_width(ui, th, BtnKind::Secondary, "Disconnect", Some(Icon::CircleStop), None, BtnSize::Sm);
    let w3 = widgets::button_width(ui, th, BtnKind::Secondary, "Refresh", Some(Icon::RefreshCw), None, BtnSize::Sm);
    let mut bx = br.left() + 14.0;
    let c_rect = Rect::from_min_size(Pos2::new(bx, br.center().y - 15.0), Vec2::new(w1, 30.0));
    if widgets::button_at(ui, th, c_rect, BtnKind::Primary, connect_label, Some(Icon::Play), None, BtnSize::Sm, false, "host-connect").clicked() {
        c.acts.push(Action::HostConnect);
    }
    bx += w1 + 8.0;
    let d_rect = Rect::from_min_size(Pos2::new(bx, br.center().y - 15.0), Vec2::new(w2, 30.0));
    if widgets::button_at(ui, th, d_rect, BtnKind::Secondary, "Disconnect", Some(Icon::CircleStop), None, BtnSize::Sm, !connected && !has_client, "host-disconnect").clicked() {
        c.acts.push(Action::HostDisconnect);
    }
    bx += w2 + 8.0;
    let r_rect = Rect::from_min_size(Pos2::new(bx, br.center().y - 15.0), Vec2::new(w3, 30.0));
    if widgets::button_at(ui, th, r_rect, BtnKind::Secondary, "Refresh", Some(Icon::RefreshCw), None, BtnSize::Sm, !has_client, "host-refresh").clicked() {
        c.acts.push(Action::HostRefresh);
    }
    let note_w = (col_w - (r_rect.right() - br.left()) - 28.0).max(0.0);
    let note = ui.painter().ellipsize("Watches events every second while connected.", font(Weight::Regular, 11.5), note_w);
    ui.painter().label_at(Pos2::new(r_rect.right() + 12.0, br.center().y), Align2::LEFT_CENTER, &note, font(Weight::Regular, 11.5), pal.text_muted);

    // ---- New Outpost on the host ----
    ui.add_space(16.0);
    section(ui, th, "New Outpost on the host", col_w);
    let nr = panel(ui, th, col_w, 62.0, None, None);
    let original_draft = std::mem::take(&mut c.st.host_draft);
    let mut draft = original_draft.clone();
    let cw = widgets::button_width(ui, th, BtnKind::Primary, "Create Outpost", Some(Icon::Plus), None, BtnSize::Sm);
    let df = Rect::from_min_size(Pos2::new(nr.left() + 14.0, nr.center().y - 19.0), Vec2::new(col_w - 28.0 - 10.0 - cw, 38.0));
    let _ = widgets::text_field_at(ui, th, df, &mut draft, FieldOpts::new("host-draft", "What should the Rover do on the host?").height(38.0));
    let can_create = connected && has_client && !draft.trim().is_empty();
    c.st.host_draft = draft.clone();
    if draft != original_draft {
        c.acts.push(Action::HostSetDraft(draft));
    }
    let cr = Rect::from_min_size(Pos2::new(df.right() + 10.0, nr.center().y - 15.0), Vec2::new(cw, 30.0));
    if widgets::button_at(ui, th, cr, BtnKind::Primary, "Create Outpost", Some(Icon::Plus), None, BtnSize::Sm, !can_create, "host-create").clicked() && can_create {
        c.acts.push(Action::HostCreateTask);
    }

    // ---- Outposts on the host ----
    ui.add_space(16.0);
    section(ui, th, "Outposts on the host", col_w);
    let tasks = c.st.host_tasks.clone();
    if tasks.is_empty() {
        let er = panel(ui, th, col_w, 64.0, None, None);
        let empty = if connected { "No Outposts yet. Create one above." } else { "Connect to list real Outposts from the local host." };
        ui.painter().label_at(Pos2::new(er.left() + 16.0, er.center().y), Align2::LEFT_CENTER, empty, font(Weight::Regular, 12.5), pal.text_secondary);
    } else {
        for t in &tasks {
            let selected = c.st.host_selected.as_deref() == Some(t.task_id.as_str());
            let accent = if pal.dark { pal.clay } else { pal.brand };
            let fill = if selected { mix(pal.bg_card, accent, 0.10) } else { pal.bg_card };
            let border = if selected { accent } else { card_line(pal) };
            let r = panel(ui, th, col_w, 56.0, Some(fill), Some(border));
            let resp = ui.interact(r, Id::new(("host-task-row", &t.task_id)), Sense::click());
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            let title = host_clean_text(&t.title(), 64);
            let title = ui.painter().ellipsize(&title, font(Weight::Medium, 13.5), col_w - 36.0 - 108.0);
            ui.painter().label_at(Pos2::new(r.left() + 16.0, r.center().y - 9.0), Align2::LEFT_CENTER, &title, font(Weight::Medium, 13.5), pal.text_primary);
            let sub = host_clean_text(&format!("{} · rev {}", t.task_id, t.revision), 96);
            ui.painter().label_at(Pos2::new(r.left() + 16.0, r.center().y + 9.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 11.5), pal.text_muted);
            widgets::pill_at(ui, th, Pos2::new(r.right() - 16.0, r.center().y), Align2::RIGHT_CENTER, &host_clean_text(&t.status, 16), host_pill_tone(&t.status), None, false, 11.0);
            if resp.clicked() {
                c.acts.push(Action::HostSelectTask(t.task_id.clone()));
            }
            ui.add_space(6.0);
        }
    }

    // ---- Selected Outpost ----
    if let Some(sel) = c.st.host_selected.clone() {
        if let Some(t) = tasks.iter().find(|t| t.task_id == sel).cloned() {
            ui.add_space(14.0);
            section(ui, th, "Selected Outpost", col_w);
            let r = panel(ui, th, col_w, 112.0, None, None);
            let title = host_clean_text(&t.title(), 90);
            let title = ui.painter().ellipsize(&title, font(Weight::SemiBold, 13.5), col_w - 32.0);
            ui.painter().label_at(Pos2::new(r.left() + 16.0, r.top() + 24.0), Align2::LEFT_CENTER, &title, font(Weight::SemiBold, 13.5), pal.text_primary);
            let meta = format!("{} · status {} · revision {}", host_clean_text(&t.task_id, 48), host_clean_text(&t.status, 16), t.revision);
            ui.painter().label_at(Pos2::new(r.left() + 16.0, r.top() + 44.0), Align2::LEFT_CENTER, &meta, font(Weight::Regular, 12.0), pal.text_muted);
            let crit = if t.acceptance_criteria.is_empty() {
                "No acceptance criteria.".to_string()
            } else {
                format!("Criteria: {}", t.acceptance_criteria.iter().take(3).map(|s| host_clean_text(s, 60)).collect::<Vec<_>>().join(" · "))
            };
            let cg = ui.painter().layout_job(markdown::plain_job(&crit, font(Weight::Regular, 12.0), pal.text_secondary, col_w - 32.0, 1.4, 12.0));
            ui.painter().galley(Pos2::new(r.left() + 16.0, r.top() + 62.0), cg, pal.text_secondary);

            // Recent events: type and id only. Payloads are never shown in this list.
            ui.add_space(10.0);
            let events = c.st.host_events.clone();
            let lines: Vec<String> = events.iter().rev().take(8).map(host_event_line).collect();
            let eh = if lines.is_empty() { 48.0 } else { 18.0 + lines.len() as f32 * 20.0 };
            let er = panel(ui, th, col_w, eh, None, None);
            if lines.is_empty() {
                ui.painter().label_at(Pos2::new(er.left() + 16.0, er.center().y), Align2::LEFT_CENTER, "No events yet.", font(Weight::Regular, 12.0), pal.text_muted);
            } else {
                for (i, line) in lines.iter().enumerate() {
                    let text = ui.painter().ellipsize(line, font(Weight::Regular, 11.5), col_w - 32.0);
                    ui.painter().label_at(Pos2::new(er.left() + 16.0, er.top() + 16.0 + i as f32 * 20.0), Align2::LEFT_CENTER, &text, font(Weight::Regular, 11.5), pal.text_secondary);
                }
            }

            // Actions for the selected Outpost. Steer sends the draft above.
            ui.add_space(10.0);
            let ar = panel(ui, th, col_w, 54.0, None, None);
            let status = t.status.as_str();
            let can_start = has_client && status == "pending";
            let can_stop = has_client && matches!(status, "pending" | "running" | "paused");
            let can_steer = has_client && matches!(status, "pending" | "running" | "paused") && !c.st.host_draft.trim().is_empty();
            let w_start = widgets::button_width(ui, th, BtnKind::Primary, "Start", Some(Icon::Play), None, BtnSize::Sm);
            let w_steer = widgets::button_width(ui, th, BtnKind::Secondary, "Steer", Some(Icon::Send), None, BtnSize::Sm);
            let w_stop = widgets::button_width(ui, th, BtnKind::Secondary, "Stop", Some(Icon::Square), None, BtnSize::Sm);
            let mut ax = ar.left() + 14.0;
            let s_rect = Rect::from_min_size(Pos2::new(ax, ar.center().y - 15.0), Vec2::new(w_start, 30.0));
            if widgets::button_at(ui, th, s_rect, BtnKind::Primary, "Start", Some(Icon::Play), None, BtnSize::Sm, !can_start, "host-start").clicked() && can_start {
                c.acts.push(Action::HostStartSelected);
            }
            widgets::tip(&mut c.st.tooltip, ui, "host-start", s_rect, "Start this Outpost on the host with read, write and execute approved.", None);
            ax += w_start + 8.0;
            let st_rect = Rect::from_min_size(Pos2::new(ax, ar.center().y - 15.0), Vec2::new(w_steer, 30.0));
            if widgets::button_at(ui, th, st_rect, BtnKind::Secondary, "Steer", Some(Icon::Send), None, BtnSize::Sm, !can_steer, "host-steer").clicked() && can_steer {
                c.acts.push(Action::HostSteerSelected);
            }
            ax += w_steer + 8.0;
            let sp_rect = Rect::from_min_size(Pos2::new(ax, ar.center().y - 15.0), Vec2::new(w_stop, 30.0));
            if widgets::button_at(ui, th, sp_rect, BtnKind::Secondary, "Stop", Some(Icon::Square), None, BtnSize::Sm, !can_stop, "host-stop").clicked() && can_stop {
                c.acts.push(Action::HostCancelSelected);
            }
            let steer_hint = if c.st.host_draft.trim().is_empty() { "Write a draft above to steer. Start approves read, write and execute." } else { "Steer sends the draft above. Start approves read, write and execute." };
            let hint_w = (col_w - (sp_rect.right() - ar.left()) - 28.0).max(0.0);
            let steer_hint = ui.painter().ellipsize(steer_hint, font(Weight::Regular, 11.5), hint_w);
            ui.painter().label_at(Pos2::new(sp_rect.right() + 12.0, ar.center().y), Align2::LEFT_CENTER, &steer_hint, font(Weight::Regular, 11.5), pal.text_muted);
        }
    }
}

fn tab_bases(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    section(ui, th, "Bases", col_w);
    let desc = "A Base is a computer or GPU that runs work for your Rovers: this computer, another computer with a one-line worker, or a Colab GPU from your Google account.";
    let r = panel(ui, th, col_w, 96.0, None, None);
    let g = ui.painter().layout_job(markdown::plain_job(desc, font(Weight::Regular, 12.5), pal.text_secondary, col_w - 36.0 - 146.0, 1.5, 12.5));
    ui.painter().galley(Pos2::new(r.left() + 18.0, r.top() + 16.0), g, pal.text_secondary);
    let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 124.0, r.center().y - 15.0), Vec2::new(124.0, 30.0));
    if widgets::button_at(ui, th, br, BtnKind::Primary, "Open Bases", Some(Icon::HardDrive), None, BtnSize::Sm, false, "open-bases-tab").clicked() {
        c.acts.push(Action::OpenBases);
    }
    ui.add_space(14.0);
    section(ui, th, "On this computer", col_w);
    for b in c.st.bases.clone() {
        let r = panel(ui, th, col_w, 54.0, None, None);
        ui.painter().label_at(Pos2::new(r.left() + 18.0, r.center().y - 8.0), Align2::LEFT_CENTER, &b.name, font(Weight::Medium, 13.0), pal.text_primary);
        let sub = format!("{} · {} · {}", b.kind.label(), b.status.label(), b.folder);
        let sub = ui.painter().ellipsize(&sub, font(Weight::Regular, 12.0), col_w - 36.0);
        ui.painter().label_at(Pos2::new(r.left() + 18.0, r.center().y + 9.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 12.0), pal.text_muted);
    }
}

fn tab_agent(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    section(ui, th, "Verification sandbox", col_w);
    let ready = c.st.settings.sandbox_ready;
    let checking = c.st.sandbox_check.is_some();
    let r = panel(ui, th, col_w, 92.0, Some(if ready { pal.success_bg } else { pal.warning_bg }), Some(alpha(if ready { pal.success } else { pal.warning }, 0.3)));
    let ic = if ready { Icon::ShieldCheck } else { Icon::ShieldAlert };
    let col = if ready { pal.success } else { pal.warning };
    icons::paint_at(ui, ic, Pos2::new(r.left() + 16.0 + 10.0, r.top() + 26.0), 21.0, col);
    ui.painter().label_at(Pos2::new(r.left() + 48.0, r.top() + 26.0), Align2::LEFT_CENTER, if ready { "Sandbox is ready" } else { "Sandbox is not installed" }, font(Weight::SemiBold, 14.0), pal.text_primary);
    let desc = if ready { "Docker answers on the local endpoint. Checks run in the pinned busybox image with networking disabled." } else { "Install the pinned image so host checks can run. Without it, tasks cannot earn a verdict." };
    let g = ui.painter().layout_job(markdown::plain_job(desc, font(Weight::Regular, 12.5), pal.text_secondary, col_w - 48.0 - 16.0 - 130.0, 1.5, 12.5));
    ui.painter().galley(Pos2::new(r.left() + 48.0, r.top() + 40.0), g, pal.text_secondary);
    let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 118.0, r.top() + 18.0), Vec2::new(118.0, 30.0));
    if ready {
        if widgets::button_at(ui, th, br, BtnKind::Secondary, if checking { "Checking…" } else { "Check again" }, Some(if checking { Icon::LoaderCircle } else { Icon::RefreshCw }), None, BtnSize::Sm, checking, "sb-check").clicked() && !checking {
            c.acts.push(Action::RunSandboxCheck);
        }
    } else if widgets::button_at(ui, th, br, BtnKind::Primary, "Install", Some(Icon::Download), None, BtnSize::Sm, false, "sb-install").clicked() {
        c.acts.push(Action::OpenSetup);
    }
    ui.add_space(16.0);

    section(ui, th, "Checks for new tasks", col_w);
    toggle_row(ui, c, col_w, "Unit tests", "bun test — runs the project's test files in the sandbox.", c.st.settings.check_unit, SettingChange::CheckUnit(!c.st.settings.check_unit), "chk-unit");
    toggle_row(ui, c, col_w, "Typecheck", "tsc --noEmit — stops the task on any type error.", c.st.settings.check_typecheck, SettingChange::CheckTypecheck(!c.st.settings.check_typecheck), "chk-type");
    toggle_row(ui, c, col_w, "Lint", "biome check — style and correctness rules across the project.", c.st.settings.check_lint, SettingChange::CheckLint(!c.st.settings.check_lint), "chk-lint");
    ui.add_space(12.0);

    section(ui, th, "Defaults for new tasks", col_w);
    toggle_row(ui, c, col_w, "Start with Write approved", "New tasks may edit their private workspace copy without a second prompt. Your checkout is never touched.", c.st.settings.approve_write_default, SettingChange::ApproveWriteDefault(!c.st.settings.approve_write_default), "def-write");
    toggle_row(ui, c, col_w, "Start with Execute approved", "New tasks may run the selected host checks in the offline sandbox.", c.st.settings.approve_execute_default, SettingChange::ApproveExecuteDefault(!c.st.settings.approve_execute_default), "def-exec");
    ui.add_space(18.0);
    section(ui, th, "Outpost view", col_w);
    toggle_row(ui, c, col_w, "Let Rovers adapt the view", "A Rover can pick the layout and pin cards for its Outpost. Each change has an Undo, and you can turn this off for one Outpost.", c.st.settings.rover_adapt_view, SettingChange::RoverAdaptView(!c.st.settings.rover_adapt_view), "rover-adapt-view");
    if show(c, DetailLevel::Complete) {
        ui.add_space(18.0);
        section(ui, th, "Advanced sandbox", col_w);
        toggle_row(ui, c, col_w, "Re-check the sandbox at launch", "Check Docker and the pinned image when MARS starts, not only when you ask.", c.st.settings.check_sandbox_on_launch, SettingChange::CheckSandboxOnLaunch(!c.st.settings.check_sandbox_on_launch), "sb-launch");
        toggle_row(ui, c, col_w, "Keep failed task copies", "Keep the private workspace of a failed task so you can inspect it. Turn off to free disk space at once.", c.st.settings.keep_failed_copies, SettingChange::KeepFailedCopies(!c.st.settings.keep_failed_copies), "keep-failed");
    }
    ui.add_space(12.0);

    section(ui, th, "How approvals work", col_w);
    let r = panel(ui, th, col_w, 138.0, None, None);
    let lines = [
        (Icon::Eye, "Read", "Inspect files in the task copy. No changes are made."),
        (Icon::Pencil, "Write", "Edit only the isolated task copy, never your checkout."),
        (Icon::Terminal, "Execute", "Run checks in the sandbox with the network disabled."),
    ];
    for (i, (icon, name, desc)) in lines.iter().enumerate() {
        let yy = r.top() + 24.0 + i as f32 * 38.0;
        icons::paint_at(ui, *icon, Pos2::new(r.left() + 16.0 + 8.0, yy), 16.0, pal.text_secondary);
        ui.painter().label_at(Pos2::new(r.left() + 16.0 + 26.0, yy), Align2::LEFT_CENTER, name, font(Weight::Medium, 13.0), pal.text_primary);
        ui.painter().label_at(Pos2::new(r.left() + 16.0 + 26.0 + 62.0, yy), Align2::LEFT_CENTER, desc, font(Weight::Regular, 12.5), pal.text_secondary);
    }
    ui.add_space(16.0);
    let r = panel(ui, th, col_w, 62.0, None, None);
    let br1 = Rect::from_min_size(Pos2::new(r.left() + 14.0, r.center().y - 15.0), Vec2::new(176.0, 30.0));
    if widgets::button_at(ui, th, br1, BtnKind::Secondary, "Reinstall components…", Some(Icon::Package), None, BtnSize::Sm, false, "agent-reinstall").clicked() {
        c.acts.push(Action::OpenSetup);
    }
    ui.painter().label_at(Pos2::new(br1.right() + 12.0, r.center().y), Align2::LEFT_CENTER, "Re-runs the five-step setup from scratch.", font(Weight::Regular, 12.0), pal.text_muted);
}

// ---------------------------------------------------------------------------
// Extensions
// ---------------------------------------------------------------------------

fn tab_extensions(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    section(ui, th, "Catalog", col_w);
    for k in [ExtKind::Mcp, ExtKind::Skill, ExtKind::Plugin] {
        let exts: Vec<Extension> = c.st.extensions.iter().filter(|e| e.kind == k).cloned().collect();
        let installed = exts.iter().filter(|e| e.installed).count();
        let r = panel(ui, th, col_w, 62.0, None, None);
        let (tbg, tfg) = (pal.neutral_bg, pal.text_secondary);
        ui.painter().rect_filled(Rect::from_min_size(Pos2::new(r.left() + 14.0, r.center().y - 17.0), Vec2::splat(34.0)), 9.0, tbg);
        let ic = match k {
            ExtKind::Mcp => Icon::Plug,
            ExtKind::Skill => Icon::WandSparkles,
            ExtKind::Plugin => Icon::Puzzle,
        };
        icons::paint_at(ui, ic, Pos2::new(r.left() + 14.0 + 17.0, r.center().y), 17.0, tfg);
        ui.painter().label_at(Pos2::new(r.left() + 60.0, r.center().y - 8.0), Align2::LEFT_CENTER, k.plural(), font(Weight::Medium, 13.5), pal.text_primary);
        ui.painter().label_at(Pos2::new(r.left() + 60.0, r.center().y + 9.0), Align2::LEFT_CENTER, &format!("{installed} of {} installed · verified by digest", exts.len()), font(Weight::Regular, 12.0), pal.text_muted);
        let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 86.0, r.center().y - 15.0), Vec2::new(86.0, 30.0));
        if widgets::button_at(ui, th, br, BtnKind::Secondary, "Manage", None, Some(Icon::ArrowRight), BtnSize::Sm, false, format!("ext-manage-{}", k.label())).clicked() {
            c.acts.push(Action::GoCustomize(k));
            c.acts.push(Action::CloseSettings);
        }
        ui.add_space(8.0);
    }
    ui.add_space(14.0);
    section(ui, th, "Installed", col_w);
    let installed: Vec<Extension> = c.st.extensions.iter().filter(|e| e.installed).cloned().collect();
    if installed.is_empty() {
        let r = panel(ui, th, col_w, 70.0, None, None);
        ui.painter().label_at(Pos2::new(r.left() + 16.0, r.center().y), Align2::LEFT_CENTER, "Nothing is installed. Add servers, skills or plugins from Customize.", font(Weight::Regular, 12.5), pal.text_secondary);
        return;
    }
    for e in &installed {
        let r = panel(ui, th, col_w, 54.0, None, None);
        ui.painter().label_at(Pos2::new(r.left() + 16.0, r.center().y - 8.0), Align2::LEFT_CENTER, &e.name, font(Weight::Medium, 13.0), pal.text_primary);
        let sub = format!("{} · v{} · {}", e.kind.label(), e.version, if e.expired { "expired" } else { "enabled" });
        ui.painter().label_at(Pos2::new(r.left() + 16.0, r.center().y + 9.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 11.5), if e.expired { pal.warning } else { pal.text_muted });
        let sr = Rect::from_center_size(Pos2::new(r.right() - 16.0 - 19.0, r.center().y), Vec2::new(38.0, 22.0));
        if widgets::switch_at(ui, th, sr, true, false, format!("setext-{}", e.id)).clicked() {
            c.acts.push(Action::ToggleExtension(e.id.clone()));
        }
        ui.add_space(6.0);
    }
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

fn tab_notifications(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    section(ui, th, "Notify me when", col_w);
    toggle_row(ui, c, col_w, "A task finishes", "Show a toast with a shortcut to the changes, checks or log.", c.st.settings.notify_task_finished, SettingChange::NotifyTaskFinished(!c.st.settings.notify_task_finished), "notify-finished");
    toggle_row(ui, c, col_w, "A task needs my approval", "Tell me when a task is waiting for a go-ahead or a decision.", c.st.settings.notify_needs_you, SettingChange::NotifyNeedsYou(!c.st.settings.notify_needs_you), "notify-needs");
    toggle_row(ui, c, col_w, "An update is ready", "Show the update pill in the title bar when a new version is ready.", c.st.settings.notify_updates, SettingChange::NotifyUpdates(!c.st.settings.notify_updates), "notify-updates");
    toggle_row(ui, c, col_w, "Play a sound", "Play a quiet chime with each notification. Sounds still follow the system volume.", c.st.settings.notify_sound, SettingChange::NotifySound(!c.st.settings.notify_sound), "notify-sound");
    ui.add_space(14.0);
    let r = panel(ui, th, col_w, 64.0, None, None);
    ui.painter().label_at(Pos2::new(r.left() + 16.0, r.center().y), Align2::LEFT_CENTER, "Toasts pause their timer while you hover them.", font(Weight::Regular, 12.5), pal.text_secondary);
    let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 158.0, r.center().y - 15.0), Vec2::new(158.0, 30.0));
    if widgets::button_at(ui, th, br, BtnKind::Secondary, "Send test notification", Some(Icon::Bell), None, BtnSize::Sm, false, "notify-test").clicked() {
        c.acts.push(Action::SendTestNotification);
    }
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

fn tab_shortcuts(ui: &mut Ui, th: &Theme, col_w: f32) {
    let pal = &th.pal;
    for (group, rows) in shortcut_groups() {
        let (gr, _) = ui.allocate_exact_size(Vec2::new(col_w, 28.0), Sense::hover());
        ui.painter().label_at(Pos2::new(gr.left(), gr.bottom() - 10.0), Align2::LEFT_CENTER, group, font(Weight::SemiBold, 12.5), pal.text_secondary);
        let h = rows.len() as f32 * 34.0 + 12.0;
        let r = panel(ui, th, col_w, h, None, None);
        for (i, (label, keys)) in rows.iter().enumerate() {
            let yy = r.top() + 6.0 + i as f32 * 34.0 + 17.0;
            ui.painter().label_at(Pos2::new(r.left() + 16.0, yy), Align2::LEFT_CENTER, *label, font(Weight::Regular, 13.0), pal.text_primary);
            // keys separated by "+" or space: render each token as a kbd chip
            let toks: Vec<&str> = if keys.contains(' ') { keys.split(' ').collect() } else { keys.split('+').collect() };
            let mut kx = r.right() - 16.0;
            for tok in toks.iter().rev() {
                let kw = widgets::kbd_width(ui, tok);
                kx -= kw;
                widgets::kbd_at(ui, th, Pos2::new(kx + kw * 0.5, yy), Align2::CENTER_CENTER, tok, false);
                kx -= 4.0;
            }
        }
        ui.add_space(12.0);
    }
}

// ---------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------

fn tab_privacy(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    section(ui, th, "What leaves this computer", col_w);
    let r = panel(ui, th, col_w, 148.0, None, None);
    let lines = [
        (Icon::HardDrive, "Chats, tasks, artifacts and settings stay on disk.", "Stored under your user data folder. Deleting the app removes them."),
        (Icon::Globe, "Nothing is sent unless you pick a model route.", "Free demo replies are generated locally. A saved key stays in the OS keychain."),
        (Icon::Eye, "No analytics, no telemetry, no tracking pixels.", "MARS never records what you type for product analytics."),
    ];
    for (i, (icon, title, desc)) in lines.iter().enumerate() {
        let yy = r.top() + 26.0 + i as f32 * 44.0;
        icons::paint_at(ui, *icon, Pos2::new(r.left() + 16.0 + 9.0, yy), 17.0, pal.text_secondary);
        ui.painter().label_at(Pos2::new(r.left() + 50.0, yy - 8.0), Align2::LEFT_CENTER, *title, font(Weight::Medium, 13.0), pal.text_primary);
        ui.painter().label_at(Pos2::new(r.left() + 50.0, yy + 9.0), Align2::LEFT_CENTER, *desc, font(Weight::Regular, 12.0), pal.text_muted);
    }
    ui.add_space(16.0);

    section(ui, th, "Your data", col_w);
    let r = panel(ui, th, col_w, 62.0, None, None);
    let b1 = Rect::from_min_size(Pos2::new(r.left() + 14.0, r.center().y - 15.0), Vec2::new(140.0, 30.0));
    if widgets::button_at(ui, th, b1, BtnKind::Secondary, "Export my data", Some(Icon::Download), None, BtnSize::Sm, false, "priv-export").clicked() {
        c.acts.push(Action::ExportData);
    }
    let b2 = Rect::from_min_size(Pos2::new(b1.right() + 8.0, r.center().y - 15.0), Vec2::new(158.0, 30.0));
    if widgets::button_at(ui, th, b2, BtnKind::Secondary, "Copy diagnostics", Some(Icon::Copy), None, BtnSize::Sm, false, "priv-diag").clicked() {
        c.acts.push(Action::CopyDiagnostics);
    }
    let b3 = Rect::from_min_size(Pos2::new(b2.right() + 8.0, r.center().y - 15.0), Vec2::new(160.0, 30.0));
    if widgets::button_at(ui, th, b3, BtnKind::DangerGhost, "Delete all chats…", Some(Icon::Trash2), None, BtnSize::Sm, false, "priv-delete").clicked() {
        c.acts.push(Action::AskDeleteAllChats);
    }
    if show(c, DetailLevel::Balanced) {
        ui.add_space(16.0);
        section(ui, th, "Local data", col_w);
        toggle_row(ui, c, col_w, "Save drafts automatically", "Keep what you type in a chat draft until you send it.", c.st.settings.save_drafts, SettingChange::SaveDrafts(!c.st.settings.save_drafts), "save-drafts");
        if show(c, DetailLevel::Complete) {
            let hsel = match c.st.settings.history_days {
                30 => 0,
                365 => 2,
                _ => 1,
            };
            if let Some(i) = choice_row(ui, c, col_w, "Keep Outpost history", "Outposts older than this are removed from the list when you change the limit.", &["30 days", "90 days", "1 year"], hsel, "history-days") {
                c.acts.push(Action::SetSetting(SettingChange::HistoryDays([30, 90, 365][i])));
            }
        }
    }
    ui.add_space(16.0);

    section(ui, th, "API key", col_w);
    let r = panel(ui, th, col_w, 62.0, None, None);
    let status = if c.st.settings.api_key_saved { format!("Key saved · sk-or-…{}", c.st.settings.api_key_last4) } else { "No key saved".to_string() };
    let tone = if c.st.settings.api_key_saved { pal.success } else { pal.text_secondary };
    icons::paint_at(ui, Icon::KeyRound, Pos2::new(r.left() + 16.0 + 8.0, r.center().y), 16.0, tone);
    ui.painter().label_at(Pos2::new(r.left() + 16.0 + 24.0, r.center().y), Align2::LEFT_CENTER, &status, font(Weight::Medium, 13.0), pal.text_primary);
    if c.st.settings.api_key_saved {
        let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 92.0, r.center().y - 15.0), Vec2::new(92.0, 30.0));
        if widgets::button_at(ui, th, br, BtnKind::DangerGhost, "Remove key", None, None, BtnSize::Sm, false, "priv-rm-key").clicked() {
            c.acts.push(Action::ClearApiKey);
        }
    }
    ui.add_space(10.0);
}

// ---------------------------------------------------------------------------
// About
// ---------------------------------------------------------------------------

fn tab_about(ui: &mut Ui, c: &mut Ctx, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let r = panel(ui, th, col_w, 104.0, None, None);
    let tile = Rect::from_min_size(Pos2::new(r.left() + 20.0, r.top() + 22.0), Vec2::splat(52.0));
    crate::app::sidebar::logo_tile(ui, th, tile.center(), 52.0);
    ui.painter().label_at(Pos2::new(tile.right() + 16.0, r.top() + 42.0), Align2::LEFT_CENTER, "MARS Desktop", font(Weight::SemiBold, 19.0), pal.text_primary);
    ui.painter().label_at(Pos2::new(tile.right() + 16.0, r.top() + 66.0), Align2::LEFT_CENTER, &format!("Version {CURRENT_VERSION} · built with Rust and egui"), font(Weight::Regular, 12.5), pal.text_secondary);
    let br = Rect::from_min_size(Pos2::new(r.right() - 20.0 - 150.0, r.center().y - 16.0), Vec2::new(150.0, 32.0));
    if widgets::button_at(ui, th, br, BtnKind::Primary, "Check for updates", Some(Icon::CircleArrowUp), None, BtnSize::Sm, false, "about-update").clicked() {
        c.acts.push(Action::OpenUpdate);
    }
    ui.add_space(16.0);
    section(ui, th, "Release channel", col_w);
    let sel = if c.st.settings.update_channel == UpdateChannel::Beta { 1 } else { 0 };
    if let Some(i) = choice_row(ui, c, col_w, "Updates", "Stable ships tested builds. Beta adds early features sooner.", &["Stable", "Beta"], sel, "update-channel") {
        c.acts.push(Action::SetSetting(SettingChange::UpdateChannel(if i == 0 { UpdateChannel::Stable } else { UpdateChannel::Beta })));
    }
    if show(c, DetailLevel::Complete) {
        toggle_row(ui, c, col_w, "Download updates automatically", "Fetch a new version in the background when the title bar shows an update. Installing still asks first.", c.st.settings.auto_update_download, SettingChange::AutoUpdateDownload(!c.st.settings.auto_update_download), "auto-download");
    }
    ui.add_space(16.0);
    section(ui, th, "Credits and licenses", col_w);
    let r = panel(ui, th, col_w, 196.0, None, None);
    let credits = [
        ("Design tokens", "MARS Shell token table (apps/shell/src/renderer/shell.css); layout patterns reference open-claude-ui (MIT)."),
        ("Icons", "Lucide 0.545.0 (ISC License)."),
        ("Typefaces", "Manrope, Inter, Barlow Condensed, IBM Plex Mono and Noto Emoji (SIL OFL 1.1)."),
    ];
    for (i, (k, v)) in credits.iter().enumerate() {
        let yy = r.top() + 16.0 + i as f32 * 58.0;
        ui.painter().label_at(Pos2::new(r.left() + 16.0, yy + 8.0), Align2::LEFT_CENTER, *k, font(Weight::Medium, 12.5), pal.text_primary);
        let g = ui.painter().layout_job(markdown::plain_job(v, font(Weight::Regular, 12.0), pal.text_muted, col_w - 32.0, 1.45, 12.0));
        ui.painter().galley(Pos2::new(r.left() + 16.0, yy + 20.0), g, pal.text_muted);
    }
    ui.add_space(14.0);
    let _ = (mono(12.0), PillTone::Neutral);
}

#[cfg(test)]
mod tests {
    use super::seg_fit;

    #[test]
    fn seg_fit_gives_each_label_room() {
        // "Artifacts" (about 51 px SemiBold) in a 4-option row must not crowd its neighbours.
        let w = seg_fit(51.1, 4, 196.0);
        assert!(w >= (51.1 + 18.0) * 4.0 + 5.0 - 0.01, "four-option row stays roomy: {w}");
        // Short labels keep the 196 px floor.
        assert_eq!(seg_fit(30.0, 3, 196.0), 196.0);
        // Wide labels grow the control instead of spilling out.
        assert!(seg_fit(85.4, 3, 196.0) >= (85.4 + 18.0) * 3.0 + 5.0 - 0.01);
    }
}
