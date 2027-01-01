//! Application shell: window chrome, title bar, sidebar, global shortcuts
//! and the root frame that hosts every view and overlay.

use std::time::Duration;

use egui::{Align, Align2, Color32, CornerRadius, CursorIcon, Id, Key, Layout, Modifiers, Pos2, Rect, Sense, Stroke, Ui, UiBuilder, Vec2, ViewportCommand};

use crate::icons::{self, Icon};
use crate::model::*;
use crate::overlays;
use crate::state::*;
use crate::theme::{with_alpha, alpha, font, layout, mix, radius, Theme, ThemePref, Weight};
use crate::views;
use crate::widgets::{self, BtnKind, BtnSize, Paint};

/// Per-frame drawing context. Views push [`Action`] values; the root loop
/// applies them after all layers have drawn.
pub struct C<'a> {
    pub st: &'a mut AppState,
    pub th: &'a Theme,
    pub acts: &'a mut Vec<Action>,
    pub now: f64,
}

impl C<'_> {
    /// Readable accent for icons and small marks on light and dark surfaces.
    pub fn accent(&self) -> Color32 {
        if self.th.dark() { self.th.pal.clay } else { self.th.pal.brand }
    }
    pub fn push(&mut self, a: Action) {
        self.acts.push(a);
    }
}

pub struct MarsApp {
    pub st: AppState,
    pub system_dark: bool,
    pub th: Theme,
    styled_dark: Option<bool>,
    pub restart_requested: bool,
}

impl MarsApp {
    pub fn new(system_dark: bool) -> Self {
        let st = AppState::new_demo();
        let th = Theme::new(st.settings.theme, system_dark);
        Self { st, system_dark, th, styled_dark: None, restart_requested: false }
    }

    pub fn new_headless() -> Self {
        Self::new(false)
    }

    pub fn sync_theme(&mut self) {
        let want = Theme::new(self.st.settings.theme, self.system_dark);
        if want.pal != self.th.pal || want.pref != self.th.pref {
            self.th = want;
            self.styled_dark = None;
        }
    }

    fn ensure_ctx(&mut self, ctx: &egui::Context) {
        let installed = ctx.data(|d| d.get_temp::<bool>(Id::new("mars.fonts")).unwrap_or(false));
        if !installed {
            crate::theme::install_fonts(ctx);
            ctx.data_mut(|d| d.insert_temp(Id::new("mars.fonts"), true));
            self.styled_dark = None;
        }
        if self.styled_dark != Some(self.th.dark()) {
            widgets::apply_egui_style(ctx, &self.th, self.st.settings.font_scale);
            self.styled_dark = Some(self.th.dark());
        }
    }

    /// Advance simulated engines (call once per frame from the window loop).
    pub fn tick(&mut self, now: f64) {
        self.st.tick(now);
        if self.st.update.restart_requested {
            self.restart_requested = true;
            self.st.update.restart_requested = false;
        }
        self.sync_theme();
    }

    /// Draw the whole application into the context's root UI.
    pub fn ui_root(&mut self, ctx: &egui::Context) {
        ctx.root_ui(|root| self.draw_all(ctx, root));
    }

    /// Draw the whole application into an existing root UI (eframe hands one in).
    pub fn draw_all(&mut self, ctx: &egui::Context, root: &mut Ui) {
        self.sync_theme();
        self.ensure_ctx(ctx);
        // Text size preference: scales the whole interface like a browser zoom.
        let zoom = self.st.settings.font_scale.clamp(0.9, 1.15);
        if (ctx.zoom_factor() - zoom).abs() > 0.001 {
            ctx.set_zoom_factor(zoom);
        }
        let now = ctx.input(|i| i.time);
        let screen = ctx.content_rect();
        let mut acts: Vec<Action> = Vec::new();

        // Keyboard focus mode: rings only show after Tab, not after clicks.
        if ctx.input(|i| i.key_pressed(Key::Tab)) {
            widgets::set_kb_mode(ctx, true);
        }
        if ctx.input(|i| i.pointer.any_pressed()) {
            widgets::set_kb_mode(ctx, false);
        }
        shortcuts(ctx, &mut self.st, &mut acts);

        let th = self.th;
        egui::CentralPanel::default().frame(egui::Frame::NONE).show(root, |ui| {
            let full = ui.max_rect();
            let p = ui.painter().clone();
            p.rect_filled(full, 0.0, th.pal.bg_main);
            let sb_w = sidebar_width(&self.st);
            let mut c = C { st: &mut self.st, th: &th, acts: &mut acts, now };
            let sb_rect = Rect::from_min_size(full.min, Vec2::new(sb_w, full.height()));
            sidebar::draw(&mut c, ui, sb_rect, full);
            let main = Rect::from_min_max(Pos2::new(full.left() + sb_w, full.top()), full.max);
            let title_rect = Rect::from_min_size(main.min, Vec2::new(main.width(), layout::TITLEBAR_H));
            titlebar::draw(&mut c, ui, title_rect, full, sb_w);
            let content = Rect::from_min_max(Pos2::new(main.left(), main.top() + layout::TITLEBAR_H), main.max);
            p.hline(main.left()..=main.right(), content.top(), Stroke::new(1.0, th.pal.divider));
            if th.pal.dark {
                // In dark mode the main surface sits one step above the sidebar.
                p.rect_filled(Rect::from_min_max(content.min, Pos2::new(content.left() + 1.0, content.bottom())), 0.0, th.pal.bg_main);
            }
            views::draw(&mut c, ui, content);
            window_edges(ui, full);
        });

        overlays::draw(ctx, &mut self.st, &self.th, &mut acts, now, screen);
        for a in acts.drain(..) {
            self.st.apply(a);
        }
        self.sync_theme();

        if self.st.is_busy() || self.st.menu.is_some() || self.st.palette.is_some() || self.st.dialog.is_some() || self.st.sheet != Sheet::None || self.st.tooltip.is_some() || self.st.right_pane.is_some() && false {
            ctx.request_repaint_after(Duration::from_millis(16));
        } else {
            ctx.request_repaint_after(Duration::from_millis(120));
        }
    }
}

// ---------------------------------------------------------------------------
// Window edges: resize handles on all eight sides
// ---------------------------------------------------------------------------

fn window_edges(ui: &mut Ui, full: Rect) {
    use egui::ResizeDirection as D;
    let t = 5.0;
    let spec: [(Rect, D, CursorIcon); 8] = [
        (Rect::from_min_max(full.left_top(), Pos2::new(full.right() - 10.0, full.top() + t)), D::North, CursorIcon::ResizeNorth),
        (Rect::from_min_max(Pos2::new(full.left() + 10.0, full.bottom() - t), Pos2::new(full.right() - 10.0, full.bottom())), D::South, CursorIcon::ResizeSouth),
        (Rect::from_min_max(full.left_top(), Pos2::new(full.left() + t, full.bottom() - 10.0)), D::West, CursorIcon::ResizeWest),
        (Rect::from_min_max(Pos2::new(full.right() - t, full.top() + 10.0), full.right_bottom()), D::East, CursorIcon::ResizeEast),
        (Rect::from_min_size(full.left_top(), Vec2::splat(10.0)), D::NorthWest, CursorIcon::ResizeNorthWest),
        (Rect::from_min_max(Pos2::new(full.right() - 10.0, full.top()), Pos2::new(full.right(), full.top() + 10.0)), D::NorthEast, CursorIcon::ResizeNorthEast),
        (Rect::from_min_max(Pos2::new(full.left(), full.bottom() - 10.0), Pos2::new(full.left() + 10.0, full.bottom())), D::SouthWest, CursorIcon::ResizeSouthWest),
        (Rect::from_min_max(Pos2::new(full.right() - 10.0, full.bottom() - 10.0), full.right_bottom()), D::SouthEast, CursorIcon::ResizeSouthEast),
    ];
    for (i, (rect, dir, cursor)) in spec.iter().enumerate() {
        if rect.width() <= 0.0 || rect.height() <= 0.0 {
            continue;
        }
        let resp = ui.interact(*rect, Id::new(("mars.edge", i)), Sense::click_and_drag());
        if resp.hovered() || resp.dragged() {
            ui.ctx().set_cursor_icon(*cursor);
        }
        if resp.drag_started() {
            ui.ctx().send_viewport_cmd(ViewportCommand::BeginResize(*dir));
        }
    }
}

// ---------------------------------------------------------------------------
// Global keyboard shortcuts
// ---------------------------------------------------------------------------

fn shortcuts(ctx: &egui::Context, st: &mut AppState, acts: &mut Vec<Action>) {
    if st.palette.is_some() {
        return; // The palette owns the keyboard.
    }
    let typing = ctx.memory(|m| m.focused().is_some());
    let cmd = Modifiers::COMMAND;
    let cmd_shift = Modifiers::COMMAND | Modifiers::SHIFT;
    fn take(i: &mut egui::InputState, m: Modifiers, k: Key, acts: &mut Vec<Action>, a: Action) -> bool {
        if i.consume_key(m, k) {
            acts.push(a);
            true
        } else {
            false
        }
    }
    ctx.input_mut(|i| {
        if take(i, cmd, Key::K, acts, Action::OpenCommandPalette) {
            return;
        }
        // Escape closes the top-most thing, even while typing.
        if i.consume_key(Modifiers::NONE, Key::Escape) {
            if st.menu.is_some() || st.dialog.is_some() || st.sheet != Sheet::None || st.settings_tab.is_some() || st.right_pane.is_some() {
                acts.push(Action::CloseOverlay);
            }
            return;
        }
        if st.any_modal_open() {
            return;
        }
        if take(i, cmd, Key::N, acts, Action::NewChat) {
            return;
        }
        if take(i, cmd, Key::B, acts, Action::ToggleSidebar) {
            return;
        }
        if take(i, cmd, Key::Comma, acts, Action::OpenSettings(SettingsTab::General)) {
            return;
        }
        if take(i, cmd, Key::Slash, acts, Action::OpenShortcuts) {
            return;
        }
        if take(i, cmd_shift, Key::L, acts, Action::ToggleTheme) {
            return;
        }
        if take(i, cmd, Key::Num1, acts, Action::GoHome) {
            return;
        }
        if take(i, cmd, Key::Num2, acts, Action::GoAgent) {
            return;
        }
        if take(i, cmd, Key::Num3, acts, Action::GoArtifacts) {
            return;
        }
        if take(i, cmd, Key::Num4, acts, Action::OpenSettings(SettingsTab::General)) {
            return;
        }
        if take(i, cmd, Key::Num5, acts, Action::GoTeam) {
            return;
        }
        if take(i, cmd, Key::Period, acts, Action::StopStreaming) {
            return;
        }
        if take(i, cmd_shift, Key::A, acts, Action::NewAgentTask) {
            return;
        }
        if !typing && take(i, Modifiers::NONE, Key::Questionmark, acts, Action::OpenShortcuts) {
            return;
        }
    });
}

pub fn sidebar_open(st: &AppState) -> bool {
    st.settings.sidebar_open && !st.settings.focus_mode
}

pub fn sidebar_width(st: &AppState) -> f32 {
    if sidebar_open(st) {
        st.settings.sidebar_width.clamp(layout::SIDEBAR_MIN, layout::SIDEBAR_MAX)
    } else {
        layout::SIDEBAR_COLLAPSED_W
    }
}

// ---------------------------------------------------------------------------
// Title bar
// ---------------------------------------------------------------------------

pub fn view_title(st: &AppState) -> String {
    match &st.view {
        View::Home => String::new(),
        View::Chat(id) => st.chat(id).map(|c| c.title.clone()).unwrap_or_else(|| "Outpost".into()),
        View::Agent => "Agent".into(),
        View::Task(id) => st.task(id).map(|t| t.title.clone()).unwrap_or_else(|| "Task".into()),
        View::Artifacts => "Artifacts".into(),
        View::Customize(k) => format!("Customize · {}", k.plural()),
        View::Team(id) => st.channel(id).map(|c| c.name.clone()).unwrap_or_else(|| "Team".into()),
    }
}

pub fn draw_traffic_lights(ui: &mut Ui, screen: Rect, focused: bool) {
    let y = screen.top() + 22.0;
    let xs = [screen.left() + 20.0, screen.left() + 40.0, screen.left() + 60.0];
    let hit_area = Rect::from_min_max(Pos2::new(screen.left() + 8.0, y - 12.0), Pos2::new(screen.left() + 72.0, y + 12.0));
    let hovering = ui.rect_contains_pointer(hit_area);
    let pal_colors = [(0xFF5F57u32, "Close"), (0xFEBC2E, "Minimize"), (0x28C840, "Maximize")];
    for (i, x) in xs.iter().enumerate() {
        let c = Pos2::new(*x, y);
        let (hex, label) = pal_colors[i];
        let rect = Rect::from_center_size(c, Vec2::splat(12.0));
        let resp = ui.interact(rect.expand(1.0), Id::new(("traffic", i)), Sense::click());
        let base = crate::theme::rgb(hex);
        let fill = if focused { base } else { Color32::from_rgb(0xD9, 0xD7, 0xD1) };
        ui.painter().circle_filled(c, 6.0, fill);
        ui.painter().circle_stroke(c, 5.75, Stroke::new(0.75, alpha(Color32::BLACK, 0.10)));
        if hovering && focused {
            let g = Color32::from_rgb(0x4A, 0x46, 0x40);
            match i {
                0 => {
                    ui.painter().line_segment([c + Vec2::new(-2.6, -2.6), c + Vec2::new(2.6, 2.6)], Stroke::new(1.3, g));
                    ui.painter().line_segment([c + Vec2::new(2.6, -2.6), c + Vec2::new(-2.6, 2.6)], Stroke::new(1.3, g));
                }
                1 => {
                    ui.painter().line_segment([c + Vec2::new(-3.0, 0.0), c + Vec2::new(3.0, 0.0)], Stroke::new(1.3, g));
                }
                _ => {
                    ui.painter().line_segment([c + Vec2::new(0.0, -2.8), c + Vec2::new(0.0, 2.8)], Stroke::new(1.3, g));
                    ui.painter().line_segment([c + Vec2::new(-2.8, 0.0), c + Vec2::new(2.8, 0.0)], Stroke::new(1.3, g));
                }
            }
        }
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::Default);
        }
        if resp.clicked() {
            match i {
                0 => {
                    ui.ctx().send_viewport_cmd(ViewportCommand::Close);
                }
                1 => {
                    ui.ctx().send_viewport_cmd(ViewportCommand::Minimized(true));
                }
                _ => {
                    let max = ui.input(|inp| inp.viewport().maximized.unwrap_or(false));
                    ui.ctx().send_viewport_cmd(ViewportCommand::Maximized(!max));
                }
            }
            let _ = label;
        }
    }
}

mod titlebar {
    use super::*;

    pub fn draw(c: &mut C, ui: &mut Ui, rect: Rect, screen: Rect, sb_w: f32) {
        let th = c.th;
        let p = ui.painter().clone();
        let pal = &th.pal;

        // Window drag on the empty part of the bar.
        let reserved = 250.0;
        let drag_rect = Rect::from_min_max(rect.min, Pos2::new((rect.right() - reserved).max(rect.left()), rect.bottom()));
        let drag = ui.interact(drag_rect, Id::new("mars.titlebar.drag"), Sense::click_and_drag());
        if drag.drag_started() {
            ui.ctx().send_viewport_cmd(ViewportCommand::StartDrag);
        }
        if drag.double_clicked() {
            let max = ui.input(|inp| inp.viewport().maximized.unwrap_or(false));
            ui.ctx().send_viewport_cmd(ViewportCommand::Maximized(!max));
        }

        // Traffic lights (always at the window's top-left; the rail starts below them).
        let focused = ui.input(|i| i.viewport().focused.unwrap_or(true));
        draw_traffic_lights(ui, screen, focused);
        let _ = sb_w;

        // Centered title.
        let title = view_title(c.st);
        if !title.is_empty() {
            let max_w = (rect.width() - 2.0 * (reserved + 20.0)).max(80.0);
            let f = font(Weight::Medium, 12.5);
            let t = p.ellipsize(&title, f.clone(), max_w);
            p.label_at(Pos2::new(rect.center().x, rect.center().y), Align2::CENTER_CENTER, &t, f, pal.text_secondary);
        }

        // Right-hand controls, laid right to left.
        let cy = rect.center().y;
        let mut x = rect.right() - 10.0;
        let btn = 30.0;

        // More menu
        let r = Rect::from_center_size(Pos2::new(x - btn * 0.5, cy), Vec2::splat(btn));
        let resp = widgets::icon_button_at(ui, th, r, Icon::Ellipsis, 17.0, BtnKind::Ghost, c.st.menu.as_ref().map(|m| m.id == "app").unwrap_or(false), "tb-more");
        if resp.clicked() {
            if c.st.menu.as_ref().map(|m| m.id == "app").unwrap_or(false) {
                c.st.menu = None;
            } else {
                open_app_menu(c, Pos2::new(r.right() - 210.0, r.bottom() + 4.0));
            }
        }
        widgets::tip(&mut c.st.tooltip, ui, "tb-more", r, "Menu", None);
        x -= btn + 2.0;

        // Right pane toggle (only when the view can show one).
        let pane_ctx: Option<(View, bool)> = match &c.st.view {
            View::Task(id) => Some((View::Task(id.clone()), matches!(&c.st.right_pane, Some(RightPane::Inspector { task_id, .. }) if task_id == id))),
            View::Chat(id) => {
                if let Some(a) = c.st.artifacts_for_chat(id).first() {
                    let _ = a;
                    Some((View::Chat(id.clone()), matches!(&c.st.right_pane, Some(RightPane::Artifact { chat_id, .. }) if chat_id == id)))
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some((view, active)) = pane_ctx {
            let r = Rect::from_center_size(Pos2::new(x - btn * 0.5, cy), Vec2::splat(btn));
            let resp = widgets::icon_button_at(ui, th, r, Icon::PanelRight, 17.0, BtnKind::Ghost, active, "tb-pane");
            if resp.clicked() {
                if active {
                    c.push(Action::CloseRightPane);
                } else {
                    match view {
                        View::Task(id) => c.push(Action::OpenInspector(id, InspectorTab::Overview)),
                        View::Chat(id) => {
                            if let Some(a) = c.st.artifacts_for_chat(&id).first().map(|a| a.id.clone()) {
                                c.push(Action::OpenArtifact(a, id));
                            }
                        }
                        _ => {}
                    }
                }
            }
            widgets::tip(&mut c.st.tooltip, ui, "tb-pane", r, if active { "Hide side panel" } else { "Show side panel" }, None);
            x -= btn + 2.0;
        }

        // Command palette
        let r = Rect::from_center_size(Pos2::new(x - btn * 0.5, cy), Vec2::splat(btn));
        let resp = widgets::icon_button_at(ui, th, r, Icon::Search, 17.0, BtnKind::Ghost, false, "tb-search");
        if resp.clicked() {
            c.push(Action::OpenCommandPalette);
        }
        widgets::tip(&mut c.st.tooltip, ui, "tb-search", r, "Search", Some("⌘K"));
        x -= btn + 2.0;

        // Update pill
        let (show_pill, latest_version) = {
            let upd = &c.st.update;
            (upd.has_update && !c.st.update_badge_dismissed && !matches!(upd.stage, crate::update::UpdateStage::Done { .. }), upd.latest.version.clone())
        };
        if show_pill {
            let label = format!("Update to {latest_version}");
            let f = font(Weight::Medium, 12.5);
            let tw = p.measure(&label, f.clone()).x;
            let w = 14.0 + 15.0 + 6.0 + tw + 14.0;
            let rect_pill = Rect::from_center_size(Pos2::new(x - w * 0.5, cy), Vec2::new(w, 26.0));
            let id = Id::new("tb-update");
            let pr = ui.interact(rect_pill, id, Sense::click());
            let hv = ui.ctx().animate_bool_with_time(id.with("h"), pr.hovered(), 0.12);
            let bg = mix(pal.clay_soft, pal.clay, if pal.dark { 0.14 * hv } else { 0.10 * hv });
            p.rect_filled(rect_pill, radius::PILL, bg);
            let fg = if pal.dark { pal.clay } else { pal.brand };
            icons::paint_at(ui, Icon::CircleArrowUp, Pos2::new(rect_pill.left() + 14.0 + 7.5, cy), 15.0, fg);
            p.label_at(Pos2::new(rect_pill.left() + 14.0 + 15.0 + 6.0, cy), Align2::LEFT_CENTER, &label, f, fg);
            if pr.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if pr.clicked() {
                c.push(Action::OpenUpdate);
            }
            if pr.secondary_clicked() {
                c.st.update_badge_dismissed = true;
                c.push(Action::Noop);
            }
            widgets::tip(&mut c.st.tooltip, ui, "tb-update", rect_pill, &format!("MARS {latest_version} is ready to download. Right-click to dismiss."), None);
        }
    }

    /// The application menu (title bar ellipsis).
    pub fn open_app_menu(c: &mut C, anchor: Pos2) {
        let items = vec![
            MenuItem::icon(Icon::Plus, "New Outpost", Action::NewChat).shortcut("⌘N"),
            MenuItem::icon(Icon::Bot, "New agent task", Action::NewAgentTask).shortcut("⇧⌘A"),
            MenuItem::icon(Icon::HardDrive, "Bases…", Action::OpenBases),
            MenuItem::sep_line(),
            MenuItem::icon(Icon::Search, "Command palette…", Action::OpenCommandPalette).shortcut("⌘K"),
            MenuItem::icon(Icon::Settings, "Settings…", Action::OpenSettings(SettingsTab::General)).shortcut("⌘,"),
            MenuItem::icon(Icon::Keyboard, "Keyboard shortcuts", Action::OpenShortcuts).shortcut("⌘/"),
            MenuItem::icon(Icon::Palette, "Toggle light or dark", Action::ToggleTheme).shortcut("⇧⌘L"),
            MenuItem::icon(Icon::CircleArrowUp, "Check for updates…", Action::OpenUpdate),
            MenuItem::sep_line(),
            MenuItem::icon(Icon::Info, "About MARS Desktop", Action::OpenAbout),
        ];
        c.st.open_menu("app", anchor, items, 248.0);
    }
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

pub fn nav_items() -> [(Icon, &'static str, Action); 5] {
    [
        (Icon::MessagesSquare, "Outposts", Action::GoHome),
        (Icon::Bot, "Agent", Action::GoAgent),
        (Icon::Files, "Artifacts", Action::GoArtifacts),
        (Icon::Blocks, "Customize", Action::GoCustomize(ExtKind::Mcp)),
        (Icon::Users, "Team", Action::GoTeam),
    ]
}

pub fn nav_active(view: &View) -> usize {
    match view {
        View::Home | View::Chat(_) => 0,
        View::Agent | View::Task(_) => 1,
        View::Artifacts => 2,
        View::Customize(_) => 3,
        View::Team(_) => 4,
    }
}

pub mod sidebar {
    use super::*;

    pub fn draw(c: &mut C, ui: &mut Ui, rect: Rect, screen: Rect) {
        let th = c.th;
        let p = ui.painter().clone();
        let pal = &th.pal;
        p.rect_filled(rect, 0.0, pal.bg_sidebar);
        p.vline(rect.right() - 0.5, rect.y_range(), Stroke::new(1.0, pal.divider));

        let open = sidebar_open(c.st);
        if open {
            draw_open(c, ui, rect);
        } else {
            draw_rail(c, ui, rect);
        }

        // Resize handle on the right edge (drag), double-click resets width.
        let handle = Rect::from_min_max(Pos2::new(rect.right() - 3.0, rect.top() + 44.0), Pos2::new(rect.right() + 3.0, rect.bottom()));
        let hr = ui.interact(handle, Id::new("mars.sidebar.resize"), Sense::click_and_drag());
        if open && (hr.hovered() || hr.dragged()) {
            ui.ctx().set_cursor_icon(CursorIcon::ResizeHorizontal);
        }
        if open && hr.drag_started() {
            ui.data_mut(|d| d.insert_temp(Id::new("mars.sidebar.drag"), (ui.input(|i| i.pointer.interact_pos()).map(|p| p.x).unwrap_or(0.0), c.st.settings.sidebar_width)));
        }
        if open && hr.dragged() {
            if let Some((start_x, start_w)) = ui.data(|d| d.get_temp::<(f32, f32)>(Id::new("mars.sidebar.drag"))) {
                let cur = ui.input(|i| i.pointer.interact_pos()).map(|p| p.x).unwrap_or(start_x);
                c.st.settings.sidebar_width = (start_w + (cur - start_x)).clamp(layout::SIDEBAR_MIN, layout::SIDEBAR_MAX);
            }
        }
        if open && hr.double_clicked() {
            c.st.settings.sidebar_width = layout::SIDEBAR_W;
        }
        let _ = screen;
    }

    fn draw_rail(c: &mut C, ui: &mut Ui, rect: Rect) {
        let th = c.th;
        let cx = rect.center().x;
        // Logo
        logo_tile(ui, th, Pos2::new(cx, rect.top() + 68.0), 30.0);
        // New chat + search
        let mut y = rect.top() + 96.0;
        for (icon, tip, action, id) in [
            (Icon::Plus, "New Outpost", Action::NewChat, "rail-new"),
            (Icon::Search, "Search", Action::OpenCommandPalette, "rail-search"),
        ] {
            let r = Rect::from_center_size(Pos2::new(cx, y + 16.0), Vec2::splat(34.0));
            let resp = widgets::icon_button_at(ui, th, r, icon, 18.0, BtnKind::Ghost, false, id);
            if resp.clicked() {
                c.push(action);
            }
            widgets::tip(&mut c.st.tooltip, ui, id, r, tip, if icon == Icon::Search { Some("⌘K") } else { None });
            y += 38.0;
        }
        y += 8.0;
        let active = nav_active(&c.st.view);
        let attention = attention_count(c.st);
        for (i, (icon, label, action)) in nav_items().into_iter().enumerate() {
            let r = Rect::from_center_size(Pos2::new(cx, y + 17.0), Vec2::splat(36.0));
            let id = format!("rail-nav-{i}");
            let resp = widgets::icon_button_at(ui, th, r, icon, 18.0, BtnKind::Ghost, i == active, id.as_str());
            if i == active {
                icons::paint_at(ui, icon, r.center(), 18.0, c.accent());
            }
            if resp.clicked() {
                c.push(action);
            }
            widgets::tip(&mut c.st.tooltip, ui, &id, r, label, None);
            if i == 1 && attention > 0 {
                ui.painter().circle_filled(Pos2::new(r.right() - 5.0, r.top() + 6.0), 3.5, c.accent());
            }
            y += 40.0;
        }
        // Account avatar at the bottom
        let ar = Rect::from_center_size(Pos2::new(cx, rect.bottom() - 30.0), Vec2::splat(32.0));
        let resp = ui.interact(ar, Id::new("rail-account"), Sense::click());
        let name = c.st.settings.user_name.clone();
        widgets::avatar_at(ui, th, ar.center(), 13.0, &name, 0, None);
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() {
            open_account_menu(c, Pos2::new(rect.right() + 6.0, rect.bottom() - 320.0));
        }
        widgets::tip(&mut c.st.tooltip, ui, "rail-account", ar, &name, None);
    }

    pub fn attention_count(st: &AppState) -> usize {
        st.tasks.iter().filter(|t| t.needs_attention || t.status == TaskStatus::Running).count()
    }

    pub fn logo_tile(ui: &mut Ui, th: &Theme, center: Pos2, size: f32) {
        // MARS brand mark: ember tile with a tight ink "M" (see `.brand-mark` in the Shell CSS).
        let r = Rect::from_center_size(center, Vec2::splat(size));
        let pal = &th.pal;
        ui.painter().rect_filled(r, (size * 0.3) as u8, pal.brand);
        ui.painter().rect_stroke(r.shrink(0.5), CornerRadius::same((size * 0.3) as u8), Stroke::new(1.0, if th.dark() { alpha(Color32::WHITE, 0.16) } else { alpha(Color32::BLACK, 0.08) }), egui::StrokeKind::Inside);
        let g = ui.painter().layout_no_wrap("M".to_string(), crate::theme::serif(size * 0.64), pal.text_on_brand);
        // The wordmark sits slightly left of centre to read as the shipped mark.
        let pos = Pos2::new(center.x - g.size().x * 0.5 - size * 0.02, center.y - g.size().y * 0.5 - size * 0.01);
        ui.painter().galley(pos, g, pal.text_on_brand);
    }

    fn draw_open(c: &mut C, ui: &mut Ui, rect: Rect) {
        let th = c.th;
        let p = ui.painter().clone();
        let pal = &th.pal;
        let left = rect.left() + 10.0;
        let inner_w = rect.width() - 20.0;

        // ---- Project switcher row ----
        let proj_rect = Rect::from_min_size(Pos2::new(left, rect.top() + 50.0), Vec2::new(inner_w, 34.0));
        let pid = Id::new("sb-project");
        let pr = ui.interact(proj_rect, pid, Sense::click());
        let active_proj = c.st.menu.as_ref().map(|m| m.id == "project").unwrap_or(false);
        let hv = ui.ctx().animate_bool_with_time(pid.with("h"), pr.hovered() || active_proj, 0.12);
        p.rect_filled(proj_rect, 9.0, with_alpha(pal.bg_hover, hv));
        logo_tile(ui, th, Pos2::new(proj_rect.left() + 15.0, proj_rect.center().y), 24.0);
        let btn_w = 28.0;
        let proj_name = c.st.settings.project_name.clone();
        let f = font(Weight::SemiBold, 13.5);
        let name_max = inner_w - 34.0 - 20.0 - btn_w - 4.0;
        let shown = p.ellipsize(&proj_name, f.clone(), name_max);
        let name_rect = p.label_at(Pos2::new(proj_rect.left() + 34.0, proj_rect.center().y), Align2::LEFT_CENTER, &shown, f.clone(), pal.text_primary);
        icons::paint_at(ui, Icon::ChevronsUpDown, Pos2::new(name_rect.right() + 10.0, proj_rect.center().y), 13.0, pal.text_muted);
        if pr.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if pr.clicked() {
            open_project_menu(c, Pos2::new(proj_rect.left() + 2.0, proj_rect.bottom() + 4.0));
        }
        if pr.secondary_clicked() {
            open_project_menu(c, ui.input(|i| i.pointer.interact_pos()).unwrap_or(proj_rect.left_bottom()));
        }
        // Collapse button
        let cr = Rect::from_center_size(Pos2::new(proj_rect.right() - 14.0, proj_rect.center().y), Vec2::splat(28.0));
        let cresp = widgets::icon_button_at(ui, th, cr, Icon::PanelLeft, 17.0, BtnKind::Ghost, false, "sb-collapse");
        if cresp.clicked() {
            c.push(Action::ToggleSidebar);
        }
        widgets::tip(&mut c.st.tooltip, ui, "sb-collapse", cr, "Hide sidebar", Some("⌘B"));

        // ---- New chat ----
        let new_rect = Rect::from_min_size(Pos2::new(left, rect.top() + 92.0), Vec2::new(inner_w, 34.0));
        let nid = Id::new("sb-newchat");
        let nr = ui.interact(new_rect, nid, Sense::click());
        let nhv = ui.ctx().animate_bool_with_time(nid.with("h"), nr.hovered(), 0.12);
        let nbg = if pal.dark { mix(pal.bg_card, pal.bg_hover, nhv * 0.8) } else { mix(pal.bg_card, pal.bg_table_head, nhv) };
        p.rect_filled(new_rect, 10.0, nbg);
        p.rect_stroke(new_rect.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, mix(pal.border, pal.border_strong, nhv)), egui::StrokeKind::Inside);
        icons::paint_at(ui, Icon::Plus, Pos2::new(new_rect.left() + 13.0 + 8.0, new_rect.center().y), 16.0, pal.text_primary);
        p.label_at(Pos2::new(new_rect.left() + 39.0, new_rect.center().y), Align2::LEFT_CENTER, "New Outpost", font(Weight::Medium, 13.5), pal.text_primary);
        let kw = widgets::kbd_width(ui, "⌘N");
        widgets::kbd_at(ui, th, Pos2::new(new_rect.right() - 8.0 - kw * 0.5, new_rect.center().y), Align2::CENTER_CENTER, "⌘N", false);
        if nr.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if nr.clicked() {
            c.push(Action::NewChat);
        }

        // ---- Search ----
        let search_rect = Rect::from_min_size(Pos2::new(left, rect.top() + 132.0), Vec2::new(inner_w, 32.0));
        let sid = Id::new("sb-search");
        let sr = ui.interact(search_rect, sid, Sense::click());
        let shv = ui.ctx().animate_bool_with_time(sid.with("h"), sr.hovered(), 0.12);
        let sbg = pal.over(pal.bg_hover, pal.bg_sidebar);
        p.rect_filled(search_rect, 9.0, mix(sbg, pal.bg_hover, shv * 0.6));
        p.rect_stroke(search_rect.shrink(0.5), CornerRadius::same(9), Stroke::new(1.0, mix(pal.border_faint, pal.border, shv)), egui::StrokeKind::Inside);
        icons::paint_at(ui, Icon::Search, Pos2::new(search_rect.left() + 10.0 + 7.5, search_rect.center().y), 15.0, mix(pal.text_muted, pal.text_primary, shv));
        p.label_at(Pos2::new(search_rect.left() + 33.0, search_rect.center().y), Align2::LEFT_CENTER, "Search Outposts…", font(Weight::Regular, 13.0), pal.text_placeholder);
        let kw = widgets::kbd_width(ui, "⌘K");
        widgets::kbd_at(ui, th, Pos2::new(search_rect.right() - 7.0 - kw * 0.5, search_rect.center().y), Align2::CENTER_CENTER, "⌘K", false);
        if sr.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if sr.clicked() {
            c.push(Action::OpenCommandPalette);
        }

        // ---- Primary navigation ----
        let mut y = rect.top() + 182.0;
        widgets::section_label(ui, th, Pos2::new(left + 10.0, y), "Workspace");
        y += 12.0;
        let active = nav_active(&c.st.view);
        let attention = attention_count(c.st);
        for (i, (icon, label, action)) in nav_items().into_iter().enumerate() {
            let row = Rect::from_min_size(Pos2::new(left, y), Vec2::new(inner_w, 32.0));
            let id = Id::new(("sb-nav", i));
            let r = ui.interact(row, id, Sense::click());
            let is_active = i == active;
            let hv = ui.ctx().animate_bool_with_time(id.with("h"), r.hovered(), 0.12);
            if is_active {
                p.rect_filled(row, 8.0, pal.bg_selected);
            } else if hv > 0.0 {
                p.rect_filled(row, 8.0, with_alpha(pal.bg_hover, hv));
            }
            let ic_color = if is_active { c.accent() } else { mix(pal.text_secondary, pal.text_primary, hv) };
            icons::paint_at(ui, icon, Pos2::new(row.left() + 10.0 + 8.5, row.center().y), 17.0, ic_color);
            p.label_at(Pos2::new(row.left() + 37.0, row.center().y), Align2::LEFT_CENTER, label, font(if is_active { Weight::Medium } else { Weight::Regular }, 13.5), if is_active { pal.text_primary } else { mix(pal.text_primary, pal.text_secondary, 0.35) });
            if i == 1 && attention > 0 {
                let cnt = attention.to_string();
                let cw = p.measure(&cnt, crate::theme::num(13.0)).x;
                let pill = Rect::from_center_size(Pos2::new(row.right() - 10.0 - (cw + 14.0) * 0.5, row.center().y), Vec2::new(cw + 14.0, 18.0));
                p.rect_filled(pill, radius::PILL, pal.clay_soft);
                p.label_at(pill.center(), Align2::CENTER_CENTER, &cnt, crate::theme::num(13.0), c.accent());
            }
            if r.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if r.clicked() {
                c.push(action);
            }
            y += 32.0;
        }

        // ---- Recents ----
        y += 10.0;
        p.hline(left..=left + inner_w, y, Stroke::new(1.0, pal.divider));
        y += 14.0;
        widgets::section_label(ui, th, Pos2::new(left + 10.0, y), "Recents");
        y += 12.0;
        let account_h = 56.0;
        let list_rect = Rect::from_min_max(Pos2::new(left, y), Pos2::new(left + inner_w, rect.bottom() - account_h - 4.0));
        draw_chat_list(c, ui, list_rect);

        // ---- Account ----
        let acc_rect = Rect::from_min_size(Pos2::new(left, rect.bottom() - account_h + 2.0), Vec2::new(inner_w, 46.0));
        let aid = Id::new("sb-account");
        let ar = ui.interact(acc_rect, aid, Sense::click());
        let ahv = ui.ctx().animate_bool_with_time(aid.with("h"), ar.hovered() || c.st.menu.as_ref().map(|m| m.id == "account").unwrap_or(false), 0.12);
        p.rect_filled(acc_rect, 10.0, with_alpha(pal.bg_hover, ahv));
        let name = c.st.settings.user_name.clone();
        let email = c.st.settings.user_email.clone();
        widgets::avatar_at(ui, th, Pos2::new(acc_rect.left() + 8.0 + 14.0, acc_rect.center().y), 14.0, &name, 0, None);
        let tw = inner_w - 50.0 - 26.0;
        let nf = font(Weight::Medium, 13.0);
        let ef = font(Weight::Regular, 11.5);
        let ns = p.ellipsize(&name, nf.clone(), tw);
        let es = p.ellipsize(&email, ef.clone(), tw);
        p.label_at(Pos2::new(acc_rect.left() + 44.0, acc_rect.center().y - 8.0), Align2::LEFT_CENTER, &ns, nf, pal.text_primary);
        p.label_at(Pos2::new(acc_rect.left() + 44.0, acc_rect.center().y + 8.5), Align2::LEFT_CENTER, &es, ef, pal.text_muted);
        icons::paint_at(ui, Icon::ChevronsUpDown, Pos2::new(acc_rect.right() - 16.0, acc_rect.center().y), 14.0, pal.text_muted);
        if ar.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if ar.clicked() {
            if c.st.menu.as_ref().map(|m| m.id == "account").unwrap_or(false) {
                c.st.menu = None;
            } else {
                open_account_menu(c, Pos2::new(left + 2.0, acc_rect.top() - 6.0));
            }
        }
    }

    #[derive(Clone, Copy, PartialEq)]
    enum GroupKey {
        Starred,
        Today,
        Yesterday,
        Week,
        Older,
    }

    fn draw_chat_list(c: &mut C, ui: &mut Ui, rect: Rect) {
        let th = c.th;
        let pal = &th.pal;
        let row_h = if c.st.settings.density == Density::Compact { 28.0 } else { 32.0 };
        let chats = c.st.chats.clone();
        let now_ts = c.st.now_ts;
        let view = c.st.view.clone();
        let query = c.st.search_query.trim().to_lowercase();
        let filtered: Vec<Chat> = if query.is_empty() {
            chats.clone()
        } else {
            chats.iter().filter(|ch| ch.title.to_lowercase().contains(&query) || ch.messages.iter().any(|m| m.text().to_lowercase().contains(&query))).cloned().collect()
        };
        let mut groups: Vec<(GroupKey, &'static str, Vec<usize>)> = Vec::new();
        // Starred first, in list order.
        let starred: Vec<usize> = filtered.iter().enumerate().filter(|(_, ch)| ch.starred).map(|(i, _)| i).collect();
        if !starred.is_empty() {
            groups.push((GroupKey::Starred, "Starred", starred));
        }
        let mut buckets: Vec<(GroupKey, &'static str, Vec<(i64, usize)>)> = vec![
            (GroupKey::Today, "Today", vec![]),
            (GroupKey::Yesterday, "Yesterday", vec![]),
            (GroupKey::Week, "Previous 7 days", vec![]),
            (GroupKey::Older, "Older", vec![]),
        ];
        for (i, ch) in filtered.iter().enumerate() {
            if ch.starred {
                continue;
            }
            let key = match relative_day(ch.updated_at, now_ts).as_str() {
                "Today" => 0,
                "Yesterday" => 1,
                "Sun" | "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" => 2,
                _ => 3,
            };
            buckets[key].2.push((ch.updated_at, i));
        }
        for (k, label, mut items) in buckets {
            items.sort_by(|a, b| b.0.cmp(&a.0));
            if !items.is_empty() {
                groups.push((k, label, items.into_iter().map(|(_, i)| i).collect()));
            }
        }
        let _ = GroupKey::Starred;

        let scroll_rect = rect;
        let drag_id = c.st.drag_chat.clone();
        let mut drop_target: Option<(String, usize)> = None;
        let mut dragged_away = false;
        let pointer = ui.input(|i| i.pointer.interact_pos());
        let any_released = ui.input(|i| i.pointer.any_released());

        ui.scope_builder(UiBuilder::new().max_rect(scroll_rect).layout(Layout::top_down(Align::LEFT)), |ui| {
            egui::ScrollArea::vertical().id_salt("sidebar-chats").auto_shrink([false, false]).show(ui, |ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                let w = rect.width() - 6.0;
                if groups.is_empty() {
                    let (r, _) = ui.allocate_exact_size(Vec2::new(w, 64.0), Sense::hover());
                    let msg = if query.is_empty() { "No Outposts yet" } else { "No Outposts match your search" };
                    ui.painter().label_at(Pos2::new(r.left() + 10.0, r.top() + 14.0), Align2::LEFT_CENTER, msg, font(Weight::Regular, 12.5), pal.text_muted);
                    if !query.is_empty() {
                        let br = Rect::from_min_size(Pos2::new(r.left(), r.top() + 30.0), Vec2::new(120.0, 26.0));
                        if widgets::button_at(ui, th, br, BtnKind::Link, "Clear search", None, None, BtnSize::Sm, false, "clear-chat-search").clicked() {
                            c.st.search_query.clear();
                        }
                    }
                    return;
                }
                for (_, label, idxs) in &groups {
                    let (hr, _) = ui.allocate_exact_size(Vec2::new(w, 26.0), Sense::hover());
                    ui.painter().label_at(Pos2::new(hr.left() + 10.0, hr.top() + 15.0), Align2::LEFT_CENTER, label, font(Weight::Medium, 11.0), pal.text_muted);
                    for &ci in idxs {
                        let chat = &filtered[ci];
                        let (row, _) = ui.allocate_exact_size(Vec2::new(w, row_h), Sense::hover());
                        let id = Id::new(("chatrow", chat.id.as_str()));
                        let resp = ui.interact(row, id, Sense::click_and_drag());
                        let active = matches!(&view, View::Chat(v) if *v == chat.id);
                        let menu_open = c.st.menu.as_ref().map(|m| m.id == format!("chat:{}", chat.id)).unwrap_or(false);
                        let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered() || menu_open, 0.10);
                        let being_dragged = drag_id.as_deref() == Some(chat.id.as_str());
                        let p = ui.painter().clone();
                        if active {
                            p.rect_filled(row.shrink2(Vec2::new(0.0, 1.0)), 8.0, pal.bg_selected);
                        } else if hv > 0.0 && !being_dragged {
                            p.rect_filled(row.shrink2(Vec2::new(0.0, 1.0)), 8.0, with_alpha(pal.bg_hover, hv));
                        }
                        if being_dragged {
                            p.rect_stroke(row.shrink2(Vec2::new(0.0, 1.0)), CornerRadius::same(8), Stroke::new(1.0, pal.clay), egui::StrokeKind::Inside);
                        }
                        // Right-hand affordances.
                        let show_hover = resp.hovered() || active || menu_open;
                        let mut right = row.right() - 4.0;
                        let mut star_clicked = false;
                        let mut menu_clicked = false;
                        let mut ell_rect = Rect::NOTHING;
                        if show_hover {
                            ell_rect = Rect::from_center_size(Pos2::new(right - 12.0, row.center().y), Vec2::splat(24.0));
                            let er = ui.interact(ell_rect, id.with("menu"), Sense::click());
                            let ehv = ui.ctx().animate_bool_with_time(id.with("mh"), er.hovered() || menu_open, 0.10);
                            p.rect_filled(ell_rect, 6.0, with_alpha(pal.bg_hover, ehv));
                            icons::paint_at(ui, Icon::Ellipsis, ell_rect.center(), 15.0, mix(pal.text_muted, pal.text_primary, ehv));
                            menu_clicked = er.clicked();
                            right -= 26.0;
                            let sr = Rect::from_center_size(Pos2::new(right - 11.0, row.center().y), Vec2::splat(24.0));
                            let sresp = ui.interact(sr, id.with("star"), Sense::click());
                            let shv = ui.ctx().animate_bool_with_time(id.with("sh"), sresp.hovered(), 0.10);
                            p.rect_filled(sr, 6.0, with_alpha(pal.bg_hover, shv));
                            let sc = if chat.starred { c.accent() } else { mix(pal.text_muted, pal.text_primary, shv) };
                            if chat.starred {
                                star_filled(ui, sr.center(), 13.0, sc);
                            } else {
                                icons::paint_at(ui, Icon::Star, sr.center(), 14.0, sc);
                            }
                            star_clicked = sresp.clicked();
                            right -= 26.0;
                        } else if chat.starred {
                            star_filled(ui, Pos2::new(right - 10.0, row.center().y), 12.0, c.accent());
                            right -= 22.0;
                        }
                        if chat.unread && !active {
                            p.circle_filled(Pos2::new(right - 8.0, row.center().y), 3.0, c.accent());
                            right -= 14.0;
                        }
                        let tf = font(if active { Weight::Medium } else { Weight::Regular }, 13.5);
                        let title_max = (right - (row.left() + 10.0) - 4.0).max(30.0);
                        let shown = p.ellipsize(&chat.title, tf.clone(), title_max);
                        let tc = if active { pal.text_primary } else { mix(pal.text_secondary, pal.text_primary, 0.45 + 0.35 * hv) };
                        p.label_at(Pos2::new(row.left() + 10.0, row.center().y), Align2::LEFT_CENTER, &shown, tf.clone(), tc);
                        let truncated = shown.ends_with('…');

                        if resp.hovered() && !resp.dragged() {
                            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                        }
                        if star_clicked {
                            c.push(Action::StarChat(chat.id.clone()));
                        } else if menu_clicked {
                            open_chat_menu(c, &chat, Pos2::new(ell_rect.left() - 190.0, ell_rect.bottom() + 2.0));
                        } else if resp.secondary_clicked() {
                            if let Some(pos) = ui.input(|i| i.pointer.interact_pos()) {
                                open_chat_menu(c, &chat, pos);
                            }
                        } else if resp.clicked() {
                            c.push(Action::OpenChat(chat.id.clone()));
                        }
                        if resp.drag_started() && chat.starred {
                            c.st.drag_chat = Some(chat.id.clone());
                        }
                        if resp.dragged() && chat.starred {
                            c.st.drag_chat.get_or_insert(chat.id.clone());
                        }
                        if let Some(drag) = &drag_id {
                            if drag != &chat.id && chat.starred {
                                if let Some(pp) = pointer {
                                    if row.expand2(Vec2::new(0.0, 2.0)).contains(pp) {
                                        if let Some(chat_idx) = c.st.chats.iter().position(|x| x.id == chat.id) {
                                            drop_target = Some((drag.clone(), chat_idx));
                                        }
                                    }
                                }
                            }
                        }
                        if truncated && resp.hovered() && !resp.dragged() && drag_id.is_none() {
                            widgets::tip(&mut c.st.tooltip, ui, &format!("chat-tip-{}", chat.id), row, &chat.title, None);
                        }
                    }
                    ui.add_space(8.0);
                }
                ui.add_space(8.0);
            });
        });

        // Finish drag: drop or cancel.
        if let Some(drag) = drag_id.clone() {
            if any_released || !ui.input(|i| i.pointer.any_down()) {
                if let Some((id, target)) = drop_target {
                    dragged_away = id != "___";
                    c.push(Action::ReorderStarred(id, target));
                }
                c.st.drag_chat = None;
            } else if let Some(pp) = pointer {
                // Floating ghost under the pointer.
                let title = c.st.chat(&drag).map(|ch| ch.title.clone()).unwrap_or_default();
                let f = font(Weight::Medium, 13.0);
                let tw = ui.painter().measure(&title, f.clone()).x;
                let gr = Rect::from_min_size(Pos2::new(pp.x + 12.0, pp.y - 12.0), Vec2::new(tw + 22.0, 28.0));
                ui.painter().soft_shadow(gr, 8, 14.0, 4.0, pal.shadow);
                ui.painter().rect_filled(gr, 8.0, pal.bg_popover);
                ui.painter().rect_stroke(gr.shrink(0.5), CornerRadius::same(8), Stroke::new(1.0, pal.border_strong), egui::StrokeKind::Inside);
                ui.painter().label_at(Pos2::new(gr.left() + 11.0, gr.center().y), Align2::LEFT_CENTER, &title, f, pal.text_primary);
            }
        }
        let _ = dragged_away;
    }

    pub fn star_filled(ui: &Ui, center: Pos2, size: f32, color: Color32) {
        // Lucide Star outline drawn twice with a filled polygon underneath.
        let r = size * 0.5;
        let mut pts = Vec::new();
        for i in 0..10 {
            let ang = -std::f32::consts::FRAC_PI_2 + i as f32 * std::f32::consts::PI / 5.0;
            let rad = if i % 2 == 0 { r } else { r * 0.46 };
            pts.push(center + Vec2::new(ang.cos(), ang.sin()) * rad);
        }
        ui.painter().add(egui::Shape::convex_polygon(pts, color, Stroke::NONE));
    }

    pub fn open_chat_menu(c: &mut C, chat: &Chat, anchor: Pos2) {
        let vs = c.st.view_state(&chat.id);
        let last_change = match vs.changes.last() {
            Some(ch) => {
                let ago = (c.now - ch.at).max(0.0);
                let when = if ago < 60.0 { format!("{}s ago", ago as i64) } else { format!("{}m ago", (ago / 60.0) as i64) };
                format!("Last: {} {} · {} · {} ({} in log)", ch.by, ch.label, ch.preset.label(), when, vs.changes.len())
            }
            None => "No view changes yet".to_string(),
        };
        let items = vec![
            MenuItem::icon(Icon::MessagesSquare, "Open Outpost", Action::OpenChat(chat.id.clone())),
            MenuItem::icon(Icon::Route, "Open Mission Map", Action::OpenMissionMap(chat.id.clone())),
            MenuItem::sep_line(),
            MenuItem::icon(Icon::Sparkles, if vs.switch_on { "Turn off Rover view changes" } else { "Let Rover adapt the view" }, Action::SetViewAdapt(chat.id.clone(), !vs.switch_on)).checked(vs.switch_on),
            MenuItem::icon(Icon::Undo2, "Undo view change", Action::UndoView(chat.id.clone())).disabled(vs.history.is_empty()),
            MenuItem::icon(Icon::RotateCcw, "Reset view", Action::ResetView(chat.id.clone())).disabled(vs.is_default()),
            MenuItem::icon(Icon::History, "View changes", Action::Noop).desc(&last_change).disabled(true),
            MenuItem::sep_line(),
            MenuItem::icon(if chat.starred { Icon::StarOff } else { Icon::Star }, if chat.starred { "Remove from starred" } else { "Add to starred" }, Action::StarChat(chat.id.clone())),
            MenuItem::icon(Icon::Pencil, "Rename…", Action::AskRenameChat(chat.id.clone())),
            MenuItem::icon(Icon::Copy, "Duplicate", Action::DuplicateChat(chat.id.clone())),
            MenuItem::icon(Icon::Bot, "Turn into an agent task", Action::MakeTaskFrom(chat.title.clone())).desc("Creates a task draft from this Outpost"),
            MenuItem::sep_line(),
            MenuItem::danger("Delete Outpost…", Action::AskDeleteChat(chat.id.clone())).shortcut("⌘⌫"),
        ];
        let id = format!("chat:{}", chat.id);
        c.st.open_menu(&id, anchor, items, 268.0);
    }

    pub fn open_project_menu(c: &mut C, anchor: Pos2) {
        let name = c.st.settings.project_name.clone();
        let path = c.st.settings.project_path.clone();
        let items = vec![
            MenuItem::header(&format!("Project · {name}")),
            MenuItem::icon(Icon::FolderOpen, "Copy project path", Action::CopyText(path.clone(), "Path".into())).desc(&path),
            MenuItem::icon(Icon::Settings, "Project settings", Action::OpenSettings(SettingsTab::General)),
            MenuItem::sep_line(),
            MenuItem::icon(Icon::ShieldCheck, "Run sandbox check", Action::RunSandboxCheck).desc("Re-verify the managed workbench sandbox"),
            MenuItem::icon(Icon::PackageCheck, "Set up verification sandbox…", Action::OpenSettings(SettingsTab::Agent)),
            MenuItem::icon(Icon::Blocks, "Add verified extension…", Action::GoCustomize(ExtKind::Mcp)).desc("Tools, skills and bundles with declared permissions"),
            MenuItem::sep_line(),
            MenuItem::icon(Icon::GitBranch, "Branch: main", Action::Noop).desc("Demo workspace").disabled(true),
        ];
        c.st.open_menu("project", anchor, items, 264.0);
    }

    pub fn open_account_menu(c: &mut C, anchor: Pos2) {
        let name = c.st.settings.user_name.clone();
        let email = c.st.settings.user_email.clone();
        let theme = c.st.settings.theme;
        let lang = c.st.settings.language.clone();
        let mut theme_items = Vec::new();
        for (label, pref) in [("Light", ThemePref::Light), ("Dark", ThemePref::Dark), ("Match system", ThemePref::System)] {
            theme_items.push(MenuItem::new(label, Action::SetSetting(SettingChange::Theme(pref))).checked(theme == pref));
        }
        let mut lang_items = Vec::new();
        for l in ["English (US)", "Deutsch", "Français", "日本語"] {
            lang_items.push(MenuItem::new(l, Action::SetLanguage(l.into())).checked(lang == l));
        }
        let items = vec![
            MenuItem::header(&format!("{name} · {email}")),
            MenuItem::icon(Icon::Settings, "Settings…", Action::OpenSettings(SettingsTab::General)).shortcut("⌘,"),
            MenuItem::submenu(Icon::Palette, "Theme", theme_items),
            MenuItem::submenu(Icon::Globe, "Language", lang_items),
            MenuItem::sep_line(),
            MenuItem::icon(Icon::Keyboard, "Keyboard shortcuts", Action::OpenShortcuts).shortcut("⌘/"),
            MenuItem::icon(Icon::CircleArrowUp, "Check for updates…", Action::OpenUpdate),
            MenuItem::icon(Icon::Info, "About MARS Desktop", Action::OpenAbout),
            MenuItem::sep_line(),
            MenuItem::icon(Icon::Lock, "Privacy & data", Action::OpenSettings(SettingsTab::Privacy)),
            MenuItem::icon(Icon::RotateCcw, "Reset settings…", Action::AskResetSettings),
        ];
        c.st.open_menu("account", anchor, items, 256.0);
        if let Some(m) = c.st.menu.as_mut() {
            m.above_if_tight = true;
        }
    }
}

// Re-export for other modules.
pub use sidebar::{open_account_menu, open_chat_menu, open_project_menu};
pub use titlebar::open_app_menu;
