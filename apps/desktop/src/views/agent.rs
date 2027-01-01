//! Agent home (task composer, approvals, checks) and the task view with its
//! inspector: timeline, host checks, verdict, diffs and evidence.

use egui::{Align2, Color32, CornerRadius, CursorIcon, Id, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, Vec2};

use crate::app::C;
use crate::icons::{self, Icon};
use crate::markdown;
use crate::model::*;
use crate::state::*;
use crate::theme::{with_alpha, alpha, font, mix, mono, radius, serif, Theme, Weight};
use crate::widgets::{self, BtnKind, BtnSize, Paint, PillTone};
use crate::views::home::{composer_in_layout, CompKind};
use crate::views::centered_scroll;

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

pub fn status_icon(status: TaskStatus) -> Icon {
    match status {
        TaskStatus::Pending => Icon::Clock,
        TaskStatus::Running => Icon::Bot,
        TaskStatus::Paused => Icon::Pause,
        TaskStatus::Completed => Icon::ShieldCheck,
        TaskStatus::Cancelled => Icon::CircleMinus,
        TaskStatus::Failed => Icon::CircleX,
    }
}

pub fn status_tone(status: TaskStatus) -> PillTone {
    match status {
        TaskStatus::Pending => PillTone::Warning,
        TaskStatus::Running => PillTone::Brand,
        TaskStatus::Completed => PillTone::Success,
        TaskStatus::Failed => PillTone::Danger,
        TaskStatus::Paused | TaskStatus::Cancelled => PillTone::Neutral,
    }
}

pub fn verdict_tone(v: VerdictState) -> PillTone {
    match v {
        VerdictState::Verified => PillTone::Success,
        VerdictState::Failed | VerdictState::Stale => PillTone::Danger,
        VerdictState::Inconclusive => PillTone::Warning,
        VerdictState::Unverified => PillTone::Outline,
    }
}

fn section_title(ui: &mut Ui, th: &Theme, text: &str, col_w: f32) -> Rect {
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
    ui.painter().label_at(Pos2::new(r.left(), r.bottom() - 9.0), Align2::LEFT_CENTER, text, font(Weight::SemiBold, 12.5), th.pal.text_secondary);
    r
}

fn card(ui: &mut Ui, th: &Theme, w: f32, h: f32, fill: Option<Color32>, border: Option<Color32>, radius_c: u8) -> Rect {
    let (r, _) = ui.allocate_exact_size(Vec2::new(w, h), Sense::hover());
    let p = ui.painter();
    p.rect_filled(r, radius_c, fill.unwrap_or(th.pal.bg_card));
    if let Some(b) = border {
        p.rect_stroke(r.shrink(0.5), CornerRadius::same(radius_c), Stroke::new(1.0, b), StrokeKind::Inside);
    }
    r
}

fn timeline_event_icon(name: &str) -> Icon {
    match name {
        "brain" => Icon::Brain,
        "file-text" => Icon::FileText,
        "square-pen" => Icon::SquarePen,
        "flask-conical" => Icon::FlaskConical,
        "message-square-text" => Icon::MessageSquareText,
        "message-square" => Icon::MessageSquare,
        "play" => Icon::Play,
        "check" => Icon::Check,
        "shield-check" => Icon::ShieldCheck,
        "terminal" => Icon::Terminal,
        _ => Icon::CircleDot,
    }
}

// ---------------------------------------------------------------------------
// Agent home
// ---------------------------------------------------------------------------

pub fn draw_agent(c: &mut C, ui: &mut Ui, rect: Rect) {
    let th = c.th;
    let pal = &th.pal;
    let col_w = (rect.width() - 48.0).clamp(320.0, 760.0);
    centered_scroll(ui, rect, "agent-scroll", col_w, |ui| {
        ui.add_space(26.0);
        // Header
        let p = ui.painter().clone();
        let hg = p.layout("What should the agent do?".to_string(), serif(40.0), pal.text_primary, col_w);
        let (hr, _) = ui.allocate_exact_size(Vec2::new(col_w, hg.size().y + 4.0), Sense::hover());
        p.galley(hr.min, hg, pal.text_primary);
        let sub = "MARS plans the change, edits a copy of your project, runs your checks in a sandbox and keeps a verdict for that exact revision.";
        let sg = p.layout_job(markdown::plain_job(sub, font(Weight::Regular, 14.0), pal.text_secondary, col_w - 10.0, 1.55, 14.0));
        let (sr, _) = ui.allocate_exact_size(Vec2::new(col_w, sg.size().y), Sense::hover());
        p.galley(sr.min, sg.clone(), pal.text_secondary);
        ui.add_space(18.0);

        composer_in_layout(ui, c, col_w, CompKind::Agent);
        ui.add_space(14.0);

        // ---- Approvals ----
        let ap_f = font(Weight::Medium, 12.5);
        let (label_r, _) = ui.allocate_exact_size(Vec2::new(col_w, 22.0), Sense::hover());
        ui.painter().label_at(Pos2::new(label_r.left(), label_r.center().y), Align2::LEFT_CENTER, "Approvals for the next task", ap_f, pal.text_secondary);
        ui.add_space(6.0);
        let gap = 10.0;
        let cw = (col_w - gap * 2.0) / 3.0;
        let ch = 64.0;
        let (row_r, _) = ui.allocate_exact_size(Vec2::new(col_w, ch), Sense::hover());
        let items: [(ApprovalKind, Icon, &str, &str, bool); 3] = [
            (ApprovalKind::Read, Icon::Eye, "Read", "Inspect project files", c.st.agent_approvals.read),
            (ApprovalKind::Write, Icon::Pencil, "Write", "Edit the project copy", c.st.agent_approvals.write),
            (ApprovalKind::Execute, Icon::Terminal, "Execute", "Run checks in the sandbox", c.st.agent_approvals.execute),
        ];
        for (i, (kind, icon, title, desc, on)) in items.iter().enumerate() {
            let r = Rect::from_min_size(Pos2::new(row_r.left() + (cw + gap) * i as f32, row_r.top()), Vec2::new(cw, ch));
            let id = Id::new(("agent-approval", i));
            let resp = ui.interact(r, id, Sense::click());
            let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.12);
            let on_t = ui.ctx().animate_bool_with_time(id.with("on"), *on, 0.16);
            let fill = mix(pal.bg_card, pal.clay_soft, on_t);
            let border = mix(mix(pal.border, pal.border_strong, hv), alpha(pal.clay, 0.8), on_t);
            p.rect_filled(r, 12.0, fill);
            p.rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, border), StrokeKind::Inside);
            let ic_col = mix(pal.text_muted, if pal.dark { pal.clay } else { pal.brand }, on_t);
            icons::paint_at(ui, *icon, Pos2::new(r.left() + 14.0 + 8.0, r.top() + 19.0), 16.0, ic_col);
            p.label_at(Pos2::new(r.left() + 40.0, r.top() + 19.0), Align2::LEFT_CENTER, title, font(Weight::SemiBold, 13.5), pal.text_primary);
            // Check circle
            let cc = Pos2::new(r.right() - 20.0, r.top() + 19.0);
            if on_t > 0.02 {
                p.circle_filled(cc, 8.0, alpha(if pal.dark { pal.clay } else { pal.brand }, on_t));
                icons::paint_at(ui, Icon::Check, cc, 11.0, alpha(Color32::WHITE, on_t));
            }
            if on_t < 0.98 {
                p.circle_stroke(cc, 7.5, Stroke::new(1.25, alpha(mix(pal.border_strong, pal.border, on_t), 1.0 - on_t)));
            }
            let dg = p.layout_job(markdown::plain_job(desc, font(Weight::Regular, 12.0), pal.text_secondary, cw - 28.0, 1.4, 12.0));
            p.galley(Pos2::new(r.left() + 14.0, r.top() + 34.0), dg, pal.text_secondary);
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if resp.clicked() {
                c.push(Action::SetAgentApproval(*kind, !*on));
            }
        }
        ui.add_space(14.0);

        // ---- Required checks ----
        let (label_r, _) = ui.allocate_exact_size(Vec2::new(col_w, 22.0), Sense::hover());
        ui.painter().label_at(Pos2::new(label_r.left(), label_r.center().y), Align2::LEFT_CENTER, "Required checks", font(Weight::Medium, 12.5), pal.text_secondary);
        ui.add_space(6.0);
        let chk_h = 46.0;
        let (crow, _) = ui.allocate_exact_size(Vec2::new(col_w, chk_h), Sense::hover());
        let checks: [(CheckKind, &str, &str, bool); 3] = [
            (CheckKind::Unit, "Unit tests", "bun test", c.st.agent_unit),
            (CheckKind::Typecheck, "Typecheck", "tsc --noEmit", c.st.agent_typecheck),
            (CheckKind::Lint, "Lint", "biome check", c.st.agent_lint),
        ];
        for (i, (kind, title, cmd, on)) in checks.iter().enumerate() {
            let r = Rect::from_min_size(Pos2::new(crow.left() + (cw + gap) * i as f32, crow.top()), Vec2::new(cw, chk_h));
            let id = Id::new(("agent-check", i));
            let resp = ui.interact(r, id, Sense::click());
            let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.12);
            p.rect_filled(r, 12.0, mix(pal.bg_card, pal.bg_table_head, hv * 0.6));
            p.rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, mix(pal.border, pal.border_strong, hv)), StrokeKind::Inside);
            let br = Rect::from_min_size(Pos2::new(r.left() + 12.0, r.top() + 14.5), Vec2::splat(17.0));
            if *on {
                p.rect_filled(br, 5.0, if pal.dark { pal.clay } else { pal.brand });
                icons::paint_at(ui, Icon::Check, br.center(), 12.0, Color32::WHITE);
            } else {
                p.rect_filled(br, 5.0, pal.bg_card);
                p.rect_stroke(br.shrink(0.5), CornerRadius::same(5), Stroke::new(1.25, pal.border_strong), StrokeKind::Inside);
            }
            p.label_at(Pos2::new(br.right() + 9.0, r.top() + 14.0), Align2::LEFT_CENTER, title, font(Weight::Medium, 12.5), pal.text_primary);
            p.label_at(Pos2::new(br.right() + 9.0, r.top() + 30.0), Align2::LEFT_CENTER, cmd, mono(10.5), pal.text_secondary);
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if resp.clicked() {
                c.push(Action::SetAgentCheck(*kind, !*on));
            }
        }
        let any_check = c.st.agent_unit || c.st.agent_typecheck || c.st.agent_lint;
        if !any_check {
            ui.add_space(8.0);
            let (wr, _) = ui.allocate_exact_size(Vec2::new(col_w, 20.0), Sense::hover());
            icons::paint_at(ui, Icon::CircleAlert, Pos2::new(wr.left() + 8.0, wr.center().y), 14.0, pal.warning);
            p.label_at(Pos2::new(wr.left() + 22.0, wr.center().y), Align2::LEFT_CENTER, "Without checks a task finishes unverified and cannot be exported.", font(Weight::Regular, 12.5), pal.warning);
        }

        // ---- Paid model consent ----
        let model = model_info(&c.st.agent_model).clone();
        if model.tier == ModelTier::Paid && !c.st.agent_paid_consent {
            ui.add_space(10.0);
            let r = card(ui, th, col_w, 58.0, Some(pal.warning_bg), Some(alpha(pal.warning, 0.3)), 12);
            let text = "Allow the paid model for the next task";
            let resp = ui.interact(r, Id::new("agent-paid-consent"), Sense::click());
            let br = Rect::from_min_size(Pos2::new(r.left() + 14.0, r.top() + 14.0), Vec2::splat(17.0));
            p.rect_filled(br, 5.0, pal.bg_card);
            p.rect_stroke(br.shrink(0.5), CornerRadius::same(5), Stroke::new(1.25, pal.border_strong), StrokeKind::Inside);
            p.label_at(Pos2::new(br.right() + 10.0, r.top() + 22.0), Align2::LEFT_CENTER, text, font(Weight::Medium, 13.0), pal.text_primary);
            p.label_at(Pos2::new(br.right() + 10.0, r.top() + 40.0), Align2::LEFT_CENTER, &format!("{} bills about $0.12 for a task like this. Free models stay the default.", model.name), font(Weight::Regular, 12.0), pal.text_secondary);
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if resp.clicked() {
                c.push(Action::ToggleAgentPaidConsent);
            }
        }

        // ---- Sandbox status + start ----
        ui.add_space(14.0);
        let (sr, _) = ui.allocate_exact_size(Vec2::new(col_w, 40.0), Sense::hover());
        let checking = c.st.sandbox_check.is_some();
        let sb_color = if c.st.settings.sandbox_ready { pal.success } else { pal.warning };
        let sb_text = if checking {
            "Checking Docker and the pinned image…".to_string()
        } else if c.st.settings.sandbox_ready {
            "Sandbox ready · checks run with no network access".to_string()
        } else {
            "Sandbox image not installed · checks cannot run yet".to_string()
        };
        let mut left_x = sr.left();
        if checking {
            widgets::asterisk(ui, th, Pos2::new(sr.left() + 8.0, sr.center().y), 14.0, c.now, true, None);
            left_x += 20.0;
        } else {
            widgets::status_dot(ui, Pos2::new(sr.left() + 6.0, sr.center().y), sb_color, false, c.now);
            left_x += 16.0;
        }
        let st_r = p.label_at(Pos2::new(left_x, sr.center().y), Align2::LEFT_CENTER, &sb_text, font(Weight::Regular, 12.5), pal.text_secondary);
        let start_w = 150.0;
        if !c.st.settings.sandbox_ready && !checking {
            let br = Rect::from_min_size(Pos2::new(sr.right() - start_w - 12.0 - 118.0, sr.center().y - 15.0), Vec2::new(106.0, 30.0));
            if widgets::button_at(ui, th, br, BtnKind::Secondary, "Install sandbox", Some(Icon::Download), None, BtnSize::Sm, false, "agent-install-sandbox").clicked() {
                c.push(Action::OpenSetup);
            }
        } else if c.st.settings.sandbox_ready && st_r.right() > sr.right() - start_w - 12.0 {
            let _ = st_r;
        }
        let has_draft = !c.st.agent_draft.trim().is_empty();
        let paid_block = model.tier == ModelTier::Paid && !c.st.agent_paid_consent;
        let can_start = has_draft && !paid_block;
        let br = Rect::from_min_size(Pos2::new(sr.right() - start_w, sr.center().y - 19.0), Vec2::new(start_w, 38.0));
        let start_resp = widgets::button_at(ui, th, br, BtnKind::Primary, "Start task", Some(Icon::Play), None, BtnSize::Lg, !can_start, "agent-start");
        widgets::tip(&mut c.st.tooltip, ui, "agent-start", br, if paid_block { "Turn on paid model consent first" } else if !has_draft { "Describe the task first" } else { "Create the task, then review and start it" }, Some("⌘↵"));
        if start_resp.clicked() && can_start {
            c.push(Action::StartAgentFromComposer);
        }

        // ---- Tasks ----
        ui.add_space(28.0);
        let (hr2, _) = ui.allocate_exact_size(Vec2::new(col_w, 30.0), Sense::hover());
        p.line_segment([Pos2::new(hr2.left(), hr2.center().y), Pos2::new(hr2.right(), hr2.center().y)], Stroke::new(1.0, pal.divider));
        ui.add_space(18.0);
        let tasks = c.st.tasks.clone();
        let (tr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
        p.label_at(Pos2::new(tr.left(), tr.center().y), Align2::LEFT_CENTER, "Tasks", font(Weight::SemiBold, 15.0), pal.text_primary);
        let tw = p.measure("Tasks", font(Weight::SemiBold, 15.0)).x;
        let count = tasks.len().to_string();
        let cw_pill = p.measure(&count, crate::theme::num(13.5)).x + 14.0;
        let cp = Rect::from_center_size(Pos2::new(tr.left() + tw + 12.0 + cw_pill * 0.5, tr.center().y), Vec2::new(cw_pill, 19.0));
        p.rect_filled(cp, radius::PILL, pal.neutral_bg);
        p.label_at(cp.center(), Align2::CENTER_CENTER, &count, crate::theme::num(13.5), pal.text_secondary);
        p.label_at(Pos2::new(tr.right(), tr.center().y), Align2::RIGHT_CENTER, "Needs you first, then most recent", font(Weight::Regular, 12.0), pal.text_muted);
        ui.add_space(10.0);

        if tasks.is_empty() {
            let r = card(ui, th, col_w, 110.0, None, Some(pal.border), 12);
            icons::paint_at(ui, Icon::Inbox, Pos2::new(r.center().x, r.top() + 36.0), 24.0, pal.text_muted);
            p.label_at(Pos2::new(r.center().x, r.top() + 66.0), Align2::CENTER_CENTER, "No tasks yet", font(Weight::Medium, 13.5), pal.text_primary);
            p.label_at(Pos2::new(r.center().x, r.top() + 86.0), Align2::CENTER_CENTER, "Describe a change above and MARS will track it here.", font(Weight::Regular, 12.5), pal.text_muted);
        } else {
            let mut ordered = tasks.clone();
            ordered.sort_by_key(|t| {
                let rank = match t.status {
                    TaskStatus::Running => 0,
                    TaskStatus::Pending => 1,
                    TaskStatus::Paused => 2,
                    TaskStatus::Failed => 3,
                    TaskStatus::Completed => 4,
                    TaskStatus::Cancelled => 5,
                };
                (rank, -t.updated_at)
            });
            for t in &ordered {
                draw_task_row(ui, c, t, col_w);
                ui.add_space(10.0);
            }
        }
        ui.add_space(28.0);
    });
}

fn draw_task_row(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let running = t.status == TaskStatus::Running;
    let h = if running { 92.0 } else { 84.0 };
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    let id = Id::new(("agent-task", t.id.as_str()));
    let resp = ui.interact(r, id, Sense::click());
    let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.12);
    p.soft_shadow(r, 12, 16.0 * hv, 4.0, alpha(Color32::BLACK, if pal.dark { 55.0 * hv } else { 18.0 * hv }));
    p.rect_filled(r, 12.0, mix(pal.bg_card, pal.bg_table_head, hv * 0.5));
    p.rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, mix(pal.border, pal.border_strong, hv)), StrokeKind::Inside);
    // Status badge
    let sc = Pos2::new(r.left() + 16.0 + 15.0, r.top() + 16.0 + 15.0);
    let (tbg, tfg) = match t.status {
        TaskStatus::Running => (pal.clay_soft, c.accent()),
        TaskStatus::Pending => (pal.warning_bg, pal.warning),
        TaskStatus::Completed => (pal.success_bg, pal.success),
        TaskStatus::Failed => (pal.danger_bg, pal.danger),
        _ => (pal.neutral_bg, pal.text_secondary),
    };
    p.rect_filled(Rect::from_center_size(sc, Vec2::splat(30.0)), 9.0, tbg);
    if running {
        widgets::asterisk(ui, th, sc, 17.0, c.now, true, Some(tfg));
    } else {
        icons::paint_at(ui, status_icon(t.status), sc, 16.0, tfg);
    }
    let tx = r.left() + 16.0 + 30.0 + 12.0;
    let tf = font(Weight::SemiBold, 14.5);
    let shown = p.ellipsize(&t.title, tf.clone(), col_w - (tx - r.left()) - 44.0);
    p.label_at(Pos2::new(tx, r.top() + 26.0), Align2::LEFT_CENTER, &shown, tf, pal.text_primary);
    // Pills row
    let py = r.top() + 52.0;
    let mut px = tx;
    let pr = widgets::pill_at(ui, th, Pos2::new(px, py), Align2::LEFT_CENTER, t.status.label(), status_tone(t.status), None, running, 11.5);
    px = pr.right() + 6.0;
    if t.needs_attention && t.status == TaskStatus::Pending {
        let nr = widgets::pill_at(ui, th, Pos2::new(px, py), Align2::LEFT_CENTER, "Needs you", PillTone::Brand, None, false, 11.5);
        px = nr.right() + 6.0;
    }
    if t.status == TaskStatus::Completed || t.status == TaskStatus::Failed {
        let v = t.effective_verdict();
        let vr = widgets::pill_at(ui, th, Pos2::new(px, py), Align2::LEFT_CENTER, v.label(), verdict_tone(v), None, false, 11.5);
        px = vr.right() + 6.0;
    }
    let meta = format!("{} · r{} · {}", model_info(&t.model).name, t.revision, clock_label(t.updated_at));
    p.label_at(Pos2::new(px + 2.0, py + 0.5), Align2::LEFT_CENTER, &meta, font(Weight::Regular, 11.5), pal.text_secondary);
    icons::paint_at(ui, Icon::ChevronRight, Pos2::new(r.right() - 18.0, r.center().y), 16.0, mix(pal.text_muted, pal.text_primary, hv));
    if running {
        widgets::progress_bar(ui, th, Rect::from_min_size(Pos2::new(r.left() + 16.0, r.bottom() - 11.0), Vec2::new(col_w - 32.0, 3.0)), 0.0, true, alpha(c.accent(), 0.8));
    }
    if resp.hovered() {
        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
    }
    if resp.clicked() {
        c.push(Action::OpenTask(t.id.clone()));
    }
    if resp.secondary_clicked() {
        if let Some(pos) = ui.input(|i| i.pointer.interact_pos()) {
            open_task_menu(c, t, pos);
        }
    }
}

fn open_task_menu(c: &mut C, t: &Task, anchor: Pos2) {
    let mut items = vec![
        MenuItem::icon(Icon::SquareTerminal, "Open task", Action::OpenTask(t.id.clone())),
        MenuItem::icon(Icon::FileText, "Copy request", Action::CopyText(t.request.clone(), "Request".into())),
        MenuItem::icon(Icon::PanelRight, "Open inspector", Action::OpenInspector(t.id.clone(), InspectorTab::Overview)),
    ];
    if t.can_export() {
        items.push(MenuItem::icon(Icon::Download, "Export patch…", Action::ExportPatch(t.id.clone())));
    }
    if t.status == TaskStatus::Running {
        items.push(MenuItem::sep_line());
        items.push(MenuItem::danger("Cancel task", Action::CancelTask(t.id.clone())));
    }
    let id = format!("task-menu:{}", t.id);
    c.st.open_menu(&id, anchor, items, 226.0);
}

// ---------------------------------------------------------------------------
// Task view
// ---------------------------------------------------------------------------

fn export_reason(t: &Task) -> &'static str {
    if t.can_export() {
        return "Save the verified patch and its receipt outside the project folder";
    }
    if t.status == TaskStatus::Running {
        "Wait for the task to finish and pass its checks"
    } else if t.status == TaskStatus::Pending {
        "Start the task first"
    } else if t.status == TaskStatus::Failed {
        "A required check failed. Fix it and run the checks again."
    } else if t.effective_verdict() == VerdictState::Stale {
        "The verdict is stale. Run the checks again."
    } else {
        "No required checks ran, so there is no verified patch to export"
    }
}

pub fn draw_task(c: &mut C, ui: &mut Ui, rect: Rect, task_id: &str) {
    let Some(task) = c.st.task(task_id).cloned() else {
        let th = c.th;
        ui.painter().label_at(rect.center(), Align2::CENTER_CENTER, "This task no longer exists.", font(Weight::Regular, 14.0), th.pal.text_secondary);
        return;
    };
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();

    let insp = match &c.st.right_pane {
        Some(RightPane::Inspector { task_id: tid, tab }) if tid == task_id => Some(*tab),
        _ => None,
    };
    let mut main_rect = rect;
    if let Some(tab) = insp {
        let pw = c.st.right_pane_width.clamp(320.0, 680.0).min((rect.width() - 420.0).max(300.0));
        let pane_rect = Rect::from_min_max(Pos2::new(rect.right() - pw, rect.top()), rect.max);
        main_rect = Rect::from_min_max(rect.min, Pos2::new(rect.right() - pw, rect.bottom()));
        inspector_pane(c, ui, pane_rect, &task, tab);
    }

    // ---- Header bar ----
    let hdr = Rect::from_min_size(main_rect.min, Vec2::new(main_rect.width(), 50.0));
    p.hline(hdr.left()..=hdr.right(), hdr.bottom(), Stroke::new(1.0, pal.divider));
    let back_w = 78.0;
    let back_r = Rect::from_center_size(Pos2::new(hdr.left() + 12.0 + back_w * 0.5, hdr.center().y), Vec2::new(back_w, 30.0));
    if widgets::button_at(ui, th, back_r, BtnKind::Ghost, "Agent", Some(Icon::ArrowLeft), None, BtnSize::Sm, false, "task-back").clicked() {
        c.push(Action::GoAgent);
    }
    let crumb_x = back_r.right() + 6.0;
    let crumb_max = (hdr.right() - 250.0 - crumb_x).max(40.0);
    let crumb = p.ellipsize(&task.title, font(Weight::Medium, 13.0), crumb_max);
    p.label_at(Pos2::new(crumb_x, hdr.center().y), Align2::LEFT_CENTER, &crumb, font(Weight::Medium, 13.0), pal.text_secondary);

    // Right-hand actions.
    let mut x = hdr.right() - 10.0;
    let mr = Rect::from_center_size(Pos2::new(x - 14.0, hdr.center().y), Vec2::splat(28.0));
    let mopen = c.st.menu.as_ref().map(|m| m.id == format!("task:{}", task.id)).unwrap_or(false);
    if widgets::icon_button_at(ui, th, mr, Icon::Ellipsis, 16.0, BtnKind::Ghost, mopen, "task-more").clicked() {
        if mopen {
            c.st.menu = None;
        } else {
            open_task_view_menu(c, &task, Pos2::new(mr.left() - 190.0, mr.bottom() + 2.0));
        }
    }
    widgets::tip(&mut c.st.tooltip, ui, "task-more", mr, "More actions", None);
    x -= 30.0;
    let rr = Rect::from_center_size(Pos2::new(x - 14.0, hdr.center().y), Vec2::splat(28.0));
    if widgets::icon_button_at(ui, th, rr, Icon::RefreshCw, 16.0, BtnKind::Ghost, false, "task-refresh").clicked() {
        c.push(Action::RefreshTask(task.id.clone()));
    }
    widgets::tip(&mut c.st.tooltip, ui, "task-refresh", rr, "Refresh status", None);
    x -= 34.0;
    let exp_w = 118.0;
    let exp_r = Rect::from_min_size(Pos2::new(x - exp_w, hdr.center().y - 15.0), Vec2::new(exp_w, 30.0));
    let can = task.can_export();
    let label = if task.exported_path.is_some() { "Export again" } else { "Export patch" };
    if widgets::button_at(ui, th, exp_r, if can { BtnKind::Primary } else { BtnKind::Secondary }, label, Some(if can { Icon::Download } else { Icon::Lock }), None, BtnSize::Sm, !can, "task-export").clicked() {
        c.push(Action::ExportPatch(task.id.clone()));
    }
    widgets::tip(&mut c.st.tooltip, ui, "task-export", exp_r, export_reason(&task), None);

    // ---- Content ----
    let body = Rect::from_min_max(Pos2::new(main_rect.left(), hdr.bottom()), main_rect.max);
    let col_w = (body.width() - 48.0).clamp(320.0, 760.0);
    centered_scroll(ui, body, ("task-scroll", task_id), col_w, |ui| {
        ui.add_space(22.0);
        task_body(ui, c, &task, col_w);
        ui.add_space(30.0);
    });
}

fn open_task_view_menu(c: &mut C, t: &Task, anchor: Pos2) {
    let mut items = vec![
        MenuItem::icon(Icon::PanelRight, "Open inspector", Action::OpenInspector(t.id.clone(), InspectorTab::Overview)),
        MenuItem::icon(Icon::FileText, "Copy request", Action::CopyText(t.request.clone(), "Request".into())),
    ];
    if !t.patch_sha256.is_empty() {
        items.push(MenuItem::icon(Icon::Hash, "Copy patch SHA-256", Action::CopyText(t.patch_sha256.clone(), "Patch digest".into())));
    }
    items.push(MenuItem::sep_line());
    match t.status {
        TaskStatus::Pending => items.push(MenuItem::icon(Icon::Play, "Start task", Action::StartTask(t.id.clone()))),
        TaskStatus::Running => items.push(MenuItem::danger("Cancel task", Action::CancelTask(t.id.clone()))),
        TaskStatus::Failed | TaskStatus::Cancelled | TaskStatus::Paused => items.push(MenuItem::icon(Icon::RotateCcw, "Run again", Action::ResumeTask(t.id.clone()))),
        TaskStatus::Completed => {
            if t.effective_verdict() == VerdictState::Stale {
                items.push(MenuItem::icon(Icon::RotateCcw, "Run checks again", Action::ResumeTask(t.id.clone())));
            }
            items.push(MenuItem::icon(Icon::Pencil, "Simulate a candidate edit", Action::SimulateCandidateEdit(t.id.clone())).desc("Makes a verified verdict stale"));
        }
    }
    let id = format!("task:{}", t.id);
    c.st.open_menu(&id, anchor, items, 256.0);
}

fn task_body(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();

    // Title.
    let tg = p.layout(t.title.clone(), font(Weight::SemiBold, 23.0), pal.text_primary, col_w);
    let (tr, _) = ui.allocate_exact_size(Vec2::new(col_w, tg.size().y), Sense::hover());
    p.galley(tr.min, tg, pal.text_primary);
    ui.add_space(10.0);

    // Pills row.
    let (pr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
    let cy = pr.center().y;
    let mut px = pr.left();
    let r1 = widgets::pill_at(ui, th, Pos2::new(px, cy), Align2::LEFT_CENTER, t.status.label(), status_tone(t.status), Some(status_icon(t.status)), false, 12.0);
    px = r1.right() + 6.0;
    if t.status == TaskStatus::Completed || t.status == TaskStatus::Failed {
        let v = t.effective_verdict();
        let r2 = widgets::pill_at(ui, th, Pos2::new(px, cy), Align2::LEFT_CENTER, v.label(), verdict_tone(v), Some(if v == VerdictState::Verified { Icon::ShieldCheck } else { Icon::ShieldAlert }), false, 12.0);
        px = r2.right() + 6.0;
    }
    if t.needs_attention && t.status == TaskStatus::Pending {
        let r2 = widgets::pill_at(ui, th, Pos2::new(px, cy), Align2::LEFT_CENTER, "Needs you", PillTone::Brand, Some(Icon::Bell), false, 12.0);
        px = r2.right() + 6.0;
    }
    let meta = format!("{} · revision r{} · {}", model_info(&t.model).name, t.revision, t.duration);
    p.label_at(Pos2::new(px + 4.0, cy + 0.5), Align2::LEFT_CENTER, &meta, font(Weight::Regular, 12.0), pal.text_muted);
    ui.add_space(16.0);

    // ---- State-specific banner ----
    match t.status {
        TaskStatus::Pending => {
            let h = 96.0;
            let r = card(ui, th, col_w, h, Some(pal.clay_soft), Some(alpha(pal.clay, 0.4)), 12);
            icons::paint_at(ui, Icon::Bell, Pos2::new(r.left() + 16.0 + 9.0, r.top() + 16.0 + 10.0), 18.0, c.accent());
            p.label_at(Pos2::new(r.left() + 46.0, r.top() + 26.0), Align2::LEFT_CENTER, "Waiting for your go-ahead", font(Weight::SemiBold, 14.0), pal.text_primary);
            let sub = "Review the approvals and checks below. MARS edits only a copy of the project and never commits or pushes.";
            let sg = p.layout_job(markdown::plain_job(sub, font(Weight::Regular, 12.5), pal.text_secondary, col_w - 46.0 - 150.0, 1.5, 12.5));
            p.galley(Pos2::new(r.left() + 46.0, r.top() + 40.0), sg, pal.text_secondary);
            let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 124.0, r.top() + 16.0), Vec2::new(124.0, 34.0));
            if widgets::button_at(ui, th, br, BtnKind::Primary, "Start task", Some(Icon::Play), None, BtnSize::Md, false, "task-start").clicked() {
                c.push(Action::StartTask(t.id.clone()));
            }
            ui.add_space(14.0);
        }
        TaskStatus::Running => {
            let h = 84.0;
            let r = card(ui, th, col_w, h, Some(pal.bg_card), Some(pal.border), 12);
            widgets::asterisk(ui, th, Pos2::new(r.left() + 16.0 + 14.0, r.top() + 30.0), 26.0, c.now, true, None);
            let cur = t.timeline.last();
            let stage = cur.map(|e| e.title.clone()).unwrap_or_else(|| "Working".into());
            let detail = cur.map(|e| e.detail.clone()).unwrap_or_default();
            p.label_at(Pos2::new(r.left() + 58.0, r.top() + 24.0), Align2::LEFT_CENTER, &stage, font(Weight::SemiBold, 14.5), pal.text_primary);
            let dg = p.layout_job(markdown::plain_job(&detail, font(Weight::Regular, 12.5), pal.text_secondary, col_w - 58.0 - 130.0, 1.45, 12.5));
            p.galley(Pos2::new(r.left() + 58.0, r.top() + 36.0), dg, pal.text_secondary);
            let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 96.0, r.top() + 16.0), Vec2::new(96.0, 30.0));
            if widgets::button_at(ui, th, br, BtnKind::Secondary, "Cancel", Some(Icon::Square), None, BtnSize::Sm, false, "task-cancel").clicked() {
                c.push(Action::CancelTask(t.id.clone()));
            }
            widgets::progress_bar(ui, th, Rect::from_min_size(Pos2::new(r.left() + 16.0, r.bottom() - 15.0), Vec2::new(col_w - 32.0, 4.0)), 0.0, true, alpha(c.accent(), 0.9));
            ui.add_space(14.0);
        }
        TaskStatus::Failed => {
            let reason = if t.verdict_reason.is_empty() { "A required check did not pass.".to_string() } else { t.verdict_reason.clone() };
            let rg = p.layout_job(markdown::plain_job(&reason, font(Weight::Regular, 12.5), pal.text_primary, col_w - 46.0 - 130.0, 1.5, 12.5));
            let h = (16.0 + 20.0 + 4.0 + rg.size().y + 16.0).max(74.0);
            let r = card(ui, th, col_w, h, Some(pal.danger_bg), Some(alpha(pal.danger, 0.35)), 12);
            icons::paint_at(ui, Icon::CircleX, Pos2::new(r.left() + 16.0 + 9.0, r.top() + 16.0 + 10.0), 18.0, pal.danger);
            p.label_at(Pos2::new(r.left() + 46.0, r.top() + 26.0), Align2::LEFT_CENTER, "A required check failed", font(Weight::SemiBold, 14.0), pal.text_primary);
            p.galley(Pos2::new(r.left() + 46.0, r.top() + 40.0), rg, pal.text_primary);
            let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 106.0, r.top() + 16.0), Vec2::new(106.0, 32.0));
            if widgets::button_at(ui, th, br, BtnKind::Secondary, "Run again", Some(Icon::RotateCcw), None, BtnSize::Sm, false, "task-again").clicked() {
                c.push(Action::ResumeTask(t.id.clone()));
            }
            ui.add_space(14.0);
        }
        TaskStatus::Cancelled | TaskStatus::Paused => {
            let r = card(ui, th, col_w, 72.0, Some(pal.neutral_bg), Some(pal.border), 12);
            icons::paint_at(ui, Icon::CircleMinus, Pos2::new(r.left() + 16.0 + 9.0, r.top() + 16.0 + 10.0), 18.0, pal.text_secondary);
            p.label_at(Pos2::new(r.left() + 46.0, r.top() + 26.0), Align2::LEFT_CENTER, if t.status == TaskStatus::Cancelled { "Task cancelled" } else { "Task paused" }, font(Weight::SemiBold, 14.0), pal.text_primary);
            p.label_at(Pos2::new(r.left() + 46.0, r.top() + 44.0), Align2::LEFT_CENTER, "Nothing was exported. You can run the checks again at any time.", font(Weight::Regular, 12.5), pal.text_secondary);
            let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 112.0, r.top() + 19.0), Vec2::new(112.0, 32.0));
            if widgets::button_at(ui, th, br, BtnKind::Secondary, "Run again", Some(Icon::RotateCcw), None, BtnSize::Sm, false, "task-resume").clicked() {
                c.push(Action::ResumeTask(t.id.clone()));
            }
            ui.add_space(14.0);
        }
        _ => {}
    }

    // ---- Request ----
    section_title(ui, th, "Request", col_w);
    let req_g = p.layout_job(markdown::plain_job(&t.request, font(Weight::Regular, 14.5), pal.text_primary, col_w - 36.0, 1.6, 14.5));
    let acc_gs: Vec<_> = t.acceptance.iter().map(|a| p.layout_job(markdown::plain_job(a, font(Weight::Regular, 13.5), pal.text_primary, col_w - 36.0 - 26.0, 1.55, 13.5))).collect();
    let acc_h: f32 = acc_gs.iter().map(|g| g.size().y + 8.0).sum();
    let acc_label_h = if t.acceptance.is_empty() { 0.0 } else { 26.0 };
    let req_gh = req_g.size().y;
    let req_h = 18.0 + req_gh + acc_label_h + acc_h + 16.0;
    let r = card(ui, th, col_w, req_h, None, Some(pal.border), 12);
    let mut y = r.top() + 18.0;
    p.galley(Pos2::new(r.left() + 18.0, y), req_g, pal.text_primary);
    y += req_gh;
    if !t.acceptance.is_empty() {
        y += 14.0;
        p.label_at(Pos2::new(r.left() + 18.0, y + 8.0), Align2::LEFT_CENTER, "Acceptance criteria", font(Weight::Medium, 11.5), pal.text_muted);
        y += 24.0;
        for g in &acc_gs {
            icons::paint_at(ui, Icon::CircleCheck, Pos2::new(r.left() + 18.0 + 8.0, y + 9.0), 15.0, pal.text_muted);
            p.galley(Pos2::new(r.left() + 18.0 + 26.0, y), g.clone(), pal.text_primary);
            y += g.size().y + 8.0;
        }
    }
    ui.add_space(20.0);

    // ---- Pending: approvals & checks snapshot ----
    if t.status == TaskStatus::Pending {
        section_title(ui, th, "Approvals and checks", col_w);
        let r = card(ui, th, col_w, 82.0, None, Some(pal.border), 12);
        p.label_at(Pos2::new(r.left() + 16.0, r.top() + 22.0), Align2::LEFT_CENTER, "Approvals", font(Weight::Medium, 12.0), pal.text_muted);
        let mut ax = r.left() + 84.0;
        for (on, label) in [(t.approvals.read, "Read"), (t.approvals.write, "Write"), (t.approvals.execute, "Execute")] {
            let tone = if on { PillTone::Success } else { PillTone::Outline };
            let pr = widgets::pill_at(ui, th, Pos2::new(ax, r.top() + 22.0), Align2::LEFT_CENTER, &format!("{} {}", if on { "✓" } else { "×" }, label), tone, None, false, 11.5);
            ax = pr.right() + 6.0;
        }
        p.label_at(Pos2::new(r.left() + 16.0, r.top() + 56.0), Align2::LEFT_CENTER, "Required checks", font(Weight::Medium, 12.0), pal.text_muted);
        let mut cx = r.left() + 118.0;
        if t.required_checks.is_empty() {
            p.label_at(Pos2::new(cx, r.top() + 56.0), Align2::LEFT_CENTER, "None · the task will finish unverified", font(Weight::Regular, 12.5), pal.warning);
        } else {
            for ch in &t.required_checks {
                let pr = widgets::pill_at(ui, th, Pos2::new(cx, r.top() + 56.0), Align2::LEFT_CENTER, &check_label(ch), PillTone::Neutral, None, false, 11.5);
                cx = pr.right() + 6.0;
            }
        }
        ui.add_space(20.0);
    }

    // ---- Activity timeline ----
    if !t.timeline.is_empty() {
        section_title(ui, th, "Activity", col_w);
        draw_timeline(ui, c, t, col_w);
        ui.add_space(20.0);
    }

    // ---- Checks ----
    section_title(ui, th, "Checks", col_w);
    draw_checks(ui, c, t, col_w);
    ui.add_space(20.0);

    // ---- Verdict ----
    if matches!(t.status, TaskStatus::Completed | TaskStatus::Failed | TaskStatus::Running) {
        section_title(ui, th, "Verdict", col_w);
        draw_verdict(ui, c, t, col_w);
        ui.add_space(20.0);
    }

    // ---- Changes ----
    section_title(ui, th, "Changes", col_w);
    draw_changes(ui, c, t, col_w);

    // ---- Export receipt ----
    if let Some(path) = &t.exported_path {
        ui.add_space(12.0);
        let r = card(ui, th, col_w, 42.0, Some(pal.bg_card), Some(pal.border), 10);
        icons::paint_at(ui, Icon::CircleCheck, Pos2::new(r.left() + 14.0 + 8.0, r.center().y), 16.0, pal.success);
        p.label_at(Pos2::new(r.left() + 40.0, r.center().y), Align2::LEFT_CENTER, &format!("Exported to {path}"), mono(11.5), pal.text_secondary);
    }
    let _ = p;
    let _ = th;
}

fn draw_timeline(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let text_w = col_w - 42.0 - 62.0;
    struct Ev {
        title_g: std::sync::Arc<egui::Galley>,
        detail_g: Option<std::sync::Arc<egui::Galley>>,
        body_g: Option<std::sync::Arc<egui::Galley>>,
        h: f32,
        label_w: f32,
    }
    let mut evs: Vec<Ev> = Vec::new();
    for e in &t.timeline {
        let tg = p.layout(e.title.clone(), font(Weight::Medium, 13.5), pal.text_primary, text_w);
        let dg = if e.detail.is_empty() { None } else { Some(p.layout_job(markdown::plain_job(&e.detail, font(Weight::Regular, 12.5), pal.text_secondary, text_w, 1.5, 12.5))) };
        let body_g = if e.expanded {
            let txt = e.expandable.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| e.detail.clone());
            Some(p.layout_job(markdown::plain_job(&txt, mono(11.5), pal.text_secondary, col_w - 42.0 - 24.0, 1.55, 11.5)))
        } else {
            None
        };
        let mut h = tg.size().y + 3.0;
        if let Some(d) = &dg {
            h += d.size().y;
        }
        if let Some(b) = &body_g {
            h += b.size().y + 18.0;
        }
        h = h.max(24.0) + 14.0;
        evs.push(Ev { title_g: tg, detail_g: dg, body_g, h, label_w: 0.0 });
    }
    let total: f32 = evs.iter().map(|e| e.h).sum();
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, total), Sense::hover());
    let mut y = r.top();
    let cx = r.left() + 12.0;
    for (i, (e, ev)) in t.timeline.iter().zip(evs.iter()).enumerate() {
        // Connector to next event
        if i + 1 < evs.len() {
            p.line_segment([Pos2::new(cx, y + 26.0), Pos2::new(cx, y + ev.h + 4.0)], Stroke::new(1.0, pal.divider));
        }
        let (bg, fg) = match e.status {
            EventStatus::Running => (pal.clay_soft, c.accent()),
            EventStatus::Success => (pal.success_bg, pal.success),
            EventStatus::Failed => (pal.danger_bg, pal.danger),
            EventStatus::Info => (pal.neutral_bg, pal.text_secondary),
            EventStatus::Pending => (pal.warning_bg, pal.warning),
        };
        let c_pt = Pos2::new(cx, y + 12.0);
        p.circle_filled(c_pt, 13.0, bg);
        if e.status == EventStatus::Running {
            widgets::asterisk(ui, th, c_pt, 15.0, c.now, true, Some(fg));
        } else {
            let icon = match e.status {
                EventStatus::Success => Icon::Check,
                EventStatus::Failed => Icon::X,
                _ => timeline_event_icon(&e.icon),
            };
            icons::paint_at(ui, icon, c_pt, 13.5, fg);
        }
        p.galley(Pos2::new(r.left() + 42.0, y + 2.0), ev.title_g.clone(), pal.text_primary);
        p.label_at(Pos2::new(r.right(), y + 9.0), Align2::RIGHT_CENTER, &e.time, font(Weight::Regular, 11.5), pal.text_muted);
        let mut ty = y + 2.0 + ev.title_g.size().y + 3.0;
        if let Some(d) = &ev.detail_g {
            p.galley(Pos2::new(r.left() + 42.0, ty), d.clone(), pal.text_secondary);
            ty += d.size().y;
        }
        if let Some(b) = &ev.body_g {
            ty += 8.0;
            let br = Rect::from_min_size(Pos2::new(r.left() + 42.0, ty), Vec2::new(col_w - 42.0, b.size().y + 16.0));
            p.rect_filled(br, 8.0, pal.bg_table_head);
            p.galley(Pos2::new(br.left() + 12.0, br.top() + 8.0), b.clone(), pal.text_secondary);
        }
        // Make the row clickable when it can expand.
        let row_rect = Rect::from_min_size(Pos2::new(r.left(), y), Vec2::new(col_w, ev.h));
        let rid = Id::new(("tl", t.id.as_str(), e.id.as_str()));
        if e.expandable.is_some() || e.expanded {
            let resp = ui.interact(row_rect, rid, Sense::click());
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if resp.clicked() {
                c.push(Action::ToggleTimelineEvent(t.id.clone(), e.id.clone()));
            }
            // Chevron near the title
            let cw = ev.title_g.size().x;
            icons::paint_at(ui, if e.expanded { Icon::ChevronUp } else { Icon::ChevronDown }, Pos2::new(r.left() + 42.0 + cw + 8.0, y + 10.0), 13.0, pal.text_muted);
        }
        y += ev.h;
    }
}

struct CheckVis {
    icon: Icon,
    color: Color32,
}
impl CheckVis {
    fn icon(&self) -> Icon {
        self.icon
    }
}

fn check_status_visual(th: &Theme, c: &C, _t: &Task, ch: &CheckRun) -> CheckVis {
    let pal = &th.pal;
    let (icon, color) = match ch.status {
        CheckStatus::Queued => (Icon::Clock, pal.text_muted),
        CheckStatus::Running => (Icon::LoaderCircle, c.accent()),
        CheckStatus::Passed => (Icon::CircleCheck, pal.success),
        CheckStatus::Failed => (Icon::CircleX, pal.danger),
        CheckStatus::Skipped => (Icon::CircleMinus, pal.text_muted),
    };
    CheckVis { icon, color }
}

fn draw_checks(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    if t.checks.is_empty() {
        let msg = if t.status == TaskStatus::Completed {
            "No required checks were selected. This task finished unverified and has no verdict."
        } else if t.status == TaskStatus::Pending {
            "Checks are queued when the task starts."
        } else {
            "No checks have run yet."
        };
        let is_warn = t.status == TaskStatus::Completed;
        let (bg, border, fg, icon) = if is_warn { (Some(pal.warning_bg), Some(alpha(pal.warning, 0.3)), pal.warning, Icon::TriangleAlert) } else { (Some(pal.bg_card), Some(pal.border), pal.text_secondary, Icon::FlaskConical) };
        let g = p.layout_job(markdown::plain_job(msg, font(Weight::Regular, 13.0), if is_warn { pal.text_primary } else { pal.text_secondary }, col_w - 16.0 - 30.0 - 30.0, 1.5, 13.0));
        let r = card(ui, th, col_w, g.size().y + 28.0, bg, border, 12);
        icons::paint_at(ui, icon, Pos2::new(r.left() + 26.0, r.center().y), 17.0, fg);
        p.galley(Pos2::new(r.left() + 46.0, r.top() + 14.0), g, pal.text_primary);
        return;
    }
    let mut y_start_holder;
    for ch in &t.checks {
        let vis = check_status_visual(th, c, t, ch);
        let log_key = Id::new(("checklog", t.id.as_str(), ch.id.as_str()));
        let open = ui.data(|d| d.get_temp::<bool>(log_key.with("open")).unwrap_or(false));
        let row_h = 46.0;
        let (head, _) = ui.allocate_exact_size(Vec2::new(col_w, row_h), Sense::hover());
        let resp = ui.interact(head, log_key.with("btn"), Sense::click());
        let hv = ui.ctx().animate_bool_with_time(log_key.with("h"), resp.hovered(), 0.1);
        p.rect_filled(head, 10.0, mix(pal.bg_card, pal.bg_table_head, hv * 0.6));
        p.rect_stroke(head.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, pal.border), StrokeKind::Inside);
        let cy = head.center().y;
        if ch.status == CheckStatus::Running {
            widgets::asterisk(ui, th, Pos2::new(head.left() + 16.0 + 8.0, cy), 16.0, c.now, true, Some(vis.color));
        } else {
            icons::paint_at(ui, vis.icon(), Pos2::new(head.left() + 16.0 + 8.0, cy), 17.0, vis.color);
        }
        let nf = font(Weight::Medium, 13.5);
        let nr = p.label_at(Pos2::new(head.left() + 16.0 + 26.0, cy), Align2::LEFT_CENTER, &ch.name, nf.clone(), pal.text_primary);
        let cmd_x = nr.right() + 10.0;
        let right_w = 190.0;
        let cmd = p.ellipsize(&ch.command, mono(11.5), (head.right() - right_w - cmd_x).max(20.0));
        p.label_at(Pos2::new(cmd_x, cy), Align2::LEFT_CENTER, &cmd, mono(11.5), pal.text_secondary);
        // Right cluster: duration + status pill + chevron.
        let chev_x = head.right() - 18.0;
        icons::paint_at(ui, if open { Icon::ChevronUp } else { Icon::ChevronDown }, Pos2::new(chev_x, cy), 15.0, pal.text_muted);
        let tone = match ch.status {
            CheckStatus::Passed => PillTone::Success,
            CheckStatus::Failed => PillTone::Danger,
            CheckStatus::Running => PillTone::Brand,
            _ => PillTone::Neutral,
        };
        let pill_w = widgets::pill_width(ui, ch.status.label(), None, false, 11.5);
        let pr = widgets::pill_at(ui, th, Pos2::new(chev_x - 12.0 - pill_w * 0.5, cy), Align2::CENTER_CENTER, ch.status.label(), tone, None, false, 11.5);
        if ch.duration_ms > 0 {
            let d = format!("{:.1}s", ch.duration_ms as f32 / 1000.0);
            p.label_at(Pos2::new(pr.left() - 10.0, cy), Align2::RIGHT_CENTER, &d, mono(11.5), pal.text_muted);
        }
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() {
            ui.data_mut(|d| d.insert_temp(log_key.with("open"), !open));
        }
        if open {
            ui.add_space(6.0);
            let log = if ch.log.trim().is_empty() { "(no output yet)" } else { ch.log.as_str() };
            let salt = format!("{}-{}", t.id, ch.id);
            let b = Rect::from_min_max(head.min, head.max);
            let _ = b;
            // Draw code block inside a narrow inset child so it spans the card width.
            let (slot, _) = ui.allocate_exact_size(Vec2::new(col_w, code_block_height(ui, log, col_w - 20.0)), Sense::hover());
            ui.scope_builder(egui::UiBuilder::new().max_rect(slot).layout(egui::Layout::top_down(egui::Align::LEFT)), |ui| {
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing = egui::Vec2::ZERO;
                    ui.add_space(10.0);
                    markdown::draw_code_block(ui, th, log, if ch.id == "typecheck" { "ts" } else if ch.id == "lint" { "text" } else { "sh" }, col_w - 20.0, &salt, c.acts, Some(260.0));
                });
            });
        }
        ui.add_space(8.0);
        y_start_holder = 0;
        let _ = &mut y_start_holder;
    }
}

fn code_block_height(ui: &Ui, code: &str, width: f32) -> f32 {
    let th_pal = ui.ctx().memory(|_| ());
    let _ = th_pal;
    let _ = width;
    // Header 34 + padding 28 + lines * 19.5, capped like `draw_code_block`.
    let lines = code.trim_end_matches('\n').split('\n').count().max(1) as f32;
    let mut body = lines * 19.5 + 28.0;
    if body > 260.0 {
        body = 260.0;
    }
    34.0 + body
}

fn draw_verdict(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let v = t.effective_verdict();
    if t.status == TaskStatus::Running {
        let r = card(ui, th, col_w, 54.0, Some(pal.bg_card), Some(pal.border), 12);
        icons::paint_at(ui, Icon::ShieldAlert, Pos2::new(r.left() + 16.0 + 9.0, r.center().y), 18.0, pal.text_muted);
        p.label_at(Pos2::new(r.left() + 46.0, r.center().y), Align2::LEFT_CENTER, "No verdict yet. MARS records one when every required check passes on this revision.", font(Weight::Regular, 13.0), pal.text_secondary);
        return;
    }
    let (bg, border, fg, icon, title, body) = match v {
        VerdictState::Verified => (
            pal.success_bg,
            alpha(pal.success, 0.35),
            pal.success,
            Icon::ShieldCheck,
            "Verified",
            format!("Every required check passed on revision r{}. The verdict is bound to that exact revision.", t.revision),
        ),
        VerdictState::Stale => (
            pal.warning_bg,
            alpha(pal.warning, 0.35),
            pal.warning,
            Icon::ShieldAlert,
            "The verdict is stale",
            format!("The candidate changed after the checks ran (revision r{}). Run the checks again to get a fresh verdict. Export stays locked until then.", t.revision),
        ),
        VerdictState::Failed => (
            pal.danger_bg,
            alpha(pal.danger, 0.35),
            pal.danger,
            Icon::ShieldX,
            "Checks failed",
            if t.verdict_reason.is_empty() { "A required check did not pass, so there is no verified patch.".to_string() } else { t.verdict_reason.clone() },
        ),
        _ => (
            pal.neutral_bg,
            pal.border,
            pal.text_secondary,
            Icon::ShieldAlert,
            "Finished, unverified",
            "No required checks ran, so MARS cannot vouch for this change. Export is disabled.".to_string(),
        ),
    };
    let has_btn = v == VerdictState::Verified || v == VerdictState::Stale;
    let text_w = col_w - 46.0 - 24.0 - if has_btn { 140.0 } else { 0.0 };
    let bg_g = p.layout_job(markdown::plain_job(&body, font(Weight::Regular, 12.5), pal.text_primary, text_w, 1.5, 12.5));
    let sha_g = if v == VerdictState::Verified && !t.patch_sha256.is_empty() { Some(p.layout_job(markdown::plain_job(&format!("patch sha256  {}", short_sha(&t.patch_sha256)), mono(11.0), pal.text_secondary, col_w - 70.0, 1.5, 11.0))) } else { None };
    let sha_h = sha_g.as_ref().map(|g| g.size().y + 8.0).unwrap_or(0.0);
    let h = 16.0 + 22.0 + 4.0 + bg_g.size().y + sha_h + 16.0;
    let r = card(ui, th, col_w, h, Some(bg), Some(border), 12);
    icons::paint_at(ui, icon, Pos2::new(r.left() + 16.0 + 10.0, r.top() + 16.0 + 10.0), 20.0, fg);
    p.label_at(Pos2::new(r.left() + 46.0, r.top() + 16.0 + 10.0), Align2::LEFT_CENTER, title, font(Weight::SemiBold, 15.0), if v == VerdictState::Verified || v == VerdictState::Stale || v == VerdictState::Failed { fg } else { pal.text_primary });
    p.galley(Pos2::new(r.left() + 46.0, r.top() + 40.0), bg_g.clone(), pal.text_primary);
    if let Some(g) = sha_g {
        p.galley(Pos2::new(r.left() + 46.0, r.top() + 40.0 + bg_g.size().y + 6.0), g, pal.text_secondary);
    }
    if v == VerdictState::Verified {
        let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 122.0, r.top() + 16.0), Vec2::new(122.0, 34.0));
        if widgets::button_at(ui, th, br, BtnKind::Primary, "Export patch", Some(Icon::Download), None, BtnSize::Md, false, "verdict-export").clicked() {
            c.push(Action::ExportPatch(t.id.clone()));
        }
    } else if v == VerdictState::Stale {
        let br = Rect::from_min_size(Pos2::new(r.right() - 16.0 - 128.0, r.top() + 16.0), Vec2::new(128.0, 32.0));
        if widgets::button_at(ui, th, br, BtnKind::Secondary, "Run checks again", Some(Icon::RotateCcw), None, BtnSize::Sm, false, "verdict-rerun").clicked() {
            c.push(Action::ResumeTask(t.id.clone()));
        }
    }
}

pub fn short_sha(sha: &str) -> String {
    if sha.len() > 16 { format!("{}…", &sha[..16]) } else { sha.to_string() }
}

fn draw_changes(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    // Toolbar row
    let (bar, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
    let mut rx = bar.right();
    if matches!(t.status, TaskStatus::Completed) && !t.files.is_empty() {
        let bw = 104.0;
        let br = Rect::from_min_size(Pos2::new(rx - bw, bar.top() + 1.0), Vec2::new(bw, 24.0));
        if widgets::button_at(ui, th, br, BtnKind::Ghost, "Edit candidate", Some(Icon::Pencil), None, BtnSize::Xs, false, "changes-edit").clicked() {
            c.push(Action::SimulateCandidateEdit(t.id.clone()));
        }
        widgets::tip(&mut c.st.tooltip, ui, "changes-edit", br, "Simulate a manual edit to the task copy. A verified verdict becomes stale.", None);
        rx -= bw + 6.0;
    }
    {
        let lw = 112.0;
        let lr = Rect::from_min_size(Pos2::new(rx - lw, bar.top() + 1.0), Vec2::new(lw, 24.0));
        if widgets::button_at(ui, th, lr, BtnKind::Link, "Open in inspector", Some(Icon::PanelRight), None, BtnSize::Xs, false, "changes-open-insp").clicked() {
            c.push(Action::OpenInspector(t.id.clone(), InspectorTab::Changes));
        }
    }
    ui.add_space(6.0);

    if t.files.is_empty() {
        let r = card(ui, th, col_w, 72.0, Some(pal.bg_card), Some(pal.border), 12);
        icons::paint_at(ui, Icon::FileCode, Pos2::new(r.left() + 16.0 + 10.0, r.center().y), 19.0, pal.text_muted);
        p.label_at(Pos2::new(r.left() + 50.0, r.center().y - 9.0), Align2::LEFT_CENTER, "No file changes yet", font(Weight::Medium, 13.5), pal.text_primary);
        p.label_at(Pos2::new(r.left() + 50.0, r.center().y + 9.0), Align2::LEFT_CENTER, "Edits appear here while the agent works, inside a copy of your project.", font(Weight::Regular, 12.5), pal.text_secondary);
        return;
    }
    for f in &t.files {
        let diff_h = f.lines.len() as f32 * 21.0;
        let body_extra = if f.collapsed { 0.0 } else { diff_h + 18.0 };
        let total = 44.0 + body_extra;
        let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, total), Sense::hover());
        p.rect_filled(r, 12.0, pal.bg_card);
        p.rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
        let head = Rect::from_min_size(r.min, Vec2::new(col_w, 44.0));
        let hid = Id::new(("filehead", t.id.as_str(), f.path.as_str()));
        let resp = ui.interact(head, hid, Sense::click());
        let hv = ui.ctx().animate_bool_with_time(hid.with("h"), resp.hovered(), 0.1);
        if hv > 0.0 {
            p.rect_filled(head.shrink(1.0), 11.0, with_alpha(pal.bg_hover, hv * 0.6));
        }
        icons::paint_at(ui, Icon::FileCode, Pos2::new(head.left() + 14.0 + 8.0, head.center().y), 16.0, pal.text_secondary);
        let right_w = 128.0;
        let path = p.ellipsize(&f.path, mono(12.5), col_w - 44.0 - right_w);
        p.label_at(Pos2::new(head.left() + 44.0, head.center().y), Align2::LEFT_CENTER, &path, mono(12.5), pal.text_primary);
        let chev_x = head.right() - 20.0;
        icons::paint_at(ui, if f.collapsed { Icon::ChevronDown } else { Icon::ChevronUp }, Pos2::new(chev_x, head.center().y), 15.0, pal.text_muted);
        let del = format!("−{}", f.removed);
        let del_r = p.label_at(Pos2::new(chev_x - 16.0, head.center().y), Align2::RIGHT_CENTER, &del, mono(12.0), pal.danger);
        let add = format!("+{}", f.added);
        p.label_at(Pos2::new(del_r.left() - 10.0, head.center().y), Align2::RIGHT_CENTER, &add, mono(12.0), pal.success);
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() {
            c.push(Action::ToggleFileCollapsed(t.id.clone(), f.path.clone()));
        }
        if !f.collapsed {
            p.hline(r.left() + 1.0..=r.right() - 1.0, r.top() + 44.0, Stroke::new(1.0, pal.divider));
            let dslot = Rect::from_min_size(Pos2::new(r.left() + 9.0, r.top() + 44.0 + 9.0), Vec2::new(col_w - 18.0, diff_h));
            let salt = format!("{}-{}", t.id, f.path);
            ui.scope_builder(egui::UiBuilder::new().max_rect(dslot).layout(egui::Layout::top_down(egui::Align::LEFT)), |ui| {
                markdown::draw_diff(ui, th, &f.lines, col_w - 18.0, &salt);
            });
        }
        ui.add_space(10.0);
    }
}

// ---------------------------------------------------------------------------
// Inspector pane
// ---------------------------------------------------------------------------

fn inspector_pane(c: &mut C, ui: &mut Ui, pane: Rect, task: &Task, tab: InspectorTab) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    p.rect_filled(pane, 0.0, pal.bg_main);
    p.vline(pane.left() + 0.5, pane.y_range(), Stroke::new(1.0, pal.divider));

    // Left-edge resize handle.
    let handle = Rect::from_min_max(Pos2::new(pane.left() - 3.0, pane.top()), Pos2::new(pane.left() + 3.0, pane.bottom()));
    let hr = ui.interact(handle, Id::new("insp.resize"), Sense::click_and_drag());
    if hr.hovered() || hr.dragged() {
        ui.ctx().set_cursor_icon(CursorIcon::ResizeHorizontal);
    }
    if hr.drag_started() {
        let px = ui.input(|i| i.pointer.interact_pos()).map(|q| q.x).unwrap_or(0.0);
        ui.data_mut(|d| d.insert_temp(Id::new("insp.drag"), (px, c.st.right_pane_width)));
    }
    if hr.dragged() {
        if let Some((sx, sw)) = ui.data(|d| d.get_temp::<(f32, f32)>(Id::new("insp.drag"))) {
            let cur = ui.input(|i| i.pointer.interact_pos()).map(|q| q.x).unwrap_or(sx);
            c.st.right_pane_width = (sw - (cur - sx)).clamp(320.0, 680.0);
        }
    }

    // Header.
    let hdr = Rect::from_min_size(pane.min, Vec2::new(pane.width(), 44.0));
    p.label_at(Pos2::new(hdr.left() + 16.0, hdr.center().y), Align2::LEFT_CENTER, "Inspector", font(Weight::SemiBold, 13.5), pal.text_primary);
    let xr = Rect::from_center_size(Pos2::new(hdr.right() - 8.0 - 14.0, hdr.center().y), Vec2::splat(28.0));
    if widgets::icon_button_at(ui, th, xr, Icon::X, 16.0, BtnKind::Ghost, false, "insp-close").clicked() {
        c.push(Action::CloseRightPane);
    }
    widgets::tip(&mut c.st.tooltip, ui, "insp-close", xr, "Close inspector", Some("esc"));

    // Tabs.
    let tabs_rect = Rect::from_min_size(Pos2::new(pane.left(), hdr.bottom()), Vec2::new(pane.width(), 36.0));
    let tf = font(Weight::Medium, 12.5);
    let mut tx = tabs_rect.left() + 16.0;
    for t in InspectorTab::ALL {
        let tw = p.measure(t.label(), tf.clone()).x;
        let tr = Rect::from_min_size(Pos2::new(tx, tabs_rect.top()), Vec2::new(tw + 10.0, 36.0));
        let id = Id::new(("insp-tab", t.label()));
        let resp = ui.interact(tr, id, Sense::click());
        let active = t == tab;
        let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
        let col = if active { pal.text_primary } else { mix(pal.text_secondary, pal.text_primary, hv) };
        p.label_at(Pos2::new(tr.center().x, tr.center().y - 1.0), Align2::CENTER_CENTER, t.label(), tf.clone(), col);
        if active {
            p.rect_filled(Rect::from_min_size(Pos2::new(tr.left() + 4.0, tabs_rect.bottom() - 2.5), Vec2::new(tr.width() - 8.0, 2.5)), 1.0, if pal.dark { pal.clay } else { pal.brand });
        }
        if resp.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if resp.clicked() && !active {
            c.push(Action::OpenInspector(task.id.clone(), t));
        }
        tx += tw + 24.0;
    }
    p.hline(pane.left()..=pane.right(), tabs_rect.bottom(), Stroke::new(1.0, pal.divider));

    // Content.
    let content = Rect::from_min_max(Pos2::new(pane.left(), tabs_rect.bottom()), pane.max);
    let col_w = pane.width() - 32.0;
    ui.scope_builder(egui::UiBuilder::new().max_rect(content).layout(egui::Layout::top_down(egui::Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt(("insp-scroll", task.id.as_str(), tab.label())).auto_shrink([false, false]).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.add_space(16.0);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    ui.set_width(col_w);
                    ui.add_space(16.0);
                    match tab {
                        InspectorTab::Overview => insp_overview(ui, c, task, col_w),
                        InspectorTab::Changes => insp_changes(ui, c, task, col_w),
                        InspectorTab::Checks => insp_checks(ui, c, task, col_w),
                        InspectorTab::Evidence => insp_evidence(ui, c, task, col_w),
                    }
                    ui.add_space(24.0);
                });
            });
        });
    });
}

fn kv_rows(ui: &mut Ui, th: &Theme, rows: &[(&str, String)], col_w: f32) {
    let pal = &th.pal;
    let p = ui.painter().clone();
    for (k, v) in rows {
        let vg = p.layout_job(markdown::plain_job(v, font(Weight::Regular, 12.5), pal.text_primary, col_w - 112.0, 1.45, 12.5));
        let h = vg.size().y.max(18.0) + 14.0;
        let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
        p.label_at(Pos2::new(r.left(), r.top() + 7.0 + 8.0), Align2::LEFT_CENTER, k, font(Weight::Regular, 12.0), pal.text_muted);
        p.galley(Pos2::new(r.left() + 104.0, r.top() + 7.0), vg, pal.text_primary);
        p.hline(r.left()..=r.right(), r.bottom(), Stroke::new(1.0, pal.border_faint));
    }
}

fn insp_overview(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let v = t.effective_verdict();
    let rows = vec![
        ("Status", t.status.label().to_string()),
        ("Verdict", if t.status == TaskStatus::Completed || t.status == TaskStatus::Failed { v.label().to_string() } else { "—".into() }),
        ("Model", format!("{} ({})", model_info(&t.model).name, t.model)),
        ("Revision", format!("r{}", t.revision)),
        ("Duration", t.duration.clone()),
        ("Cost", if t.cost_usd > 0.0 { format!("${:.2}", t.cost_usd) } else { "Free".into() }),
        ("Workspace", t.workspace.clone()),
        ("Baseline snapshot", t.baseline_snapshot.clone()),
        ("Approvals", format!("{} · {} · {}", flag(t.approvals.read, "Read"), flag(t.approvals.write, "Write"), flag(t.approvals.execute, "Execute"))),
        ("Required checks", if t.required_checks.is_empty() { "None".into() } else { t.required_checks.iter().map(|c| check_label(c)).collect::<Vec<_>>().join(", ") }),
    ];
    let (lr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
    p.label_at(Pos2::new(lr.left(), lr.bottom() - 8.0), Align2::LEFT_CENTER, "Summary", font(Weight::SemiBold, 12.0), pal.text_secondary);
    kv_rows(ui, th, &rows, col_w);
    ui.add_space(16.0);

    // Verdict rules card
    let (lr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
    p.label_at(Pos2::new(lr.left(), lr.bottom() - 8.0), Align2::LEFT_CENTER, "How verdicts work", font(Weight::SemiBold, 12.0), pal.text_secondary);
    let rules = ["A verdict belongs to one revision.", "Editing the candidate makes the verdict stale.", "Only a verified task can export a patch.", "Export writes the patch and receipt. It never applies, commits or pushes."];
    let gs: Vec<_> = rules.iter().map(|r| p.layout_job(markdown::plain_job(r, font(Weight::Regular, 12.5), pal.text_primary, col_w - 22.0 - 28.0, 1.5, 12.5))).collect();
    let h: f32 = gs.iter().map(|g| g.size().y + 8.0).sum::<f32>() + 26.0 + 12.0;
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    p.rect_filled(r, 12.0, pal.bg_card);
    p.rect_stroke(r.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    icons::paint_at(ui, Icon::ShieldCheck, Pos2::new(r.left() + 14.0 + 8.0, r.top() + 22.0), 16.0, c.accent());
    p.label_at(Pos2::new(r.left() + 38.0, r.top() + 22.0), Align2::LEFT_CENTER, "Verdict rules", font(Weight::Medium, 13.0), pal.text_primary);
    let mut y = r.top() + 38.0;
    for g in &gs {
        icons::paint_at(ui, Icon::Check, Pos2::new(r.left() + 22.0, y + 9.0), 13.0, pal.text_muted);
        p.galley(Pos2::new(r.left() + 36.0, y), g.clone(), pal.text_primary);
        y += g.size().y + 8.0;
    }
}

fn insp_changes(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    if t.files.is_empty() {
        let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 80.0), Sense::hover());
        icons::paint_at(ui, Icon::FileCode, Pos2::new(r.center().x, r.top() + 28.0), 22.0, pal.text_muted);
        p.label_at(Pos2::new(r.center().x, r.top() + 56.0), Align2::CENTER_CENTER, "No file changes yet", font(Weight::Medium, 13.0), pal.text_primary);
        return;
    }
    for f in &t.files {
        let (hr, _) = ui.allocate_exact_size(Vec2::new(col_w, 30.0), Sense::hover());
        icons::paint_at(ui, Icon::FileCode, Pos2::new(hr.left() + 8.0, hr.center().y), 15.0, pal.text_secondary);
        let path = p.ellipsize(&f.path, mono(12.0), col_w - 44.0 - 80.0);
        p.label_at(Pos2::new(hr.left() + 24.0, hr.center().y), Align2::LEFT_CENTER, &path, mono(12.0), pal.text_primary);
        p.label_at(Pos2::new(hr.right(), hr.center().y), Align2::RIGHT_CENTER, &format!("+{} −{}", f.added, f.removed), mono(11.5), pal.text_secondary);
        ui.add_space(6.0);
        let diff_h = f.lines.len() as f32 * 21.0;
        let (slot, _) = ui.allocate_exact_size(Vec2::new(col_w, diff_h), Sense::hover());
        let salt = format!("insp-{}-{}", t.id, f.path);
        ui.scope_builder(egui::UiBuilder::new().max_rect(slot).layout(egui::Layout::top_down(egui::Align::LEFT)), |ui| {
            markdown::draw_diff(ui, th, &f.lines, col_w, &salt);
        });
        ui.add_space(14.0);
    }
    ui.add_space(4.0);
    let can = t.can_export();
    let label = if t.exported_path.is_some() { "Export again" } else { "Export patch" };
    let (slot, _) = ui.allocate_exact_size(Vec2::new(col_w, 34.0), Sense::hover());
    let br = Rect::from_min_size(slot.min, Vec2::new(col_w, 34.0));
    if widgets::button_at(ui, th, br, if can { BtnKind::Primary } else { BtnKind::Secondary }, label, Some(if can { Icon::Download } else { Icon::Lock }), None, BtnSize::Md, !can, "insp-export").clicked() {
        c.push(Action::ExportPatch(t.id.clone()));
    }
    widgets::tip(&mut c.st.tooltip, ui, "insp-export", br, export_reason(t), None);
}

fn insp_checks(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    if t.checks.is_empty() {
        p.label_at(Pos2::new(0.0, 0.0), Align2::LEFT_TOP, "No checks yet.", font(Weight::Regular, 13.0), pal.text_secondary);
        ui.add_space(22.0);
        return;
    }
    for ch in &t.checks {
        let vis = check_status_visual(th, c, t, ch);
        let (hr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
        if ch.status == CheckStatus::Running {
            widgets::asterisk(ui, th, Pos2::new(hr.left() + 8.0, hr.center().y), 16.0, c.now, true, Some(vis.color));
        } else {
            icons::paint_at(ui, vis.icon(), Pos2::new(hr.left() + 8.0, hr.center().y), 17.0, vis.color);
        }
        p.label_at(Pos2::new(hr.left() + 24.0, hr.center().y), Align2::LEFT_CENTER, &ch.name, font(Weight::Medium, 13.5), pal.text_primary);
        let d = if ch.duration_ms > 0 { format!("{:.1}s", ch.duration_ms as f32 / 1000.0) } else { String::new() };
        p.label_at(Pos2::new(hr.right(), hr.center().y), Align2::RIGHT_CENTER, &d, mono(11.5), pal.text_muted);
        let (cr, _) = ui.allocate_exact_size(Vec2::new(col_w, 18.0), Sense::hover());
        p.label_at(Pos2::new(cr.left() + 24.0, cr.center().y), Align2::LEFT_CENTER, &ch.command, mono(11.5), pal.text_secondary);
        ui.add_space(6.0);
        let log = if ch.log.trim().is_empty() { "(no output yet)" } else { ch.log.as_str() };
        let bh = code_block_height(ui, log, col_w);
        let (slot, _) = ui.allocate_exact_size(Vec2::new(col_w, bh), Sense::hover());
        let salt = format!("insp-{}-{}", t.id, ch.id);
        let lang = if ch.id == "typecheck" { "ts" } else if ch.id == "lint" { "text" } else { "sh" };
        ui.scope_builder(egui::UiBuilder::new().max_rect(slot).layout(egui::Layout::top_down(egui::Align::LEFT)), |ui| {
            markdown::draw_code_block(ui, th, log, lang, col_w, &salt, c.acts, Some(260.0));
        });
        ui.add_space(16.0);
    }
}

fn insp_evidence(ui: &mut Ui, c: &mut C, t: &Task, col_w: f32) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let (lr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
    p.label_at(Pos2::new(lr.left(), lr.bottom() - 8.0), Align2::LEFT_CENTER, "Patch digest", font(Weight::SemiBold, 12.0), pal.text_secondary);
    let sha_text = if t.patch_sha256.is_empty() { "No patch digest yet. Run the task and its checks first.".to_string() } else { t.patch_sha256.clone() };
    let sg = p.layout_job(markdown::plain_job(&sha_text, mono(11.5), pal.text_primary, col_w - 24.0, 1.55, 11.5));
    let (sr, _) = ui.allocate_exact_size(Vec2::new(col_w, sg.size().y + 22.0), Sense::hover());
    p.rect_filled(sr, 10.0, pal.bg_card);
    p.rect_stroke(sr.shrink(0.5), CornerRadius::same(10), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    p.galley(Pos2::new(sr.left() + 12.0, sr.top() + 11.0), sg, pal.text_primary);
    ui.add_space(14.0);
    let rows = vec![
        ("Revision", format!("r{}", t.revision)),
        ("Baseline snapshot", t.baseline_snapshot.clone()),
        ("Required checks", if t.required_checks.is_empty() { "None".into() } else { t.required_checks.join(", ") }),
        ("Timeline events", t.timeline.len().to_string()),
        ("Exported to", t.exported_path.clone().unwrap_or_else(|| "Not exported".into())),
    ];
    let refs: Vec<(&str, String)> = rows;
    kv_rows(ui, th, &refs, col_w);
    ui.add_space(16.0);
    let (lr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
    p.label_at(Pos2::new(lr.left(), lr.bottom() - 8.0), Align2::LEFT_CENTER, "What MARS did not do", font(Weight::SemiBold, 12.0), pal.text_secondary);
    for line in ["Did not apply the patch to your checkout.", "Did not commit, push or open a pull request.", "Did not reach the network from the check sandbox."] {
        let g = p.layout_job(markdown::plain_job(line, font(Weight::Regular, 12.5), pal.text_primary, col_w - 24.0, 1.5, 12.5));
        let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, g.size().y + 8.0), Sense::hover());
        icons::paint_at(ui, Icon::X, Pos2::new(r.left() + 7.0, r.top() + 9.0), 12.0, pal.text_muted);
        p.galley(Pos2::new(r.left() + 22.0, r.top()), g, pal.text_primary);
    }
    ui.add_space(14.0);
    let (slot, _) = ui.allocate_exact_size(Vec2::new(col_w, 34.0), Sense::hover());
    let br = Rect::from_min_size(slot.min, Vec2::new(col_w, 34.0));
    if widgets::button_at(ui, th, br, BtnKind::Secondary, "Copy diagnostics", Some(Icon::Copy), None, BtnSize::Md, false, "insp-diag").clicked() {
        c.push(Action::CopyDiagnostics);
    }
    widgets::tip(&mut c.st.tooltip, ui, "insp-diag", br, "Version, routes, checks and digests. No prompts, keys or file contents.", None);
}

fn flag(on: bool, label: &str) -> String {
    format!("{} {}", if on { "✓" } else { "×" }, label)
}
