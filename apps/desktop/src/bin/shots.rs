//! Headless screenshot generator. Renders the real `MarsApp` UI through
//! `egui_cpu` (software rasterizer) into PNG files under `docs/screenshots/`.
//!
//! Usage: cargo run --no-default-features --bin mars-desktop-shots -- [filter ...]

use egui::{Pos2, Rect, Vec2};
use egui_cpu::{BufferMutRef, BufferState, ColorFieldOrder, Renderer};
use mars_desktop::app::{self, MarsApp, C};
use mars_desktop::hostbridge::HostTask;
use mars_desktop::model::{DetailLevel, ExtKind};
use mars_desktop::state::*;
use mars_desktop::theme;
use mars_desktop::theme::ThemePref;
use mars_desktop::update::UpdateStage;

const W: u32 = 1440;
const H: u32 = 900;
const PPP: f32 = 1.0;
const OUT: &str = "docs/screenshots";

// ---------------------------------------------------------------------------
// Headless renderer
// ---------------------------------------------------------------------------

struct Headless {
    ctx: egui::Context,
    renderer: Renderer,
    pixels: Vec<[u8; 4]>,
    clock: f64,
    w: u32,
    h: u32,
}

impl Headless {
    fn new(w: u32, h: u32) -> Self {
        let ctx = egui::Context::default();
        theme::install_fonts(&ctx);
        ctx.set_pixels_per_point(PPP);
        let pw = (w as f32 * PPP).round() as u32;
        let ph = (h as f32 * PPP).round() as u32;
        Self { ctx, renderer: Renderer::new(ColorFieldOrder::Rgba), pixels: vec![[0; 4]; (pw * ph) as usize], clock: 0.0, w, h }
    }

    fn render(&mut self, app: &mut MarsApp, time: f64) {
        let pw = (self.w as f32 * PPP).round() as u32;
        let ph = (self.h as f32 * PPP).round() as u32;
        let raw = egui::RawInput {
            screen_rect: Some(Rect::from_min_size(Pos2::ZERO, Vec2::new(self.w as f32, self.h as f32))),
            time: Some(time),
            focused: true,
            ..Default::default()
        };
        let ctx = self.ctx.clone();
        let mut out = self.ctx.run_ui(raw, |ui| app.draw_all(&ctx, ui));
        let mut buf = BufferMutRef::new(&mut self.pixels, pw, ph);
        self.renderer.render(&mut buf, BufferState::Unknown, &self.ctx, &mut out);
    }

    fn shoot(&mut self, app: &mut MarsApp, name: &str) {
        // The render clock starts just after the state clock so timestamps
        // recorded by actions (toasts, dialogs, sheets) are in the past and
        // entrance animations have settled by the second frame.
        let base = app.st.now + 0.3;
        self.render(app, base);
        self.render(app, base + 1.5);
        self.clock = base + 1.5;
        let path = format!("{OUT}/{name}.png");
        save_png(&path, &self.pixels, self.w, self.h);
        println!("  wrote {path}");
    }
}

fn save_png(path: &str, pixels: &[[u8; 4]], pw: u32, ph: u32) {
    let mut bytes = Vec::with_capacity(pixels.len() * 4);
    for px in pixels {
        let a = px[3];
        if a == 255 {
            bytes.extend_from_slice(px);
        } else if a == 0 {
            bytes.extend_from_slice(&[0, 0, 0, 0]);
        } else {
            let f = 255.0 / a as f32;
            bytes.extend_from_slice(&[(px[0] as f32 * f).min(255.0) as u8, (px[1] as f32 * f).min(255.0) as u8, (px[2] as f32 * f).min(255.0) as u8, a]);
        }
    }
    let file = std::fs::File::create(path).unwrap();
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), pw, ph);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().unwrap().write_image_data(&bytes).unwrap();
}

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------

fn fresh(dark: bool) -> MarsApp {
    let mut a = MarsApp::new_headless();
    a.st.now = 100.0;
    a.st.settings.onboarding_done = true;
    a.st.settings.theme = if dark { ThemePref::Dark } else { ThemePref::Light };
    a.sync_theme();
    a
}

fn go(a: &mut MarsApp, act: Action) {
    a.st.apply(act);
    a.sync_theme();
}

fn advance(a: &mut MarsApp, secs: f64) {
    let steps = (secs / 0.02).ceil() as usize;
    for _ in 0..steps {
        let t = a.st.now + 0.02;
        a.tick(t);
    }
}

fn with_c<R>(a: &mut MarsApp, f: impl FnOnce(&mut C) -> R) -> R {
    let th = a.th;
    let now = a.st.now;
    let mut acts: Vec<Action> = Vec::new();
    let mut c = C { st: &mut a.st, th: &th, acts: &mut acts, now };
    f(&mut c)
}

/// Injects a connected host state with sample rows for the headless layout
/// render. It makes no network call, holds no client and contains no token.
fn host_demo_connected(a: &mut MarsApp) {
    a.st.host_connection_path = "~/.mars/connection.json".into();
    a.st.host = HostUi::Connected { owner_id: "owner".into(), project_id: "mars-workbench".into(), workspace_label: "mars-workbench".into() };
    a.st.host_last_action = Some("Refreshed · 3 Outposts.".into());
    a.st.host_tasks = vec![
        HostTask {
            schema_version: 1,
            task_id: "task-1".into(),
            session_id: "session-1".into(),
            revision: 2,
            request: "Fix quoted-newline CSV parser bug".into(),
            status: "running".into(),
            acceptance_criteria: vec!["The parser tests pass".into(), "No regressions in export".into()],
            artifacts: vec![],
        },
        HostTask {
            schema_version: 1,
            task_id: "task-2".into(),
            session_id: "session-2".into(),
            revision: 1,
            request: "Add retry with backoff to the mail sender".into(),
            status: "completed".into(),
            acceptance_criteria: vec![],
            artifacts: vec![],
        },
        HostTask {
            schema_version: 1,
            task_id: "task-3".into(),
            session_id: "session-3".into(),
            revision: 0,
            request: "Summarize the release notes for v0.4".into(),
            status: "pending".into(),
            acceptance_criteria: vec![],
            artifacts: vec![],
        },
    ];
    a.st.host_selected = Some("task-1".into());
    a.st.host_events_for = Some("task-1".into());
    a.st.host_event_cursor = Some("event-3".into());
    a.st.host_events = vec![
        serde_json::json!({ "event_id": "event-1", "event_type": "task.created", "producer": "host" }),
        serde_json::json!({ "event_id": "event-2", "event_type": "execution.observed", "producer": "workbench" }),
        serde_json::json!({ "event_id": "event-3", "event_type": "tool.completed", "producer": "check-unit" }),
    ];
    a.st.host_draft = String::new();
    a.st.host_poll_at = a.st.now;
    a.st.host_list_at = a.st.now;
}

/// Drives the real Skydive engine into an active session with two queued
/// read-only actions and two overlay notes. No fake data: every call goes
/// through the same actions the UI uses.
fn skydive_demo_active(a: &mut MarsApp) {
    go(a, Action::OpenSkydive);
    go(a, Action::SkydiveConsent(SkydiveConsentKind::Screen, true));
    go(a, Action::SkydiveConsent(SkydiveConsentKind::Input, true));
    go(a, Action::SkydiveStart);
    a.st.tick(100.0);
    let now_ms = a.st.skydive_now_ms();
    use mars_desktop::skydive::{Action as SkyAction, ActionRequest, Effect, MouseButton, OverlayAnnotation, OverlayKind};
    let _ = a.st.skydive.engine.submit_action(
        ActionRequest {
            action: SkyAction::MoveTo { x: 430.0, y: 300.0 },
            effect: Effect::ReadOnly,
            summary: "Move to the chart".into(),
        },
        now_ms,
    );
    let _ = a.st.skydive.engine.submit_action(
        ActionRequest {
            action: SkyAction::Click { x: 560.0, y: 430.0, button: MouseButton::Left },
            effect: Effect::ReadOnly,
            summary: "Open the chart type menu".into(),
        },
        now_ms,
    );
    let _ = a.st.skydive.engine.show_overlay(
        OverlayAnnotation {
            id: "ring-chart".into(),
            kind: OverlayKind::Ring,
            x: 420.0,
            y: 330.0,
            w: 260.0,
            h: 260.0,
            text: None,
            ttl_ms: 9000,
        },
        now_ms,
    );
    let _ = a.st.skydive.engine.show_overlay(
        OverlayAnnotation {
            id: "label-chart".into(),
            kind: OverlayKind::Label,
            x: 560.0,
            y: 250.0,
            w: 280.0,
            h: 60.0,
            text: Some("Click the chart type".into()),
            ttl_ms: 9000,
        },
        now_ms,
    );
}

fn scenario(name: &str) -> Option<MarsApp> {
    let mut a: MarsApp;
    match name {
        // ---- core views ---------------------------------------------------
        "01-home-light" => {
            a = fresh(false);
        }
        "02-home-dark" => {
            a = fresh(true);
        }
        "03-chat-light" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
        }
        "04-chat-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenChat("c1".into()));
        }
        "05-chat-artifact" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::OpenArtifact("a1".into(), "c1".into()));
        }
        "06-chat-streaming" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c2".into()));
            a.st.composer_text = "And what happens when a required check is skipped?".into();
            go(&mut a, Action::SendComposer);
            advance(&mut a, 1.32);
        }
        "07-palette" => {
            a = fresh(false);
            go(&mut a, Action::OpenCommandPalette);
        }
        "08-palette-query" => {
            a = fresh(true);
            go(&mut a, Action::OpenCommandPalette);
            if let Some(p) = a.st.palette.as_mut() {
                p.query = "task".into();
                p.selected = 0;
            }
        }
        "09-menu-app" => {
            a = fresh(false);
            with_c(&mut a, |c| app::open_app_menu(c, Pos2::new(1330.0, 44.0)));
        }
        "10-menu-chat" => {
            a = fresh(false);
            let chat = a.st.chats.iter().find(|c| c.id == "c2").cloned().unwrap();
            with_c(&mut a, |c| app::open_chat_menu(c, &chat, Pos2::new(230.0, 372.0)));
        }
        "11-dialog-delete" => {
            a = fresh(false);
            go(&mut a, Action::AskDeleteChat("c3".into()));
        }
        "12-sidebar-collapsed" => {
            a = fresh(false);
            a.st.settings.sidebar_open = false;
            go(&mut a, Action::OpenChat("c1".into()));
        }
        "13-toasts" => {
            a = fresh(false);
            go(&mut a, Action::CopyDiagnostics);
            go(&mut a, Action::ExportData);
            advance(&mut a, 0.4);
            let tid = a.st.toasts[0].id;
            go(&mut a, Action::ToastAction(tid));
            advance(&mut a, 0.3);
        }

        // ---- settings -----------------------------------------------------
        "14-chat-large-text" => {
            a = fresh(false);
            a.st.settings.font_scale = 1.08;
            go(&mut a, Action::OpenChat("c1".into()));
        }
        "20-settings-general" => {
            a = fresh(false);
            go(&mut a, Action::OpenSettings(SettingsTab::General));
        }
        "21-settings-appearance" => {
            a = fresh(false);
            go(&mut a, Action::OpenSettings(SettingsTab::Appearance));
        }
        "22-settings-models" => {
            a = fresh(false);
            a.st.settings.api_key_saved = true;
            a.st.settings.api_key_last4 = "9f2c".into();
            go(&mut a, Action::OpenSettings(SettingsTab::Models));
        }
        "23-settings-agent" => {
            a = fresh(false);
            go(&mut a, Action::OpenSettings(SettingsTab::Agent));
        }
        "24-settings-notifications" => {
            a = fresh(true);
            go(&mut a, Action::OpenSettings(SettingsTab::Notifications));
        }
        "25-settings-about" => {
            a = fresh(true);
            go(&mut a, Action::OpenSettings(SettingsTab::About));
        }
        "26-settings-extensions" => {
            a = fresh(false);
            go(&mut a, Action::OpenSettings(SettingsTab::Extensions));
        }
        "27-settings-simple" => {
            a = fresh(false);
            a.st.settings.detail_level = DetailLevel::Simple;
            go(&mut a, Action::OpenSettings(SettingsTab::Appearance));
        }
        "28-settings-everything" => {
            a = fresh(true);
            a.st.settings.detail_level = DetailLevel::Complete;
            go(&mut a, Action::OpenSettings(SettingsTab::Appearance));
        }
        "29-settings-everything-agent" => {
            a = fresh(false);
            a.st.settings.detail_level = DetailLevel::Complete;
            go(&mut a, Action::OpenSettings(SettingsTab::Agent));
        }

        // ---- agent --------------------------------------------------------
        "30-agent-home" => {
            a = fresh(false);
            go(&mut a, Action::GoAgent);
            a.st.agent_draft = "Add a request timeout to the fetch helper in src/api/client.ts and cover it with a unit test.".into();
        }
        "31-agent-home-dark" => {
            a = fresh(true);
            go(&mut a, Action::GoAgent);
            a.st.agent_draft = "Add a request timeout to the fetch helper in src/api/client.ts and cover it with a unit test.".into();
            a.st.agent_approvals.write = false;
        }
        "32-task-completed" => {
            a = fresh(false);
            go(&mut a, Action::GoAgent);
            go(&mut a, Action::OpenTask("t1".into()));
        }
        "33-task-inspector" => {
            a = fresh(false);
            go(&mut a, Action::GoAgent);
            go(&mut a, Action::OpenTask("t1".into()));
            go(&mut a, Action::OpenInspector("t1".into(), InspectorTab::Changes));
        }
        "34-task-pending" => {
            a = fresh(false);
            go(&mut a, Action::GoAgent);
            go(&mut a, Action::OpenTask("t3".into()));
        }
        "35-task-failed" => {
            a = fresh(false);
            go(&mut a, Action::GoAgent);
            go(&mut a, Action::OpenTask("t4".into()));
        }
        "36-task-running-dark" => {
            a = fresh(true);
            go(&mut a, Action::GoAgent);
            go(&mut a, Action::OpenTask("t2".into()));
            go(&mut a, Action::OpenInspector("t2".into(), InspectorTab::Checks));
            advance(&mut a, 0.6);
        }

        // ---- library & team ------------------------------------------------
        "40-artifacts" => {
            a = fresh(false);
            a.st.view = View::Artifacts;
            go(&mut a, Action::OpenArtifact("a1".into(), "c1".into()));
            a.st.right_pane = None;
        }
        "41-artifacts-dark" => {
            a = fresh(true);
            a.st.view = View::Artifacts;
            go(&mut a, Action::OpenArtifact("a3".into(), "c2".into()));
            a.st.right_pane = None;
        }
        "42-customize" => {
            a = fresh(false);
            go(&mut a, Action::GoCustomize(ExtKind::Mcp));
        }
        "43-team" => {
            a = fresh(false);
            a.st.team_channel = "ch-general".into();
            go(&mut a, Action::GoTeam);
        }
        "44-team-dark" => {
            a = fresh(true);
            a.st.team_channel = "ch-design".into();
            go(&mut a, Action::GoTeam);
        }

        // ---- updates -------------------------------------------------------
        "50-update-available" => {
            a = fresh(false);
            go(&mut a, Action::OpenUpdate);
            advance(&mut a, 1.3);
            assert!(matches!(a.st.update.stage, UpdateStage::Available { .. }), "update not available: {:?}", a.st.update.stage);
        }
        "51-update-downloading" => {
            a = fresh(false);
            go(&mut a, Action::OpenUpdate);
            advance(&mut a, 1.3);
            go(&mut a, Action::UpdateDownload);
            advance(&mut a, 2.45);
        }
        "52-update-ready" => {
            a = fresh(true);
            go(&mut a, Action::OpenUpdate);
            advance(&mut a, 1.3);
            go(&mut a, Action::UpdateDownload);
            advance(&mut a, 7.2);
            assert!(matches!(a.st.update.stage, UpdateStage::ReadyToRestart { .. }), "not ready: {:?}", a.st.update.stage);
        }
        "53-update-failed" => {
            a = fresh(false);
            go(&mut a, Action::OpenUpdate);
            advance(&mut a, 1.3);
            go(&mut a, Action::UpdateSimulateFailure);
            go(&mut a, Action::UpdateDownload);
            advance(&mut a, 8.0);
            assert!(matches!(a.st.update.stage, UpdateStage::Failed { .. }), "not failed: {:?}", a.st.update.stage);
        }
        "54-update-installing" => {
            a = fresh(false);
            go(&mut a, Action::OpenUpdate);
            advance(&mut a, 1.3);
            go(&mut a, Action::UpdateDownload);
            advance(&mut a, 7.2);
            go(&mut a, Action::UpdateInstall);
            advance(&mut a, 1.35);
            assert!(matches!(a.st.update.stage, UpdateStage::Installing { .. }), "not installing: {:?}", a.st.update.stage);
        }

        // ---- setup ---------------------------------------------------------
        "60-setup-running" => {
            a = fresh(false);
            go(&mut a, Action::OpenSetup);
            advance(&mut a, 2.35);
        }
        "61-setup-done" => {
            a = fresh(false);
            go(&mut a, Action::OpenSetup);
            advance(&mut a, 7.5);
            assert_eq!(a.st.setup.outcome, mars_desktop::update::SetupOutcome::Done);
        }
        "62-setup-failed" => {
            a = fresh(false);
            go(&mut a, Action::OpenSetup);
            go(&mut a, Action::SetupSimulateFailure);
            advance(&mut a, 6.0);
        }

        // ---- onboarding ----------------------------------------------------
        "70-onboarding-welcome" => {
            a = fresh(false);
            go(&mut a, Action::OpenOnboarding);
        }
        "71-onboarding-connect" => {
            a = fresh(false);
            go(&mut a, Action::OpenOnboarding);
            go(&mut a, Action::OnboardNext);
            a.st.onboarding.key_input = "sk-or-v1-8f2c41d0a8b3e6f5c7d2a1b0e9f83c64".into();
            go(&mut a, Action::OnboardTestKey);
            advance(&mut a, 1.6);
        }
        "72-onboarding-ready" => {
            a = fresh(false);
            go(&mut a, Action::OpenOnboarding);
            go(&mut a, Action::OnboardNext);
            a.st.onboarding.key_input = "sk-or-v1-8f2c41d0a8b3e6f5c7d2a1b0e9f83c64".into();
            go(&mut a, Action::OnboardTestKey);
            advance(&mut a, 1.6);
            go(&mut a, Action::OnboardNext);
        }

        // ---- sheets --------------------------------------------------------
        "80-shortcuts" => {
            a = fresh(false);
            go(&mut a, Action::OpenShortcuts);
        }
        "81-about" => {
            a = fresh(false);
            go(&mut a, Action::OpenAbout);
        }
        "82-crash" => {
            a = fresh(false);
            a.st.settings.crash_test = true;
        }

        // ---- Wave 1: Rovers, Outposts, Drones, view tools, Mission Map, Bases ----
        "90-outpost-rover-header" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
        }
        "91-outpost-header-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenChat("c1".into()));
        }
        "92-view-workbench" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::SetViewPreset("c1".into(), mars_desktop::viewplan::ViewPreset::Workbench));
        }
        "93-view-review-fit" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::RoverFitView("c1".into()));
            advance(&mut a, 0.4);
        }
        "94-view-board-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenChat("c2".into()));
            go(&mut a, Action::SetViewPreset("c2".into(), mars_desktop::viewplan::ViewPreset::Board));
        }
        "95-view-focus" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c2".into()));
            go(&mut a, Action::SetViewPreset("c2".into(), mars_desktop::viewplan::ViewPreset::Focus));
        }
        "96-view-undo-toast" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::SetViewPreset("c1".into(), mars_desktop::viewplan::ViewPreset::Workbench));
            go(&mut a, Action::RoverFitView("c1".into()));
            advance(&mut a, 0.4);
            go(&mut a, Action::UndoView("c1".into()));
            advance(&mut a, 0.2);
        }
        "97-map-live" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::OpenMissionMap("c1".into()));
            go(&mut a, Action::MapSelect(Some("drone-d1".into())));
        }
        "98-map-replay-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::OpenMissionMap("c1".into()));
            go(&mut a, Action::MapStep(6));
            go(&mut a, Action::MapSelect(Some("tool-edit-0".into())));
        }
        "99-map-plain-outpost" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c4".into()));
            go(&mut a, Action::OpenMissionMap("c4".into()));
        }
        "100-bases-list" => {
            a = fresh(false);
            go(&mut a, Action::OpenBases);
        }
        "101-bases-studio" => {
            a = fresh(false);
            go(&mut a, Action::OpenBases);
            go(&mut a, Action::BasesSelect("studio".into()));
        }
        "102-bases-colab" => {
            a = fresh(false);
            go(&mut a, Action::OpenBases);
            go(&mut a, Action::BasesSelect("colab".into()));
        }
        "103-bases-add-computer" => {
            a = fresh(false);
            go(&mut a, Action::OpenBases);
            go(&mut a, Action::BasesAddMode(Some(BasesAdd::Computer)));
            advance(&mut a, 43.0);
        }
        "104-bases-add-colab" => {
            a = fresh(false);
            go(&mut a, Action::OpenBases);
            go(&mut a, Action::BasesAddMode(Some(BasesAdd::Colab)));
        }
        "105-bases-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenBases);
        }
        "106-settings-bases" => {
            a = fresh(false);
            go(&mut a, Action::OpenSettings(SettingsTab::Bases));
        }
        "107-view-workbench-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::SetViewPreset("c1".into(), mars_desktop::viewplan::ViewPreset::Workbench));
        }
        "108-view-review-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::RoverFitView("c1".into()));
            advance(&mut a, 0.4);
        }
        "109-view-board-light" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::SetViewPreset("c1".into(), mars_desktop::viewplan::ViewPreset::Board));
        }
        "110-view-focus-dark" => {
            a = fresh(true);
            go(&mut a, Action::OpenChat("c2".into()));
            go(&mut a, Action::SetViewPreset("c2".into(), mars_desktop::viewplan::ViewPreset::Focus));
        }
        "111-view-workbench-narrow" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::SetViewPreset("c1".into(), mars_desktop::viewplan::ViewPreset::Workbench));
        }
        "112-view-chip-quiet" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::RoverFitView("c1".into()));
            advance(&mut a, 6.5);
        }
        "113-map-flow-selected" => {
            a = fresh(false);
            go(&mut a, Action::OpenChat("c1".into()));
            go(&mut a, Action::OpenMissionMap("c1".into()));
            go(&mut a, Action::MapSelect(Some("e-check-unit".into())));
        }

        // ---- Local host (Wave 2: X0/X1) -----------------------------------
        // The path shown in these shots is display text only; the offline and
        // failed shots never read a file. The connected shots inject host
        // state directly so the layout renders headlessly with no network.
        "120-host-offline" => {
            a = fresh(false);
            a.st.host_connection_path = "~/.mars/connection.json".into();
            go(&mut a, Action::OpenSettings(SettingsTab::Host));
        }
        "121-host-connected" => {
            a = fresh(false);
            host_demo_connected(&mut a);
            go(&mut a, Action::OpenSettings(SettingsTab::Host));
        }
        "122-host-failed" => {
            a = fresh(false);
            a.st.host_connection_path = "~/.mars/connection.json".into();
            let msg = "Could not open the connection file.".to_string();
            a.st.host = HostUi::Failed(msg.clone());
            a.st.host_last_action = Some(msg);
            go(&mut a, Action::OpenSettings(SettingsTab::Host));
        }
        "123-host-connected-dark" => {
            a = fresh(true);
            host_demo_connected(&mut a);
            go(&mut a, Action::OpenSettings(SettingsTab::Host));
        }

        // ---- Skydive (live computer-use session surface) ------------------
        "124-skydive-consent" => {
            a = fresh(false);
            go(&mut a, Action::OpenSkydive);
        }
        "125-skydive-active" => {
            a = fresh(false);
            skydive_demo_active(&mut a);
        }
        "126-skydive-confirm" => {
            a = fresh(false);
            skydive_demo_active(&mut a);
            let now_ms = a.st.skydive_now_ms();
            use mars_desktop::skydive::{Action as SkyAction, ActionRequest, Effect, MouseButton};
            let outcome = a.st.skydive.engine.submit_action(
                ActionRequest {
                    action: SkyAction::Click { x: 640.0, y: 300.0, button: MouseButton::Left },
                    effect: Effect::SendMessage,
                    summary: "Send the email to Dana".into(),
                },
                now_ms,
            );
            assert!(matches!(outcome, mars_desktop::skydive::ActionOutcome::NeedsConfirmation { .. }), "expected a pending confirmation");
        }
        "127-skydive-active-dark" => {
            a = fresh(true);
            skydive_demo_active(&mut a);
        }
        "128-skydive-consent-narrow" => {
            a = fresh(false);
            go(&mut a, Action::OpenSkydive);
        }

        _ => return None,
    }
    Some(a)
}

const ALL: &[&str] = &[
    "01-home-light",
    "02-home-dark",
    "03-chat-light",
    "04-chat-dark",
    "05-chat-artifact",
    "06-chat-streaming",
    "07-palette",
    "08-palette-query",
    "09-menu-app",
    "10-menu-chat",
    "11-dialog-delete",
    "12-sidebar-collapsed",
    "13-toasts",
    "14-chat-large-text",
    "20-settings-general",
    "21-settings-appearance",
    "22-settings-models",
    "23-settings-agent",
    "24-settings-notifications",
    "25-settings-about",
    "26-settings-extensions",
    "27-settings-simple",
    "28-settings-everything",
    "29-settings-everything-agent",
    "30-agent-home",
    "31-agent-home-dark",
    "32-task-completed",
    "33-task-inspector",
    "34-task-pending",
    "35-task-failed",
    "36-task-running-dark",
    "40-artifacts",
    "41-artifacts-dark",
    "42-customize",
    "43-team",
    "44-team-dark",
    "50-update-available",
    "51-update-downloading",
    "52-update-ready",
    "53-update-failed",
    "54-update-installing",
    "60-setup-running",
    "61-setup-done",
    "62-setup-failed",
    "70-onboarding-welcome",
    "71-onboarding-connect",
    "72-onboarding-ready",
    "80-shortcuts",
    "81-about",
    "82-crash",
    "90-outpost-rover-header",
    "91-outpost-header-dark",
    "92-view-workbench",
    "93-view-review-fit",
    "94-view-board-dark",
    "95-view-focus",
    "96-view-undo-toast",
    "97-map-live",
    "98-map-replay-dark",
    "99-map-plain-outpost",
    "100-bases-list",
    "101-bases-studio",
    "102-bases-colab",
    "103-bases-add-computer",
    "104-bases-add-colab",
    "105-bases-dark",
    "106-settings-bases",
    "107-view-workbench-dark",
    "108-view-review-dark",
    "109-view-board-light",
    "110-view-focus-dark",
    "111-view-workbench-narrow",
    "112-view-chip-quiet",
    "113-map-flow-selected",
    "120-host-offline",
    "121-host-connected",
    "122-host-failed",
    "123-host-connected-dark",
    "124-skydive-consent",
    "125-skydive-active",
    "126-skydive-confirm",
    "127-skydive-active-dark",
    "128-skydive-consent-narrow",
];

fn main() {
    std::fs::create_dir_all(OUT).unwrap();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let selected: Vec<&str> = ALL.iter().copied().filter(|n| args.is_empty() || args.iter().any(|f| n.contains(f.as_str()))).collect();
    if selected.is_empty() {
        eprintln!("no scenario matches {:?}", args);
        std::process::exit(1);
    }
    let total = std::time::Instant::now();
    for name in selected {
        let t0 = std::time::Instant::now();
        let Some(mut app) = scenario(name) else {
            eprintln!("unknown scenario {name}");
            continue;
        };
        let (sw, sh) = if name.ends_with("-narrow") { (1100u32, 800u32) } else { (W, H) };
        let mut h = Headless::new(sw, sh);
        h.shoot(&mut app, name);
        println!("{name}: {:.0} ms", t0.elapsed().as_secs_f64() * 1000.0);
    }
    println!("done: {} shot(s) in {:.1}s", ALL.iter().filter(|n| args.is_empty() || args.iter().any(|f| n.contains(f.as_str()))).count(), total.elapsed().as_secs_f64());
}
