//! Artifacts (list + viewer), Customize (extensions catalog) and Team chat.

use egui::{Align, Align2, Color32, CornerRadius, CursorIcon, Id, Key, Layout, Modifiers, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2};

use crate::app::C;
use crate::icons::{self, Icon};
use crate::markdown::{self, MdBlock};
use crate::model::*;
use crate::state::*;
use crate::theme::{with_alpha, alpha, font, mix, radius, serif, Theme, Weight};
use crate::widgets::{self, BtnKind, BtnSize, FieldOpts, Paint, PillTone};
use crate::views::centered_scroll;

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

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

pub fn draw_artifacts(c: &mut C, ui: &mut Ui, rect: Rect) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let arts = c.st.artifacts.clone();
    let selected = match &c.st.right_pane {
        Some(RightPane::Artifact { id, .. }) if arts.iter().any(|a| &a.id == id) => id.clone(),
        _ => arts.first().map(|a| a.id.clone()).unwrap_or_default(),
    };
    let list_w = 304.0f32.min(rect.width() * 0.42);
    let list = Rect::from_min_size(rect.min, Vec2::new(list_w, rect.height()));
    let viewer = Rect::from_min_max(Pos2::new(rect.left() + list_w, rect.top()), rect.max);
    p.vline(list.right() - 0.5, list.y_range(), Stroke::new(1.0, pal.divider));

    // List header.
    p.label_at(Pos2::new(list.left() + 18.0, list.top() + 32.0), Align2::LEFT_CENTER, "Artifacts", serif(28.0), pal.text_primary);
    p.label_at(Pos2::new(list.left() + 18.0, list.top() + 56.0), Align2::LEFT_CENTER, &format!("{} saved from your chats", arts.len()), font(Weight::Regular, 12.0), pal.text_muted);

    // List.
    let scroll_rect = Rect::from_min_max(Pos2::new(list.left(), list.top() + 76.0), Pos2::new(list.right() - 1.0, list.bottom()));
    ui.scope_builder(UiBuilder::new().max_rect(scroll_rect).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt("artifacts-list").auto_shrink([false, false]).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.add_space(4.0);
            let w = scroll_rect.width() - 16.0;
            for a in &arts {
                let (row, _) = ui.allocate_exact_size(Vec2::new(w, 60.0), Sense::hover());
                let r = row.translate(Vec2::new(8.0, 0.0));
                let id = Id::new(("artrow", a.id.as_str()));
                let resp = ui.interact(r, id, Sense::click());
                let active = a.id == selected;
                let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
                if active {
                    p.rect_filled(r, 10.0, pal.bg_selected);
                } else if hv > 0.0 {
                    p.rect_filled(r, 10.0, with_alpha(pal.bg_hover, hv));
                }
                let (tbg, tfg) = artifact_tint(th, a.kind);
                let tr = Rect::from_min_size(Pos2::new(r.left() + 10.0, r.top() + 12.0), Vec2::splat(34.0));
                p.rect_filled(tr, 9.0, tbg);
                icons::paint_at(ui, artifact_icon(a.kind), tr.center(), 17.0, tfg);
                let tx = tr.right() + 10.0;
                let max_w = r.right() - tx - 10.0;
                let tf = font(if active { Weight::SemiBold } else { Weight::Medium }, 13.0);
                let title = p.ellipsize(&a.title, tf.clone(), max_w);
                p.label_at(Pos2::new(tx, r.top() + 21.0), Align2::LEFT_CENTER, &title, tf, pal.text_primary);
                let chat = c.st.chat(&a.chat_id).map(|ch| ch.title.clone()).unwrap_or_default();
                let sub = format!("{} · {}", a.lang, chat);
                let sub = p.ellipsize(&sub, font(Weight::Regular, 11.5), max_w);
                p.label_at(Pos2::new(tx, r.top() + 39.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 11.5), pal.text_muted);
                if resp.hovered() {
                    ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                }
                if resp.clicked() {
                    c.push(Action::OpenArtifact(a.id.clone(), a.chat_id.clone()));
                }
            }
            ui.add_space(10.0);
        });
    });

    if selected.is_empty() {
        icons::paint_at(ui, Icon::Files, Pos2::new(viewer.center().x, viewer.center().y - 18.0), 28.0, pal.text_muted);
        p.label_at(Pos2::new(viewer.center().x, viewer.center().y + 16.0), Align2::CENTER_CENTER, "No artifacts yet", font(Weight::Medium, 14.0), pal.text_primary);
        p.label_at(Pos2::new(viewer.center().x, viewer.center().y + 36.0), Align2::CENTER_CENTER, "Ask MARS to write a document, a table or a piece of code.", font(Weight::Regular, 12.5), pal.text_muted);
    } else {
        artifact_pane(c, ui, viewer, rect, &selected, false);
    }
}

fn parse_patch(content: &str) -> Vec<DiffLine> {
    let mut out = Vec::new();
    let mut old_no = 0u32;
    let mut new_no = 0u32;
    for line in content.lines() {
        if line.starts_with("@@") {
            if let Some((o, n)) = parse_hunk_header(line) {
                old_no = o;
                new_no = n;
            }
            out.push(DiffLine { kind: DiffKind::Hunk, old_no: None, new_no: None, text: line.to_string() });
        } else if line.starts_with("+++") || line.starts_with("---") || line.starts_with("diff ") || line.starts_with("index ") {
            continue;
        } else if let Some(rest) = line.strip_prefix('+') {
            out.push(DiffLine { kind: DiffKind::Add, old_no: None, new_no: Some(new_no), text: rest.to_string() });
            new_no += 1;
        } else if let Some(rest) = line.strip_prefix('-') {
            out.push(DiffLine { kind: DiffKind::Del, old_no: Some(old_no), new_no: None, text: rest.to_string() });
            old_no += 1;
        } else if let Some(rest) = line.strip_prefix(' ') {
            out.push(DiffLine { kind: DiffKind::Ctx, old_no: Some(old_no), new_no: Some(new_no), text: rest.to_string() });
            old_no += 1;
            new_no += 1;
        }
    }
    out
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32)> {
    let inner = line.trim_start_matches('@').trim();
    let mut parts = inner.split_whitespace();
    let old = parts.next()?.trim_start_matches('-');
    let new = parts.next()?.trim_start_matches('+');
    let o = old.split(',').next()?.parse::<u32>().ok()?;
    let n = new.split(',').next()?.parse::<u32>().ok()?;
    Some((o, n))
}

/// Artifact viewer. Used inside the chat side pane and in the Artifacts view.
/// `pane` is where it draws; `divider_rect` is the full-height rect for the resize handle.
pub fn artifact_pane(c: &mut C, ui: &mut Ui, pane: Rect, _outer: Rect, art_id: &str, in_chat: bool) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    p.rect_filled(pane, 0.0, pal.bg_main);
    p.vline(pane.left() + 0.5, pane.y_range(), Stroke::new(1.0, pal.divider));

    if in_chat {
        let handle = Rect::from_min_max(Pos2::new(pane.left() - 3.0, pane.top()), Pos2::new(pane.left() + 3.0, pane.bottom()));
        let hr = ui.interact(handle, Id::new("art.resize"), Sense::click_and_drag());
        if hr.hovered() || hr.dragged() {
            ui.ctx().set_cursor_icon(CursorIcon::ResizeHorizontal);
        }
        if hr.drag_started() {
            let px = ui.input(|i| i.pointer.interact_pos()).map(|q| q.x).unwrap_or(0.0);
            ui.data_mut(|d| d.insert_temp(Id::new("art.resize.drag"), (px, c.st.right_pane_width)));
        }
        if hr.dragged() {
            if let Some((sx, sw)) = ui.data(|d| d.get_temp::<(f32, f32)>(Id::new("art.resize.drag"))) {
                let cur = ui.input(|i| i.pointer.interact_pos()).map(|q| q.x).unwrap_or(sx);
                c.st.right_pane_width = (sw - (cur - sx)).clamp(320.0, 680.0);
            }
        }
    }

    let Some(art) = c.st.artifact(art_id).cloned() else {
        p.label_at(pane.center(), Align2::CENTER_CENTER, "Artifact not found.", font(Weight::Regular, 13.0), pal.text_secondary);
        return;
    };
    let chat_title = c.st.chat(&art.chat_id).map(|ch| ch.title.clone()).unwrap_or_default();

    // Header.
    let hdr = Rect::from_min_size(pane.min, Vec2::new(pane.width(), 58.0));
    let (tbg, tfg) = artifact_tint(th, art.kind);
    let tr = Rect::from_min_size(Pos2::new(hdr.left() + 14.0, hdr.top() + 11.0), Vec2::splat(36.0));
    p.rect_filled(tr, 10.0, tbg);
    icons::paint_at(ui, artifact_icon(art.kind), tr.center(), 18.0, tfg);

    // Controls (right to left).
    let mut rx = hdr.right() - 10.0;
    if in_chat {
        let cr = Rect::from_center_size(Pos2::new(rx - 14.0, hdr.center().y), Vec2::splat(28.0));
        if widgets::icon_button_at(ui, th, cr, Icon::X, 16.0, BtnKind::Ghost, false, "art-close").clicked() {
            c.push(Action::CloseRightPane);
        }
        widgets::tip(&mut c.st.tooltip, ui, "art-close", cr, "Close panel", Some("esc"));
        rx -= 34.0;
    }
    let copy_r = Rect::from_center_size(Pos2::new(rx - 14.0, hdr.center().y), Vec2::splat(28.0));
    if widgets::icon_button_at(ui, th, copy_r, Icon::Copy, 16.0, BtnKind::Ghost, false, "art-copy").clicked() {
        c.push(Action::CopyText(art.content.clone(), "Artifact".into()));
    }
    widgets::tip(&mut c.st.tooltip, ui, "art-copy", copy_r, "Copy artifact", None);
    rx -= 34.0;
    let seg = Rect::from_min_size(Pos2::new(rx - 128.0, hdr.center().y - 14.0), Vec2::new(128.0, 28.0));
    let sel = match c.st.artifact_mode {
        ArtifactMode::Preview => 0,
        ArtifactMode::Source => 1,
    };
    if let Some(i) = widgets::segmented_at(ui, th, seg, &["Preview", "Source"], sel, "art-mode") {
        c.push(Action::SetArtifactMode(if i == 0 { ArtifactMode::Preview } else { ArtifactMode::Source }));
    }
    rx -= 138.0;
    if !in_chat {
        let ow = 108.0;
        let ob = Rect::from_min_size(Pos2::new(rx - ow, hdr.center().y - 15.0), Vec2::new(ow, 30.0));
        if widgets::button_at(ui, th, ob, BtnKind::Secondary, "Open Outpost", Some(Icon::MessageSquare), None, BtnSize::Sm, false, "art-open-chat").clicked() {
            c.push(Action::OpenChat(art.chat_id.clone()));
        }
        rx -= ow + 8.0;
    }
    // Title + subtitle.
    let tx = tr.right() + 11.0;
    let max_w = (rx - tx - 6.0).max(60.0);
    let tf = font(Weight::SemiBold, 14.0);
    let title = p.ellipsize(&art.title, tf.clone(), max_w);
    p.label_at(Pos2::new(tx, hdr.top() + 22.0), Align2::LEFT_CENTER, &title, tf, pal.text_primary);
    let sub = format!("{} · from “{}”", art.lang, chat_title);
    let sub = p.ellipsize(&sub, font(Weight::Regular, 11.5), max_w);
    p.label_at(Pos2::new(tx, hdr.top() + 40.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 11.5), pal.text_muted);
    p.hline(pane.left()..=pane.right(), hdr.bottom(), Stroke::new(1.0, pal.divider));

    // Body card.
    let card = Rect::from_min_max(Pos2::new(pane.left() + 14.0, hdr.bottom() + 14.0), Pos2::new(pane.right() - 14.0, pane.bottom() - 14.0));
    p.soft_shadow(card, 12, 18.0, 5.0, alpha(Color32::BLACK, if pal.dark { 40.0 } else { 7.0 }));
    p.rect_filled(card, 12.0, pal.bg_card);
    p.rect_stroke(card.shrink(0.5), CornerRadius::same(12), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let pad = 22.0;
    let col_w = card.width() - pad * 2.0;
    let scroll_rect = card.shrink(1.0);
    ui.scope_builder(UiBuilder::new().max_rect(scroll_rect).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt(("art-scroll", art.id.as_str())).auto_shrink([false, false]).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.add_space(pad);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    ui.set_width(col_w);
                    ui.add_space(pad - 2.0);
                    let source = match c.st.artifact_mode {
                        ArtifactMode::Source => true,
                        ArtifactMode::Preview => art.kind == ArtifactKind::Code && art.lang.eq_ignore_ascii_case("text"),
                    };
                    if source {
                        let salt = format!("{}-src", art.id);
                        markdown::draw_code_block(ui, th, &art.content, &art.lang, col_w, &salt, c.acts, None);
                    } else {
                        match art.kind {
                            ArtifactKind::Markdown => {
                                let blocks: Vec<MdBlock> = markdown::parse_blocks(&art.content);
                                let salt = format!("{}-md", art.id);
                                markdown::draw_blocks(ui, th, &blocks, col_w, 14.5, pal.text_primary, 1.62, &salt, c.acts);
                            }
                            ArtifactKind::Patch => {
                                let lines = parse_patch(&art.content);
                                let salt = format!("{}-patch", art.id);
                                let dh = lines.len() as f32 * 21.0;
                                let (slot, _) = ui.allocate_exact_size(Vec2::new(col_w, dh), Sense::hover());
                                ui.scope_builder(UiBuilder::new().max_rect(slot).layout(Layout::top_down(Align::LEFT)), |ui| {
                                    markdown::draw_diff(ui, th, &lines, col_w, &salt);
                                });
                            }
                            _ => {
                                let lang = if art.kind == ArtifactKind::Json { "json" } else { art.lang.as_str() };
                                let salt = format!("{}-code", art.id);
                                markdown::draw_code_block(ui, th, &art.content, lang, col_w, &salt, c.acts, None);
                            }
                        }
                    }
                    ui.add_space(pad);
                });
                ui.add_space(pad);
            });
        });
    });
}

// ---------------------------------------------------------------------------
// Customize
// ---------------------------------------------------------------------------

fn ext_icon(ext: &Extension) -> Icon {
    let n = format!("{} {}", ext.icon.to_lowercase(), ext.name.to_lowercase());
    if n.contains("git") || n.contains("github") {
        Icon::GitBranch
    } else if n.contains("data") || n.contains("sql") || n.contains("postgres") {
        Icon::Database
    } else if n.contains("file") || n.contains("pdf") || n.contains("doc") || n.contains("notion") {
        Icon::FileText
    } else if n.contains("browser") || n.contains("web") || n.contains("globe") || n.contains("fetch") {
        Icon::Globe
    } else if n.contains("shell") || n.contains("terminal") || n.contains("bash") {
        Icon::SquareTerminal
    } else if n.contains("figma") || n.contains("design") || n.contains("image") {
        Icon::Palette
    } else if n.contains("search") || n.contains("index") {
        Icon::Search
    } else if n.contains("slack") || n.contains("chat") {
        Icon::Hash
    } else if n.contains("test") || n.contains("check") || n.contains("lint") {
        Icon::FlaskConical
    } else if n.contains("memory") || n.contains("note") {
        Icon::NotebookPen
    } else if n.contains("secur") || n.contains("audit") || n.contains("guard") {
        Icon::ShieldCheck
    } else {
        match ext.kind {
            ExtKind::Mcp => Icon::Plug,
            ExtKind::Skill => Icon::WandSparkles,
            ExtKind::Plugin => Icon::Puzzle,
        }
    }
}

pub fn draw_customize(c: &mut C, ui: &mut Ui, rect: Rect, kind: ExtKind) {
    let th = c.th;
    let pal = &th.pal;
    let col_w = (rect.width() - 48.0).clamp(320.0, 900.0);
    centered_scroll(ui, rect, ("customize-scroll", kind.label()), col_w, |ui| {
        ui.add_space(24.0);
        let p = ui.painter().clone();
        let hg = p.layout("Customize".to_string(), serif(36.0), pal.text_primary, col_w);
        let (hr, _) = ui.allocate_exact_size(Vec2::new(col_w, hg.size().y + 2.0), Sense::hover());
        p.galley(hr.min, hg, pal.text_primary);
        let sub = "Extend what MARS can reach, know and run. Everything here is reviewed and pinned by digest.";
        let (sr, _) = ui.allocate_exact_size(Vec2::new(col_w, 24.0), Sense::hover());
        p.label_at(Pos2::new(sr.left(), sr.center().y), Align2::LEFT_CENTER, sub, font(Weight::Regular, 13.5), pal.text_secondary);
        ui.add_space(16.0);

        // Tabs + search + filter
        let exts = c.st.extensions.clone();
        let count_of = |k: ExtKind| exts.iter().filter(|e| e.kind == k).count();
        let tabs = [format!("MCP servers · {}", count_of(ExtKind::Mcp)), format!("Skills · {}", count_of(ExtKind::Skill)), format!("Plugins · {}", count_of(ExtKind::Plugin))];
        let tab_refs: Vec<&str> = tabs.iter().map(|s| s.as_str()).collect();
        let sel = match kind {
            ExtKind::Mcp => 0,
            ExtKind::Skill => 1,
            ExtKind::Plugin => 2,
        };
        let (tr, _) = ui.allocate_exact_size(Vec2::new(col_w, 34.0), Sense::hover());
        let seg_rect = Rect::from_min_size(Pos2::new(tr.left(), tr.top()), Vec2::new(376.0, 32.0));
        if let Some(i) = widgets::segmented_at(ui, th, seg_rect, &tab_refs, sel, "customize-tabs") {
            let k = [ExtKind::Mcp, ExtKind::Skill, ExtKind::Plugin][i];
            if k != kind {
                c.push(Action::GoCustomize(k));
            }
        }
        // Search field (right).
        let sw = 230.0;
        let sf_rect = Rect::from_min_size(Pos2::new(tr.right() - sw, tr.top() + 1.0), Vec2::new(sw, 30.0));
        let mut q = std::mem::take(&mut c.st.ext_search);
        let has_q = !q.is_empty();
        let mut fopts = FieldOpts::new("ext-search", "Search extensions").leading(Icon::Search).height(30.0);
        if has_q {
            fopts = fopts.trailing(Icon::X);
        }
        let out = widgets::text_field_at(ui, th, sf_rect, &mut q, fopts);
        let cleared = out.trailing_clicked && has_q;
        c.st.ext_search = q;
        if cleared {
            c.st.ext_search.clear();
        }
        ui.add_space(12.0);

        // Filter row: installed-only toggle + counts
        let tokens: Vec<String> = c.st.ext_search.to_lowercase().split_whitespace().map(|s| s.to_string()).collect();
        let list: Vec<&Extension> = exts
            .iter()
            .filter(|e| e.kind == kind)
            .filter(|e| !c.st.ext_filter_installed_only || e.installed)
            .filter(|e| {
                if tokens.is_empty() {
                    return true;
                }
                let hay = format!("{} {} {} {}", e.name, e.description, e.publisher, e.permissions.join(" ")).to_lowercase();
                tokens.iter().all(|t| hay.contains(t))
            })
            .collect();
        let installed_n = exts.iter().filter(|e| e.kind == kind && e.installed).count();
        let total_n = count_of(kind);
        let (fr, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
        let _ = fr;
        let filter_x = tr.left() + 392.0;
        let _ = filter_x;
        // second row: installed-only checkbox on the left, summary on the right
        let mut filter_clicked = false;
        let (fr2, _) = ui.allocate_exact_size(Vec2::new(col_w, 26.0), Sense::hover());
        {
            let cw = if c.st.ext_filter_installed_only { 16.0 } else { 16.0 };
            let _ = cw;
            let cb = Rect::from_min_size(Pos2::new(fr2.left(), fr2.top() + 1.0), Vec2::new(120.0, 24.0));
            let resp = ui.interact(cb, Id::new("ext-installed-only"), Sense::click());
            let bx = Rect::from_min_size(Pos2::new(cb.left(), cb.center().y - 8.0), Vec2::splat(16.0));
            let on = c.st.ext_filter_installed_only;
            p.rect_filled(bx, 5.0, if on { if pal.dark { pal.clay } else { pal.brand } } else { pal.bg_card });
            if on {
                icons::paint_at(ui, Icon::Check, bx.center(), 12.0, Color32::WHITE);
            } else {
                p.rect_stroke(bx.shrink(0.5), CornerRadius::same(5), Stroke::new(1.25, pal.border_strong), StrokeKind::Inside);
            }
            p.label_at(Pos2::new(bx.right() + 9.0, cb.center().y), Align2::LEFT_CENTER, "Installed only", font(Weight::Regular, 13.0), pal.text_primary);
            if resp.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if resp.clicked() {
                filter_clicked = true;
            }
        }
        let summary = format!("{installed_n} of {total_n} installed · {total_n} verified entries");
        p.label_at(Pos2::new(fr2.right(), fr2.center().y), Align2::RIGHT_CENTER, &summary, font(Weight::Regular, 12.0), pal.text_muted);
        if filter_clicked {
            c.st.ext_filter_installed_only = !c.st.ext_filter_installed_only;
        }
        ui.add_space(12.0);

        if list.is_empty() {
            let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, 190.0), Sense::hover());
            p.rect_filled(r, 14.0, pal.bg_card);
            p.rect_stroke(r.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, pal.border), StrokeKind::Inside);
            icons::paint_at(ui, Icon::Search, Pos2::new(r.center().x, r.top() + 52.0), 26.0, pal.text_muted);
            p.label_at(Pos2::new(r.center().x, r.top() + 88.0), Align2::CENTER_CENTER, "No extensions match", font(Weight::SemiBold, 15.0), pal.text_primary);
            p.label_at(Pos2::new(r.center().x, r.top() + 110.0), Align2::CENTER_CENTER, if c.st.ext_filter_installed_only { "Nothing installed matches these filters yet." } else { "Try another word, or clear the filters." }, font(Weight::Regular, 12.5), pal.text_muted);
            let br = Rect::from_center_size(Pos2::new(r.center().x, r.top() + 146.0), Vec2::new(140.0, 32.0));
            if widgets::button_at(ui, th, br, BtnKind::Secondary, "Clear filters", Some(Icon::X), None, BtnSize::Sm, false, "ext-clear").clicked() {
                c.st.ext_search.clear();
                c.st.ext_filter_installed_only = false;
            }
            ui.add_space(24.0);
            return;
        }
        // Grid: two columns.
        let gap = 12.0;
        let cw = (col_w - gap) * 0.5;
        let mut i = 0usize;
        while i < list.len() {
            let pair: Vec<&Extension> = list[i..(i + 2).min(list.len())].to_vec();
            let card_h = 152.0f32;
            let (row, _) = ui.allocate_exact_size(Vec2::new(col_w, card_h), Sense::hover());
            for (j, e) in pair.iter().enumerate() {
                let r = Rect::from_min_size(Pos2::new(row.left() + (cw + gap) * j as f32, row.top()), Vec2::new(cw, card_h));
                draw_ext_card(ui, c, e, r);
            }
            i += 2;
            ui.add_space(gap);
        }
        ui.add_space(24.0);
    });
}

fn draw_ext_card(ui: &mut Ui, c: &mut C, e: &Extension, r: Rect) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let id = Id::new(("extcard", e.id.as_str()));
    let _hover_block = ui.interact(r, id, Sense::click());
    let hv = ui.ctx().animate_bool_with_time(id.with("h"), _hover_block.hovered(), 0.12);
    let _ = hv;
    p.soft_shadow(r, 14, 12.0, 3.0, alpha(Color32::BLACK, if pal.dark { 32.0 } else { 9.0 }));
    p.rect_filled(r, 14.0, pal.bg_card);
    p.rect_stroke(r.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, if e.installed { pal.border_strong } else { pal.border }), StrokeKind::Inside);
    // Icon tile
    let tr = Rect::from_min_size(Pos2::new(r.left() + 16.0, r.top() + 16.0), Vec2::splat(38.0));
    let (tbg, tfg) = if e.installed { (pal.clay_soft, if pal.dark { pal.clay } else { pal.brand }) } else { (pal.neutral_bg, pal.text_secondary) };
    p.rect_filled(tr, 10.0, tbg);
    icons::paint_at(ui, ext_icon(e), tr.center(), 19.0, tfg);
    // Name + publisher + version
    let ctrl_w = 86.0;
    let tx = tr.right() + 11.0;
    let max_w = (r.right() - ctrl_w - 14.0 - tx).max(60.0);
    let nf = font(Weight::SemiBold, 14.0);
    let name = p.ellipsize(&e.name, nf.clone(), max_w);
    p.label_at(Pos2::new(tx, r.top() + 27.0), Align2::LEFT_CENTER, &name, nf, pal.text_primary);
    let sub = format!("v{} · {}", e.version, e.publisher);
    let sub = p.ellipsize(&sub, font(Weight::Regular, 11.5), max_w);
    p.label_at(Pos2::new(tx, r.top() + 44.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 11.5), pal.text_muted);
    // Control
    if e.installed && e.expired {
        let br = Rect::from_min_size(Pos2::new(r.right() - 14.0 - 80.0, r.top() + 18.0), Vec2::new(80.0, 28.0));
        if widgets::button_at(ui, th, br, BtnKind::Secondary, "Renew", Some(Icon::RefreshCw), None, BtnSize::Sm, false, format!("ext-renew-{}", e.id)).clicked() {
            c.push(Action::AskRenewExtension(e.id.clone()));
        }
    } else if e.installed {
        let sr = Rect::from_center_size(Pos2::new(r.right() - 14.0 - 19.0, r.top() + 32.0), Vec2::new(38.0, 22.0));
        // Block clicks on the card from firing.
        let _guard = ui.interact(sr.expand(4.0), id.with("guard"), Sense::click());
        if widgets::switch_at(ui, th, sr, true, false, format!("ext-sw-{}", e.id)).clicked() {
            c.push(Action::ToggleExtension(e.id.clone()));
        }
    } else {
        let br = Rect::from_min_size(Pos2::new(r.right() - 14.0 - 64.0, r.top() + 18.0), Vec2::new(64.0, 28.0));
        if widgets::button_at(ui, th, br, BtnKind::Secondary, "Add", Some(Icon::Plus), None, BtnSize::Sm, false, format!("ext-add-{}", e.id)).clicked() {
            c.push(Action::ToggleExtension(e.id.clone()));
        }
    }
    // Description
    let dg = p.layout_job(markdown::plain_job(&e.description, font(Weight::Regular, 12.5), pal.text_secondary, r.width() - 32.0, 1.5, 12.5));
    let max_desc_h = 39.0;
    let clip = Rect::from_min_size(Pos2::new(r.left() + 16.0, r.top() + 64.0), Vec2::new(r.width() - 32.0, max_desc_h));
    p.with_clip_rect(clip).galley(Pos2::new(clip.left(), clip.top()), dg, pal.text_secondary);
    // Footer: permission chips + size, or the renewal notice for expired items.
    let fy = r.bottom() - 26.0;
    if e.expired {
        widgets::pill_at(ui, th, Pos2::new(r.left() + 16.0, fy + 9.5), Align2::LEFT_CENTER, "Expired · renew to run again", PillTone::Warning, Some(Icon::Clock), false, 10.5);
    } else {
        let mut px = r.left() + 16.0;
        let mut shown = 0;
        for perm in &e.permissions {
            let label_w = p.measure(perm, font(Weight::Medium, 10.5)).x;
            let w = label_w + 14.0;
            if px + w > r.right() - 80.0 || shown >= 2 {
                break;
            }
            let pr = Rect::from_min_size(Pos2::new(px, fy - 1.0), Vec2::new(w, 20.0));
            p.rect_filled(pr, radius::PILL, pal.neutral_bg);
            p.label_at(pr.center(), Align2::CENTER_CENTER, perm, font(Weight::Medium, 10.5), pal.text_secondary);
            px += w + 5.0;
            shown += 1;
        }
        if e.permissions.len() > shown {
            p.label_at(Pos2::new(px + 1.0, fy + 8.5), Align2::LEFT_CENTER, &format!("+{}", e.permissions.len() - shown), font(Weight::Regular, 11.0), pal.text_muted);
        }
    }
    p.label_at(Pos2::new(r.right() - 16.0, fy + 8.5), Align2::RIGHT_CENTER, &fmt_size(e.size_kb), font(Weight::Regular, 11.0), pal.text_muted);
}

fn fmt_size(kb: u32) -> String {
    if kb >= 1024 { format!("{:.1} MB", kb as f32 / 1024.0) } else { format!("{kb} KB") }
}

// ---------------------------------------------------------------------------
// Team
// ---------------------------------------------------------------------------

pub fn draw_team(c: &mut C, ui: &mut Ui, rect: Rect, channel_id: &str) {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let left_w = 268.0f32.min(rect.width() * 0.4);
    let left = Rect::from_min_size(rect.min, Vec2::new(left_w, rect.height()));
    let right = Rect::from_min_max(Pos2::new(rect.left() + left_w, rect.top()), rect.max);
    p.vline(left.right() - 0.5, left.y_range(), Stroke::new(1.0, pal.divider));

    // ---- Left: channels & people ----
    p.label_at(Pos2::new(left.left() + 16.0, left.top() + 30.0), Align2::LEFT_CENTER, "Team", serif(28.0), pal.text_primary);
    p.label_at(Pos2::new(left.left() + 16.0, left.top() + 52.0), Align2::LEFT_CENTER, &format!("{} members · local demo team", c.st.members.len()), font(Weight::Regular, 11.5), pal.text_muted);

    let scroll_l = Rect::from_min_max(Pos2::new(left.left(), left.top() + 72.0), Pos2::new(left.right() - 1.0, left.bottom() - 8.0));
    let team = c.st.team.clone();
    let members = c.st.members.clone();
    ui.scope_builder(UiBuilder::new().max_rect(scroll_l).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt("team-list").auto_shrink([false, false]).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            let w = scroll_l.width() - 16.0;
            let mut y = 0.0f32;
            let (hr, _) = ui.allocate_exact_size(Vec2::new(w, 24.0), Sense::hover());
            p.label_at(Pos2::new(hr.left() + 10.0, hr.center().y), Align2::LEFT_CENTER, "Direct messages", font(Weight::Medium, 11.0), pal.text_muted);
            y += 24.0;
            for m in &members {
                let dm = team.iter().find(|ch| ch.is_dm && ch.member_ids.contains(&m.id));
                let (row, _) = ui.allocate_exact_size(Vec2::new(w, 36.0), Sense::hover());
                let r = row.translate(Vec2::new(8.0, 0.0));
                let id = Id::new(("dm", m.id.as_str()));
                let resp = ui.interact(r, id, Sense::click());
                let active = dm.map(|d| d.id == channel_id).unwrap_or(false);
                let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
                if active {
                    p.rect_filled(r, 8.0, pal.bg_selected);
                } else if hv > 0.0 {
                    p.rect_filled(r, 8.0, with_alpha(pal.bg_hover, hv));
                }
                widgets::avatar_at(ui, th, Pos2::new(r.left() + 18.0, r.center().y), 12.0, &m.name, m.color_idx, None);
                let max_w = r.width() - 44.0 - 10.0;
                let nm = p.ellipsize(&m.name, font(Weight::Medium, 13.0), max_w);
                p.label_at(Pos2::new(r.left() + 38.0, r.center().y - 6.0), Align2::LEFT_CENTER, &nm, font(Weight::Medium, 13.0), pal.text_primary);
                let rl = p.ellipsize(&m.role, font(Weight::Regular, 11.0), max_w);
                p.label_at(Pos2::new(r.left() + 38.0, r.center().y + 8.5), Align2::LEFT_CENTER, &rl, font(Weight::Regular, 11.0), pal.text_muted);
                if let Some(d) = dm {
                    if d.unread > 0 && !active {
                        let n = d.unread.to_string();
                        let pw = p.measure(&n, crate::theme::num(12.5)).x + 12.0;
                        let pr = Rect::from_center_size(Pos2::new(r.right() - 10.0 - pw * 0.5, r.center().y), Vec2::new(pw, 18.0));
                        p.rect_filled(pr, radius::PILL, if pal.dark { pal.clay } else { pal.brand });
                        p.label_at(pr.center(), Align2::CENTER_CENTER, &n, crate::theme::num(12.5), Color32::WHITE);
                    }
                }
                if resp.hovered() {
                    ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                }
                if resp.clicked() {
                    if let Some(d) = dm {
                        c.push(Action::SetTeamChannel(d.id.clone()));
                    } else {
                        c.push(Action::Noop);
                        c.st.toast(ToastKind::Info, "No direct message yet", "Start a conversation from a channel or invite the teammate.");
                    }
                }
            }
            y += members.len() as f32 * 36.0;
            let _ = y;
            ui.add_space(10.0);
            let (hr, _) = ui.allocate_exact_size(Vec2::new(w, 24.0), Sense::hover());
            p.label_at(Pos2::new(hr.left() + 10.0, hr.center().y), Align2::LEFT_CENTER, "Channels", font(Weight::Medium, 11.0), pal.text_muted);
            for ch in &team {
                if ch.is_dm {
                    continue;
                }
                let (row, _) = ui.allocate_exact_size(Vec2::new(w, 34.0), Sense::hover());
                let r = row.translate(Vec2::new(8.0, 0.0));
                let id = Id::new(("chan", ch.id.as_str()));
                let resp = ui.interact(r, id, Sense::click());
                let active = ch.id == channel_id;
                let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
                if active {
                    p.rect_filled(r, 8.0, pal.bg_selected);
                } else if hv > 0.0 {
                    p.rect_filled(r, 8.0, with_alpha(pal.bg_hover, hv));
                }
                icons::paint_at(ui, Icon::Hash, Pos2::new(r.left() + 16.0, r.center().y), 15.0, if active { c.accent() } else { pal.text_muted });
                let max_w = r.width() - 38.0 - 40.0;
                let nm = p.ellipsize(&ch.name, font(if active { Weight::SemiBold } else { Weight::Medium }, 13.0), max_w);
                p.label_at(Pos2::new(r.left() + 30.0, r.center().y), Align2::LEFT_CENTER, &nm, font(if active { Weight::SemiBold } else { Weight::Medium }, 13.0), pal.text_primary);
                if ch.unread > 0 && !active {
                    let n = ch.unread.to_string();
                    let pw = p.measure(&n, crate::theme::num(12.5)).x + 12.0;
                    let pr = Rect::from_center_size(Pos2::new(r.right() - 10.0 - pw * 0.5, r.center().y), Vec2::new(pw, 18.0));
                    p.rect_filled(pr, radius::PILL, if pal.dark { pal.clay } else { pal.brand });
                    p.label_at(pr.center(), Align2::CENTER_CENTER, &n, crate::theme::num(12.5), Color32::WHITE);
                }
                if resp.hovered() {
                    ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
                }
                if resp.clicked() {
                    c.push(Action::SetTeamChannel(ch.id.clone()));
                }
            }
            ui.add_space(12.0);
        });
    });

    // ---- Right: conversation ----
    let Some(ch) = c.st.channel(channel_id).cloned() else {
        p.label_at(right.center(), Align2::CENTER_CENTER, "Pick a channel or a person on the left.", font(Weight::Regular, 13.0), pal.text_secondary);
        return;
    };
    let hdr_h = 58.0;
    let hdr = Rect::from_min_size(right.min, Vec2::new(right.width(), hdr_h));
    let mut title_x = hdr.left() + 18.0;
    if ch.is_dm {
        let other = ch.member_ids.iter().find(|m| *m != "u-ronav").and_then(|m| c.st.member(m)).cloned();
        let name = other.as_ref().map(|m| m.name.clone()).unwrap_or_else(|| ch.name.clone());
        let ci = other.as_ref().map(|m| m.color_idx).unwrap_or(0);
        widgets::avatar_at(ui, th, Pos2::new(hdr.left() + 18.0 + 15.0, hdr.center().y), 15.0, &name, ci, None);
        title_x = hdr.left() + 56.0;
        p.label_at(Pos2::new(title_x, hdr.center().y - 8.0), Align2::LEFT_CENTER, &name, font(Weight::SemiBold, 15.0), pal.text_primary);
        let role = other.as_ref().map(|m| m.role.clone()).unwrap_or_default();
        p.label_at(Pos2::new(title_x, hdr.center().y + 9.0), Align2::LEFT_CENTER, &role, font(Weight::Regular, 11.5), pal.text_muted);
    } else {
        icons::paint_at(ui, Icon::Hash, Pos2::new(hdr.left() + 18.0 + 8.0, hdr.center().y), 17.0, pal.text_muted);
        let nf = font(Weight::SemiBold, 15.0);
        let nr = p.label_at(Pos2::new(hdr.left() + 40.0, hdr.center().y - 8.0), Align2::LEFT_CENTER, &ch.name, nf.clone(), pal.text_primary);
        title_x = nr.right() + 12.0;
        let topic_max = (hdr.right() - 140.0 - title_x).max(0.0);
        if topic_max > 40.0 {
            let topic = p.ellipsize(&ch.topic, font(Weight::Regular, 12.0), topic_max);
            p.label_at(Pos2::new(title_x, hdr.center().y - 8.0), Align2::LEFT_CENTER, &topic, font(Weight::Regular, 12.0), pal.text_muted);
        }
        let cnt = ch.messages.len();
        let sub = format!("{} member{} · {} message{}", ch.member_ids.len().max(1), if ch.member_ids.len() == 1 { "" } else { "s" }, cnt, if cnt == 1 { "" } else { "s" });
        p.label_at(Pos2::new(hdr.left() + 40.0, hdr.center().y + 9.0), Align2::LEFT_CENTER, &sub, font(Weight::Regular, 11.5), pal.text_muted);
    }
    // Right controls: avatars + search toggle.
    let mut ax = hdr.right() - 12.0 - 14.0;
    let sr = Rect::from_center_size(Pos2::new(ax, hdr.center().y), Vec2::splat(28.0));
    let search_open = c.st.team_search.is_some();
    if widgets::icon_button_at(ui, th, sr, Icon::Search, 16.0, BtnKind::Ghost, search_open, "team-search").clicked() {
        c.st.team_search = if search_open { None } else { Some(String::new()) };
    }
    widgets::tip(&mut c.st.tooltip, ui, "team-search", sr, if search_open { "Close search" } else { "Search in conversation" }, None);
    ax -= 36.0;
    let mut shown_m = 0;
    for mid in ch.member_ids.iter().rev() {
        if shown_m >= 4 {
            break;
        }
        if let Some(m) = c.st.member(mid) {
            widgets::avatar_at(ui, th, Pos2::new(ax - 11.0 - 18.0 * shown_m as f32, hdr.center().y), 11.0, &m.name, m.color_idx, Some(pal.bg_main));
            shown_m += 1;
        }
    }
    p.hline(right.left()..=right.right(), hdr.bottom(), Stroke::new(1.0, pal.divider));

    // Search bar
    let mut body_top = hdr.bottom();
    if let Some(q) = c.st.team_search.clone() {
        let sb = Rect::from_min_size(Pos2::new(right.left(), body_top), Vec2::new(right.width(), 46.0));
        let mut qv = q;
        let sf = Rect::from_min_size(Pos2::new(sb.left() + 16.0, sb.top() + 7.0), Vec2::new((sb.width() - 32.0).min(420.0), 32.0));
        let out = widgets::text_field_at(ui, th, sf, &mut qv, FieldOpts::new("team-search-field", "Search messages…").leading(Icon::Search).trailing(Icon::X).height(32.0));
        c.st.team_search = Some(qv);
        if out.trailing_clicked {
            c.st.team_search = None;
        }
        p.hline(right.left()..=right.right(), sb.bottom(), Stroke::new(1.0, pal.border_faint));
        body_top = sb.bottom();
    }
    let composer_h = 64.0;
    let composer_area = Rect::from_min_max(Pos2::new(right.left(), right.bottom() - composer_h), right.max);
    let list_rect = Rect::from_min_max(Pos2::new(right.left(), body_top), Pos2::new(right.right(), composer_area.top()));

    // Messages
    let query = c.st.team_search.as_ref().map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let msgs: Vec<(usize, TeamMessage)> = ch.messages.iter().cloned().enumerate().filter(|(_, m)| query.is_empty() || m.text.to_lowercase().contains(&query) || m.author_id.to_lowercase().contains(&query)).collect();
    let msg_cw = (list_rect.width() - 40.0).min(760.0);
    let msg_ix = ((list_rect.width() - msg_cw) * 0.5).max(16.0);
    let mut compose_now = false;
    ui.scope_builder(UiBuilder::new().max_rect(list_rect).layout(Layout::top_down(Align::LEFT)), |ui| {
        egui::ScrollArea::vertical().id_salt(("team-msgs", ch.id.as_str())).auto_shrink([false, false]).stick_to_bottom(true).show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.add_space(msg_ix);
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    ui.set_width(msg_cw);
                    ui.add_space(14.0);
                    if msgs.is_empty() {
                        let (r, _) = ui.allocate_exact_size(Vec2::new(msg_cw, 150.0), Sense::hover());
                        icons::paint_at(ui, Icon::MessageSquareText, Pos2::new(r.center().x, r.top() + 44.0), 26.0, pal.text_muted);
                        p.label_at(Pos2::new(r.center().x, r.top() + 80.0), Align2::CENTER_CENTER, if query.is_empty() { "No messages yet" } else { "No messages match your search" }, font(Weight::Medium, 14.0), pal.text_primary);
                        p.label_at(Pos2::new(r.center().x, r.top() + 100.0), Align2::CENTER_CENTER, if query.is_empty() { "Say hello, or share what you are working on." } else { "Try a different word or close the search." }, font(Weight::Regular, 12.5), pal.text_muted);
                    }
                    for (mi, m) in &msgs {
                        compose_now |= draw_team_message(ui, c, &ch, *mi, m, msg_cw);
                        ui.add_space(4.0);
                    }
                    ui.add_space(12.0);
                });
            });
        });
    });
    let _ = compose_now;

    // Composer
    let comp = Rect::from_min_size(Pos2::new(right.center().x - msg_cw * 0.5, composer_area.top() + 4.0), Vec2::new(msg_cw, 44.0));
    let comp_id = Id::new("team-composer");
    let focused = ui.memory(|m| m.has_focus(comp_id));
    let has_text = !c.st.team_draft.trim().is_empty();
    let mut send = false;
    if focused && ui.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Enter)) {
        send = true;
    }
    p.rect_filled(comp, 14.0, pal.bg_card);
    p.rect_stroke(comp.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, if focused { alpha(pal.clay, 0.8) } else { pal.border_strong }), StrokeKind::Inside);
    let placeholder = if ch.is_dm { "Write a direct message…".to_string() } else { format!("Message #{}", ch.name) };
    let edit_rect = Rect::from_min_size(Pos2::new(comp.left() + 16.0, comp.center().y - 11.0), Vec2::new(comp.width() - 70.0, 22.0));
    {
        let mut draft = std::mem::take(&mut c.st.team_draft);
        let edit = egui::TextEdit::singleline(&mut draft)
            .id(comp_id)
            .frame(egui::Frame::NONE)
            .font(font(Weight::Regular, 14.0))
            .text_color(pal.text_primary)
            .desired_width(edit_rect.width())
            .margin(egui::Margin::symmetric(0, 0))
            .hint_text(egui::RichText::new(&placeholder).font(font(Weight::Regular, 14.0)).color(pal.text_placeholder));
        ui.put(edit_rect, edit);
        c.st.team_draft = draft;
    }
    let click_bg = ui.interact(comp, Id::new("team-composer-bg"), Sense::click());
    if click_bg.clicked() {
        ui.memory_mut(|m| m.request_focus(comp_id));
    }
    let sbtn = Rect::from_center_size(Pos2::new(comp.right() - 24.0, comp.center().y), Vec2::splat(30.0));
    let sr2 = ui.interact(sbtn, Id::new("team-send"), Sense::click());
    let shv = if has_text { ui.ctx().animate_bool_with_time(Id::new("team-send.h"), sr2.hovered(), 0.1) } else { 0.0 };
    p.circle_filled(sbtn.center(), 15.0, if has_text { mix(pal.brand, pal.brand_hover, shv) } else { pal.neutral_bg });
    icons::paint_at(ui, Icon::ArrowUp, sbtn.center(), 16.0, if has_text { Color32::WHITE } else { pal.text_disabled });
    if has_text && sr2.hovered() {
        ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
    }
    if sr2.clicked() && has_text {
        send = true;
    }
    if send && has_text {
        c.push(Action::SendTeamMessage);
    }
}

fn draw_team_message(ui: &mut Ui, c: &mut C, ch: &TeamChannel, mi: usize, m: &TeamMessage, col_w: f32) -> bool {
    let th = c.th;
    let pal = &th.pal;
    let p = ui.painter().clone();
    let author = c.st.member(&m.author_id).cloned().unwrap_or(Member { id: m.author_id.clone(), name: "MARS".into(), role: "Member".into(), color_idx: 0 });
    let text_x = 46.0;
    let text_w = col_w - text_x - 4.0;
    let tg = p.layout_job(markdown::inline_job(th, &m.text, 14.0, pal.text_primary, text_w, 1.55, false));
    let has_react = !m.reactions.is_empty();
    let react_h = if has_react { 30.0 } else { 0.0 };
    let h = 12.0 + 20.0 + tg.size().y + 6.0 + react_h + 10.0;
    let (r, _) = ui.allocate_exact_size(Vec2::new(col_w, h), Sense::hover());
    let id = Id::new(("teamm", m.id.as_str()));
    let resp = ui.interact(r, id, Sense::click());
    let hv = ui.ctx().animate_bool_with_time(id.with("h"), resp.hovered(), 0.1);
    if hv > 0.0 {
        p.rect_filled(r.expand2(Vec2::new(6.0, 2.0)), 10.0, with_alpha(pal.bg_hover, hv * 0.55));
    }
    let av = Pos2::new(r.left() + 16.0, r.top() + 12.0 + 14.0);
    widgets::avatar_at(ui, th, av, 14.0, &author.name, author.color_idx, None);
    let nf = font(Weight::SemiBold, 13.5);
    let nr = p.label_at(Pos2::new(r.left() + text_x, r.top() + 12.0 + 9.0), Align2::LEFT_CENTER, &author.name, nf, pal.text_primary);
    let role_r = p.label_at(Pos2::new(nr.right() + 8.0, r.top() + 12.0 + 10.0), Align2::LEFT_CENTER, &author.role, font(Weight::Regular, 11.0), pal.text_muted);
    p.label_at(Pos2::new(role_r.right() + 8.0, r.top() + 12.0 + 10.0), Align2::LEFT_CENTER, &format!("· {}", m.time), font(Weight::Regular, 11.5), pal.text_muted);
    if m.pinned {
        let pin_x = role_r.right() + 8.0 + p.measure(&format!("· {}", m.time), font(Weight::Regular, 11.5)).x + 12.0;
        widgets::pill_at(ui, th, Pos2::new(pin_x, r.top() + 21.0), Align2::LEFT_CENTER, "Pinned", PillTone::Brand, Some(Icon::Pin), false, 10.5);
    }
    // Hover actions (top right).
    let mut react_clicked = false;
    let mut pin_clicked = false;
    let mut copy_clicked = false;
    if hv > 0.3 {
        let mut ax = r.right() - 4.0;
        let ay = r.top() + 12.0 + 10.0;
        for (k, icon, tip) in [("copy", Icon::Copy, "Copy text"), ("pin", if m.pinned { Icon::PinOff } else { Icon::Pin }, if m.pinned { "Unpin message" } else { "Pin message" }), ("react", Icon::Smile, "Add 👍")] {
            let br = Rect::from_center_size(Pos2::new(ax - 12.0, ay), Vec2::splat(26.0));
            let bid = id.with(k);
            let br_r = ui.interact(br, bid, Sense::click());
            let bhv = ui.ctx().animate_bool_with_time(bid.with("h"), br_r.hovered(), 0.1);
            p.rect_filled(br, 7.0, with_alpha(pal.bg_hover, (bhv * 1.6).min(1.0)));
            icons::paint_at(ui, icon, br.center(), 14.0, if bhv > 0.4 { pal.text_primary } else { pal.text_secondary });
            widgets::tip(&mut c.st.tooltip, ui, &format!("tm-{}-{}-{}", m.id, k, m.pinned as u8), br, tip, None);
            if br_r.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            match k {
                "copy" => copy_clicked |= br_r.clicked(),
                "pin" => pin_clicked |= br_r.clicked(),
                _ => react_clicked |= br_r.clicked(),
            }
            ax -= 28.0;
        }
    }
    p.galley(Pos2::new(r.left() + text_x, r.top() + 34.0), tg, pal.text_primary);
    // Reactions
    if has_react {
        let mut rx = r.left() + text_x;
        let ry = r.top() + 12.0 + 20.0 + 0.0;
        let _ = ry;
        let ry = r.bottom() - 10.0 - 26.0;
        for rct in &m.reactions {
            let emoji_f = font(Weight::Regular, 13.0);
            let cnt_s = rct.count.to_string();
            let ew = p.measure(&rct.emoji, emoji_f.clone()).x.max(15.0);
            let cw = p.measure(&cnt_s, font(Weight::Medium, 11.5)).x;
            let w = 8.0 + ew + 4.0 + cw + 9.0;
            let pr = Rect::from_min_size(Pos2::new(rx, ry), Vec2::new(w, 26.0));
            let rid = Id::new(("react", m.id.as_str(), rct.emoji.as_str()));
            let rr = ui.interact(pr, rid, Sense::click());
            let rhv = ui.ctx().animate_bool_with_time(rid.with("h"), rr.hovered(), 0.1);
            if rct.mine {
                p.rect_filled(pr, radius::PILL, pal.clay_soft);
                p.rect_stroke(pr.shrink(0.5), CornerRadius::same(radius::PILL), Stroke::new(1.0, alpha(pal.clay, 0.6)), StrokeKind::Inside);
            } else {
                p.rect_filled(pr, radius::PILL, mix(pal.neutral_bg, pal.bg_hover, rhv));
                p.rect_stroke(pr.shrink(0.5), CornerRadius::same(radius::PILL), Stroke::new(1.0, if rhv > 0.4 { pal.border_strong } else { pal.border }), StrokeKind::Inside);
            }
            p.label_at(Pos2::new(pr.left() + 8.0, pr.center().y), Align2::LEFT_CENTER, &rct.emoji, emoji_f, pal.text_primary);
            p.label_at(Pos2::new(pr.left() + 8.0 + ew + 4.0, pr.center().y), Align2::LEFT_CENTER, &cnt_s, font(Weight::Medium, 11.5), if rct.mine { c.accent() } else { pal.text_secondary });
            if rr.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if rr.clicked() {
                react_clicked = true;
            }
            rx += w + 6.0;
        }
    }
    if react_clicked {
        c.push(Action::ToggleReaction(ch.id.clone(), mi));
    }
    if pin_clicked {
        c.push(Action::TogglePinMessage(ch.id.clone(), mi));
    }
    if copy_clicked {
        c.push(Action::CopyText(m.text.clone(), "Message".into()));
    }
    if resp.secondary_clicked() {
        if let Some(pos) = ui.input(|i| i.pointer.interact_pos()) {
            let items = vec![
                MenuItem::icon(Icon::Copy, "Copy text", Action::CopyText(m.text.clone(), "Message".into())),
                MenuItem::icon(Icon::Smile, if m.reactions.iter().any(|r| r.emoji == "👍" && r.mine) { "Remove 👍" } else { "Add 👍" }, Action::ToggleReaction(ch.id.clone(), mi)),
                MenuItem::icon(if m.pinned { Icon::PinOff } else { Icon::Pin }, if m.pinned { "Unpin message" } else { "Pin message" }, Action::TogglePinMessage(ch.id.clone(), mi)),
            ];
            let tid = format!("teamm:{}", m.id);
            c.st.open_menu(&tid, pos, items, 210.0);
        }
    }
    false
}
