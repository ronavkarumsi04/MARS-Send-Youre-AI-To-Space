//! Mission Map sheet (M0): live/replay map of one Outpost, built only from
//! Outpost records (`AppState::mission_graph`). No external metrics, no
//! embedded Skydive view.

use std::collections::HashMap;

use egui::{Align2, Color32, CornerRadius, CursorIcon, Id, Painter, Pos2, Rect, Sense, Stroke, StrokeKind, Ui, Vec2};

use crate::icons::{self, Icon};
use crate::mission::{MapEdge, MapFilter, MapNode, MapNodeKind, MapStatus, MissionGraph};
use crate::state::{Action, AppState};
use crate::theme::{alpha, font, num, with_alpha, Theme, Weight};
use crate::widgets::{self, BtnKind, BtnSize, Paint, PillTone};

// ---------------------------------------------------------------------------
// Sheet
// ---------------------------------------------------------------------------

pub fn sheet(ui: &mut Ui, st: &mut AppState, th: &Theme, acts: &mut Vec<Action>, now: f64, screen: Rect) {
    let _ = now;
    let Some(m) = st.map.clone() else { return };
    let graph = st.mission_graph(&m.chat_id);
    let chat_title = st.chat(&m.chat_id).map(|c| c.title.clone()).unwrap_or_else(|| "Outpost".into());
    let pal = &th.pal;
    let accent = if th.dark() { pal.clay } else { pal.brand };
    let p = ui.painter().clone();

    // Scrim + modal card.
    let scrim = ui.interact(screen, Id::new("mm-scrim"), Sense::click());
    p.rect_filled(screen, 0.0, with_alpha(pal.backdrop, 0.62));
    let w = (screen.width() - 80.0).clamp(760.0, 1060.0);
    let h = (screen.height() - 80.0).clamp(500.0, 680.0);
    let rect = Rect::from_center_size(screen.center(), Vec2::new(w, h));
    p.soft_shadow(rect, 18, 48.0, 16.0, alpha(Color32::BLACK, if th.dark() { 0.5 } else { 0.15 }));
    p.soft_shadow(rect, 18, 12.0, 3.0, alpha(Color32::BLACK, if th.dark() { 0.3 } else { 0.06 }));
    p.rect_filled(rect, 18.0, pal.bg_popover);
    p.hairline(rect, 18, pal.border_strong);
    let _card = ui.interact(rect, Id::new("mm-card"), Sense::click());
    if scrim.clicked() {
        if let Some(pos) = ui.ctx().pointer_interact_pos() {
            if !rect.contains(pos) {
                acts.push(Action::CloseOverlay);
                return;
            }
        }
    }

    let step = m.step.min(m.end).min(graph.end_step().max(m.end));
    let live = step >= m.end;

    // ---- Top bar ----------------------------------------------------------
    let top_cy = rect.top() + 28.0;
    let tile = Rect::from_center_size(Pos2::new(rect.left() + 24.0 + 14.0, top_cy), Vec2::splat(28.0));
    p.rect_filled(tile, 9.0, alpha(accent, 0.13));
    icons::paint_at(ui, Icon::Route, tile.center(), 16.0, accent);
    let title_rect = p.label_at(Pos2::new(tile.right() + 10.0, top_cy), Align2::LEFT_CENTER, "Mission Map", font(Weight::SemiBold, 17.0), pal.text_primary);

    let xr = Rect::from_center_size(Pos2::new(rect.right() - 28.0, top_cy), Vec2::splat(30.0));
    if widgets::icon_button_at(ui, th, xr, Icon::X, 17.0, BtnKind::Ghost, false, "mm-close").clicked() {
        acts.push(Action::CloseOverlay);
    }
    let step_text = format!("Step {} of {}", step, m.end);
    let step_rect = p.label_at(Pos2::new(xr.left() - 14.0, top_cy), Align2::RIGHT_CENTER, &step_text, num(13.5), pal.text_secondary);
    let (pill_label, pill_tone) = if live { ("Live", PillTone::Success) } else { ("Replay", PillTone::Warning) };
    let pill_rect = widgets::pill_at(ui, th, Pos2::new(step_rect.left() - 12.0, top_cy), Align2::RIGHT_CENTER, pill_label, pill_tone, None, true, 11.0);
    let avail = (pill_rect.left() - 12.0) - (title_rect.right() + 12.0);
    if avail > 40.0 {
        let t = p.ellipsize(&chat_title, font(Weight::Regular, 13.0), avail);
        p.label_at(Pos2::new(title_rect.right() + 12.0, top_cy), Align2::LEFT_CENTER, &t, font(Weight::Regular, 13.0), pal.text_muted);
    }

    let bar_y = rect.top() + 56.0;
    p.hline((rect.left() + 20.0)..=(rect.right() - 20.0), bar_y, Stroke::new(1.0, pal.divider));

    // ---- Toolbar: filter, playback, track, legend -------------------------
    let tb_cy = bar_y + 24.0;
    let fr = Rect::from_min_size(Pos2::new(rect.left() + 24.0, tb_cy - 15.0), Vec2::new(244.0, 30.0));
    let opts: Vec<&str> = MapFilter::ALL.iter().map(|f| f.label()).collect();
    let sel = MapFilter::ALL.iter().position(|f| *f == m.filter).unwrap_or(0);
    if let Some(idx) = widgets::segmented_at(ui, th, fr, &opts, sel, "mm-filter") {
        if let Some(f) = MapFilter::ALL.get(idx) {
            acts.push(Action::MapSetFilter(*f));
        }
    }

    let bx = fr.right() + 16.0;
    let prev_r = Rect::from_min_size(Pos2::new(bx, tb_cy - 15.0), Vec2::splat(30.0));
    if widgets::icon_button_at(ui, th, prev_r, Icon::ChevronLeft, 16.0, BtnKind::Ghost, false, "mm-prev").clicked() {
        acts.push(Action::MapStepBy(-1));
    }
    let play_r = Rect::from_min_size(Pos2::new(bx + 34.0, tb_cy - 15.0), Vec2::splat(30.0));
    let play_icon = if m.playing { Icon::Pause } else { Icon::Play };
    if widgets::icon_button_at(ui, th, play_r, play_icon, 15.0, BtnKind::Secondary, m.playing, "mm-play").clicked() {
        acts.push(Action::MapTogglePlay);
    }
    let next_r = Rect::from_min_size(Pos2::new(bx + 68.0, tb_cy - 15.0), Vec2::splat(30.0));
    if widgets::icon_button_at(ui, th, next_r, Icon::ChevronRight, 16.0, BtnKind::Ghost, false, "mm-next").clicked() {
        acts.push(Action::MapStepBy(1));
    }
    let live_r = Rect::from_min_size(Pos2::new(bx + 104.0, tb_cy - 14.0), Vec2::new(48.0, 28.0));
    if widgets::button_at(ui, th, live_r, BtnKind::Secondary, "Live", None, None, BtnSize::Sm, live, "mm-live").clicked() && !live {
        acts.push(Action::MapStep(m.end));
    }

    // Legend on the right edge of the toolbar.
    let legend_items: [(MapStatus, Color32); 5] = [
        (MapStatus::Done, pal.success),
        (MapStatus::Active, accent),
        (MapStatus::Waiting, pal.warning),
        (MapStatus::Failed, pal.danger),
        (MapStatus::Stopped, pal.text_muted),
    ];
    let lf = font(Weight::Regular, 10.5);
    let mut legend_w = 0.0;
    for (s, _) in &legend_items {
        legend_w += 11.0 + p.measure(s.label(), lf.clone()).x;
    }
    legend_w += 12.0 * (legend_items.len() - 1) as f32;
    let mut lx = rect.right() - 24.0 - legend_w;
    let legend_left = lx;
    for (s, c) in &legend_items {
        p.circle_filled(Pos2::new(lx + 3.5, tb_cy), 3.5, *c);
        let r = p.label_at(Pos2::new(lx + 11.0, tb_cy), Align2::LEFT_CENTER, s.label(), lf.clone(), pal.text_muted);
        lx = r.right() + 12.0;
    }

    // Step track between the Live button and the legend.
    let tr = Rect::from_min_max(Pos2::new(live_r.right() + 16.0, tb_cy - 14.0), Pos2::new(legend_left - 16.0, tb_cy + 14.0));
    if tr.width() > 60.0 && m.end > 0 {
        let x_at = |s: usize| tr.left() + tr.width() * (s.min(m.end) as f32 / m.end as f32);
        p.rect_filled(Rect::from_center_size(Pos2::new(tr.center().x, tb_cy), Vec2::new(tr.width(), 3.0)), 1.5, pal.border);
        let done_w = (x_at(step) - tr.left()).max(0.0);
        if done_w > 0.5 {
            p.rect_filled(Rect::from_min_size(Pos2::new(tr.left(), tb_cy - 1.5), Vec2::new(done_w, 3.0)), 1.5, with_alpha(accent, 0.85));
        }
        for s in 0..=m.end {
            let x = x_at(s);
            let reached = s <= step;
            p.circle_filled(Pos2::new(x, tb_cy), 1.8, if reached { alpha(accent, 0.9) } else { pal.border_strong });
        }
        let knob = Pos2::new(x_at(step), tb_cy);
        p.circle_filled(knob, 7.5, pal.bg_popover);
        p.circle_filled(knob, 5.0, accent);
        let track_hit = ui.interact(tr, Id::new("mm-track"), Sense::click());
        if track_hit.hovered() || track_hit.dragged() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if track_hit.clicked() || track_hit.dragged() {
            if let Some(pos) = track_hit.interact_pointer_pos() {
                let f = ((pos.x - tr.left()) / tr.width().max(1.0)).clamp(0.0, 1.0);
                let s = (f * m.end as f32).round() as usize;
                acts.push(Action::MapStep(s));
            }
        }
    }

    // ---- Body: canvas + detail pane ---------------------------------------
    let body = Rect::from_min_max(Pos2::new(rect.left() + 20.0, bar_y + 48.0), Pos2::new(rect.right() - 20.0, rect.bottom() - 32.0));
    let detail_w = (body.width() * 0.27).clamp(206.0, 272.0);
    let gap = 12.0;
    let canvas = Rect::from_min_size(body.min, Vec2::new(body.width() - detail_w - gap, body.height()));
    let detail = Rect::from_min_max(Pos2::new(canvas.right() + gap, body.top()), body.max);

    // Canvas backdrop + faint dot grid.
    let canvas_bg = if th.dark() { alpha(Color32::WHITE, 0.025) } else { alpha(Color32::BLACK, 0.02) };
    p.rect_filled(canvas, 14.0, canvas_bg);
    p.rect_stroke(canvas.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let cp = p.with_clip_rect(canvas.shrink(1.0));
    let dot_col = with_alpha(pal.text_muted, 0.16);
    let mut gy = canvas.top() + 14.0;
    while gy < canvas.bottom() - 8.0 {
        let mut gx = canvas.left() + 14.0;
        while gx < canvas.right() - 8.0 {
            cp.circle_filled(Pos2::new(gx, gy), 0.8, dot_col);
            gx += 22.0;
        }
        gy += 22.0;
    }

    // Canvas empty-click clears the selection. Registered before node hits.
    let canvas_hit = ui.interact(canvas, Id::new("mm-canvas"), Sense::click());
    if canvas_hit.clicked() {
        acts.push(Action::MapSelect(None));
    }

    let pos = layout_graph(&graph, canvas);
    let filter = m.filter;
    let dim_of = |id: &str| -> bool {
        graph.node(id).map(|n| !kept(n.kind, filter)).unwrap_or(true)
    };

    // Edges: only those born by this step with both endpoints visible.
    for e in &graph.edges {
        if e.born > step {
            continue;
        }
        let (Some(from), Some(to)) = (graph.node(&e.from), graph.node(&e.to)) else { continue };
        if from.born > step || to.born > step {
            continue;
        }
        let (Some(fr), Some(tr_r)) = (pos.get(&e.from), pos.get(&e.to)) else { continue };
        let dim = dim_of(&e.from) || dim_of(&e.to);
        let fresh = !live && (e.born == step || from.born == step || to.born == step);
        let sel = m.selected.as_deref() == Some(e.id.as_str());
        let col = if sel {
            accent
        } else if dim {
            alpha(pal.text_muted, 0.15)
        } else if fresh {
            alpha(accent, 0.9)
        } else {
            alpha(pal.text_muted, 0.7)
        };
        let wd = if sel { 2.6 } else if dim { 1.1 } else if fresh { 1.9 } else { 1.5 };
        let start = Pos2::new(fr.right(), fr.center().y);
        let end = Pos2::new(tr_r.left() - 2.0, tr_r.center().y);
        let off = ((end.x - start.x) * 0.45).max(16.0);
        let c1 = start + Vec2::new(off, 0.0);
        let c2 = end - Vec2::new(off, 0.0);
        let mut pts: Vec<Pos2> = Vec::with_capacity(19);
        for i in 0..=18 {
            pts.push(bez(start, c1, c2, end, i as f32 / 18.0));
        }
        cp.add(egui::Shape::line(pts, Stroke::new(wd, col)));
        // Arrowhead.
        let prev = bez(start, c1, c2, end, 0.93);
        let d = end - prev;
        let len = d.length();
        let dir = if len > 0.001 { d / len } else { Vec2::new(1.0, 0.0) };
        let perp = Vec2::new(-dir.y, dir.x);
        let base = end - dir * 7.5;
        cp.add(egui::Shape::convex_polygon(vec![end, base + perp * 3.4, base - perp * 3.4], col, Stroke::NONE));
        // Flow inspector: the middle of each visible flow is a click target.
        if !dim || sel {
            let mid = bez(start, c1, c2, end, 0.5);
            let hr = Rect::from_center_size(mid, Vec2::splat(18.0));
            let hit = ui.interact(hr, Id::new(("mm-edge", e.id.as_str())), Sense::click());
            if sel || hit.hovered() {
                cp.circle_stroke(mid, if sel { 6.5 } else { 5.5 }, Stroke::new(1.5, pal.bg_card));
                cp.circle_filled(mid, if sel { 5.0 } else { 4.0 }, accent);
            }
            if hit.hovered() {
                ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
            }
            if hit.clicked() {
                if sel {
                    acts.push(Action::MapSelect(None));
                } else {
                    acts.push(Action::MapSelect(Some(e.id.clone())));
                }
            }
        }
    }

    // Nodes: hidden until their step; other filter groups dim, never vanish.
    let mut any_shown = false;
    for node in &graph.nodes {
        if node.born > step {
            continue;
        }
        let Some(nr) = pos.get(&node.id) else { continue };
        any_shown = true;
        let dim = !kept(node.kind, filter);
        let selected = m.selected.as_deref() == Some(node.id.as_str());
        let fresh = !live && node.born == step;
        let fill = if dim { with_alpha(pal.bg_card, 0.35) } else { pal.bg_card };
        cp.rect_filled(*nr, 10.0, fill);
        let border = if selected {
            Stroke::new(2.0, accent)
        } else if fresh && !dim {
            Stroke::new(1.4, with_alpha(accent, 0.75))
        } else if dim {
            Stroke::new(1.0, with_alpha(pal.border, 0.4))
        } else {
            Stroke::new(1.0, pal.border_strong)
        };
        let inset = if selected { 1.0 } else { 0.5 };
        cp.rect_stroke(nr.shrink(inset), CornerRadius::same(10), border, StrokeKind::Inside);

        let text_a = if dim { 0.4 } else { 1.0 };
        let ic_col = with_alpha(if dim { pal.text_muted } else { pal.text_secondary }, text_a);
        icons::paint_at(ui, kind_icon(node.kind), Pos2::new(nr.left() + 15.0, nr.top() + 16.0), 13.0, ic_col);
        let label_f = font(Weight::Medium, 11.5);
        let label_w = (nr.width() - 24.0 - 16.0).max(20.0);
        let label = cp.ellipsize(&node.label, label_f.clone(), label_w);
        cp.label_at(Pos2::new(nr.left() + 24.0, nr.top() + 16.0), Align2::LEFT_CENTER, &label, label_f, with_alpha(pal.text_primary, text_a));
        let sub_f = font(Weight::Regular, 10.0);
        let sub = cp.ellipsize(&node.sub, sub_f.clone(), (nr.width() - 20.0).max(20.0));
        cp.label_at(Pos2::new(nr.left() + 10.0, nr.top() + 34.0), Align2::LEFT_CENTER, &sub, sub_f, with_alpha(pal.text_muted, text_a));
        // Status dot in the top-right corner.
        let dot_col = with_alpha(status_color(th, node.status), if dim { 0.35 } else { 1.0 });
        cp.circle_filled(Pos2::new(nr.right() - 10.0, nr.top() + 11.0), 3.2, dot_col);

        let hit = ui.interact(*nr, Id::new(("mm-node", node.id.as_str())), Sense::click());
        if hit.hovered() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        }
        if hit.clicked() {
            if selected {
                acts.push(Action::MapSelect(None));
            } else {
                acts.push(Action::MapSelect(Some(node.id.clone())));
            }
        }
    }
    if !any_shown {
        cp.label_at(canvas.center(), Align2::CENTER_CENTER, "No records at this step yet.", font(Weight::Regular, 12.5), pal.text_muted);
    }

    // ---- Detail pane ------------------------------------------------------
    p.rect_filled(detail, 14.0, pal.bg_card);
    p.rect_stroke(detail.shrink(0.5), CornerRadius::same(14), Stroke::new(1.0, pal.border), StrokeKind::Inside);
    let dp = p.with_clip_rect(detail.shrink(1.0));
    let dx = detail.left() + 16.0;
    let dw = (detail.width() - 32.0).max(40.0);
    let mut dy = detail.top() + 18.0;

    let shown_nodes = graph.nodes.iter().filter(|n| n.born <= step).count();
    let shown_edges = graph
        .edges
        .iter()
        .filter(|e| e.born <= step && graph.node(&e.from).map(|n| n.born <= step).unwrap_or(false) && graph.node(&e.to).map(|n| n.born <= step).unwrap_or(false))
        .count();
    let sel_edge = m.selected.as_deref().and_then(|id| graph.edge(id)).filter(|e| e.born <= step);
    let sel_node = m.selected.as_deref().and_then(|id| graph.node(id)).filter(|n| n.born <= step);

    if let Some(e) = sel_edge {
        // Flow inspector (M0): who to whom, label, step and record meta only.
        let from = graph.node(&e.from);
        let to = graph.node(&e.to);
        icons::paint_at(ui, Icon::Route, Pos2::new(dx + 7.0, dy + 8.0), 14.0, pal.text_secondary);
        dp.label_at(Pos2::new(dx + 20.0, dy + 8.0), Align2::LEFT_CENTER, "FLOW", font(Weight::SemiBold, 10.5), pal.text_muted);
        widgets::pill_at(ui, th, Pos2::new(detail.right() - 14.0, dy + 8.0), Align2::RIGHT_CENTER, "Recorded", PillTone::Neutral, None, true, 10.5);
        dy += 28.0;
        let title = format!("{} —{}→ {}", from.map(|n| n.label.as_str()).unwrap_or("?"), e.label, to.map(|n| n.label.as_str()).unwrap_or("?"));
        dy = para(&dp, &title, font(Weight::SemiBold, 14.5), pal.text_primary, dx, dy, dw) + 8.0;
        let rows: [(&str, String); 3] = [
            ("From", from.map(|n| n.label.clone()).unwrap_or_else(|| "?".into())),
            ("To", to.map(|n| n.label.clone()).unwrap_or_else(|| "?".into())),
            ("Appears", format!("Step {}", e.born)),
        ];
        for (k, v) in &rows {
            dp.label_at(Pos2::new(dx, dy + 8.0), Align2::LEFT_CENTER, k, font(Weight::Regular, 12.0), pal.text_muted);
            let val = dp.ellipsize(v, font(Weight::Medium, 12.0), dw - 84.0);
            dp.label_at(Pos2::new(detail.right() - 16.0, dy + 8.0), Align2::RIGHT_CENTER, &val, font(Weight::Medium, 12.0), pal.text_primary);
            dy += 22.0;
        }
        if !e.meta.trim().is_empty() {
            dp.label_at(Pos2::new(dx, dy + 8.0), Align2::LEFT_CENTER, "Record", font(Weight::Regular, 12.0), pal.text_muted);
            let val = dp.ellipsize(&e.meta, font(Weight::Medium, 12.0), dw - 84.0);
            dp.label_at(Pos2::new(detail.right() - 16.0, dy + 8.0), Align2::RIGHT_CENTER, &val, font(Weight::Medium, 12.0), pal.text_primary);
            dy += 22.0;
        }
        dy += 8.0;
        dp.hline(dx..=(detail.right() - 16.0), dy, Stroke::new(1.0, pal.divider));
        dy += 14.0;
        dp.label_at(Pos2::new(dx, dy), Align2::LEFT_CENTER, "OPEN IN THE LOG", font(Weight::SemiBold, 9.8), pal.text_muted);
        dy += 16.0;
        let _ = para(&dp, "The full event opens in the Outpost log with its usual permissions and redaction. The Mission Map adds no actions that change state.", font(Weight::Regular, 11.5), pal.text_secondary, dx, dy, dw);
    } else if let Some(n) = sel_node {
        // Kind + status pill row.
        icons::paint_at(ui, kind_icon(n.kind), Pos2::new(dx + 7.0, dy + 8.0), 14.0, pal.text_secondary);
        dp.label_at(Pos2::new(dx + 20.0, dy + 8.0), Align2::LEFT_CENTER, n.kind.label(), font(Weight::SemiBold, 10.5), pal.text_muted);
        widgets::pill_at(ui, th, Pos2::new(detail.right() - 14.0, dy + 8.0), Align2::RIGHT_CENTER, n.status.label(), status_tone(n.status), None, true, 10.5);
        dy += 28.0;
        dy = para(&dp, &n.label, font(Weight::SemiBold, 15.0), pal.text_primary, dx, dy, dw) + 3.0;
        if !n.sub.trim().is_empty() {
            dy = para(&dp, &n.sub, font(Weight::Regular, 12.0), pal.text_secondary, dx, dy, dw) + 8.0;
        }
        // Facts from the record.
        let rows: [(&str, String); 2] = [("Appears", format!("Step {}", n.born)), ("Kind", n.kind.label().to_string())];
        for (k, v) in &rows {
            dp.label_at(Pos2::new(dx, dy + 8.0), Align2::LEFT_CENTER, k, font(Weight::Regular, 12.0), pal.text_muted);
            let val = dp.ellipsize(v, font(Weight::Medium, 12.0), dw - 84.0);
            dp.label_at(Pos2::new(detail.right() - 16.0, dy + 8.0), Align2::RIGHT_CENTER, &val, font(Weight::Medium, 12.0), pal.text_primary);
            dy += 22.0;
        }
        dy += 4.0;
        dp.hline(dx..=(detail.right() - 16.0), dy, Stroke::new(1.0, pal.divider));
        dy += 12.0;

        let incoming: Vec<&MapEdge> = graph
            .edges
            .iter()
            .filter(|e| e.to == n.id && e.born <= step && graph.node(&e.from).map(|x| x.born <= step).unwrap_or(false))
            .collect();
        let outgoing: Vec<&MapEdge> = graph
            .edges
            .iter()
            .filter(|e| e.from == n.id && e.born <= step && graph.node(&e.to).map(|x| x.born <= step).unwrap_or(false))
            .collect();
        let in_lines: Vec<String> = incoming
            .iter()
            .map(|e| format!("{} —{}→", graph.node(&e.from).map(|x| x.label.as_str()).unwrap_or("?"), e.label))
            .collect();
        let out_lines: Vec<String> = outgoing
            .iter()
            .map(|e| format!("—{}→ {}", e.label, graph.node(&e.to).map(|x| x.label.as_str()).unwrap_or("?")))
            .collect();
        dy = flow_block(&dp, th, dx, dy, dw, "FLOWS IN", &in_lines);
        dy += 4.0;
        dy = flow_block(&dp, th, dx, dy, dw, "FLOWS OUT", &out_lines);
        let _ = dy;
    } else {
        dp.label_at(Pos2::new(dx, dy + 8.0), Align2::LEFT_CENTER, "Select a node", font(Weight::SemiBold, 14.5), pal.text_primary);
        dy += 26.0;
        dy = para(&dp, "Click any node on the map to see its status, when it appeared, and how it connects.", font(Weight::Regular, 12.0), pal.text_muted, dx, dy, dw) + 12.0;
        dp.hline(dx..=(detail.right() - 16.0), dy, Stroke::new(1.0, pal.divider));
        dy += 14.0;
        dp.label_at(Pos2::new(dx, dy), Align2::LEFT_CENTER, "THIS VIEW", font(Weight::SemiBold, 9.8), pal.text_muted);
        dy += 16.0;
        let rows: [(&str, String); 4] = [
            ("Nodes shown", format!("{shown_nodes} of {}", graph.nodes.len())),
            ("Flows shown", format!("{shown_edges} of {}", graph.flow_count())),
            ("Replay step", format!("{} of {}", step, m.end)),
            ("Filter", m.filter.label().to_string()),
        ];
        for (k, v) in &rows {
            dp.label_at(Pos2::new(dx, dy + 8.0), Align2::LEFT_CENTER, k, font(Weight::Regular, 12.0), pal.text_muted);
            let val = dp.ellipsize(v, font(Weight::Medium, 12.0), dw - 96.0);
            dp.label_at(Pos2::new(detail.right() - 16.0, dy + 8.0), Align2::RIGHT_CENTER, &val, font(Weight::Medium, 12.0), pal.text_primary);
            dy += 22.0;
        }
        if m.filter != MapFilter::All {
            dy += 4.0;
            let note = "Other groups are dimmed, not hidden. The request, Rover and answer stay visible.";
            let _ = para(&dp, note, font(Weight::Regular, 11.0), pal.text_muted, dx, dy, dw);
        }
    }

    // Step summary anchored to the bottom of the pane.
    let sy = detail.bottom() - 96.0;
    dp.hline(dx..=(detail.right() - 16.0), sy, Stroke::new(1.0, pal.divider));
    dp.label_at(Pos2::new(dx, sy + 17.0), Align2::LEFT_CENTER, &format!("AT STEP {}", step), font(Weight::SemiBold, 9.8), pal.text_muted);
    let summary = graph.steps.get(step).cloned().unwrap_or_else(|| "No step records yet.".into());
    let _ = para(&dp, &summary, font(Weight::Regular, 12.0), pal.text_secondary, dx, sy + 29.0, dw);

    // ---- Footer note ------------------------------------------------------
    p.label_at(Pos2::new(rect.left() + 24.0, rect.bottom() - 16.0), Align2::LEFT_CENTER, "Built from Outpost records. No external metrics.", font(Weight::Regular, 11.0), pal.text_muted);
    let counts = format!("{} nodes · {} flows · {} steps", graph.nodes.len(), graph.flow_count(), graph.end_step());
    p.label_at(Pos2::new(rect.right() - 24.0, rect.bottom() - 16.0), Align2::RIGHT_CENTER, &counts, font(Weight::Regular, 11.0), pal.text_muted);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Filter rule: each filter keeps the spine (request, Rover, answer) full and
/// the group it names full, and dims the other groups to low alpha instead of
/// hiding them, so the map never looks empty.
fn kept(kind: MapNodeKind, f: MapFilter) -> bool {
    use MapNodeKind::*;
    match f {
        MapFilter::All => true,
        MapFilter::Drones => matches!(kind, User | Rover | Drone | Answer | Outpost),
        MapFilter::Tools => matches!(kind, User | Rover | Tool | Check | Approval | Answer | Outpost),
        MapFilter::Bases => matches!(kind, User | Rover | Base | Tool | Check | Answer | Outpost),
    }
}

fn kind_icon(kind: MapNodeKind) -> Icon {
    match kind {
        MapNodeKind::User => Icon::User,
        MapNodeKind::Rover => Icon::Bot,
        MapNodeKind::Outpost => Icon::MessagesSquare,
        MapNodeKind::Drone => Icon::Split,
        MapNodeKind::Base => Icon::HardDrive,
        MapNodeKind::Tool => Icon::Wrench,
        MapNodeKind::ModelRoute => Icon::Route,
        MapNodeKind::Artifact => Icon::FileText,
        MapNodeKind::Check => Icon::ShieldCheck,
        MapNodeKind::Approval => Icon::Shield,
        MapNodeKind::Answer => Icon::MessageSquareText,
    }
}

fn status_color(th: &Theme, s: MapStatus) -> Color32 {
    match s {
        MapStatus::Done => th.pal.success,
        MapStatus::Active => {
            if th.dark() {
                th.pal.clay
            } else {
                th.pal.brand
            }
        }
        MapStatus::Waiting => th.pal.warning,
        MapStatus::Failed => th.pal.danger,
        MapStatus::Stopped => th.pal.text_muted,
    }
}

fn status_tone(s: MapStatus) -> PillTone {
    match s {
        MapStatus::Done => PillTone::Success,
        MapStatus::Active => PillTone::Brand,
        MapStatus::Waiting => PillTone::Warning,
        MapStatus::Failed => PillTone::Danger,
        MapStatus::Stopped => PillTone::Neutral,
    }
}

/// Layered layout: compress the distinct layers into equal columns, spread
/// rows evenly inside each column. Deterministic for a given graph.
pub(crate) fn layout_graph(graph: &MissionGraph, canvas: Rect) -> HashMap<String, Rect> {
    let mut layers: Vec<u8> = graph.nodes.iter().map(|n| n.layer).collect();
    layers.sort_unstable();
    layers.dedup();
    let cols = layers.len().max(1);
    let pad_x = 12.0;
    let pad_y = 14.0;
    let slot_w = (canvas.width() - pad_x * 2.0) / cols as f32;
    let node_w = (slot_w - 10.0).clamp(78.0, 142.0);
    let node_h = 48.0;
    let mut out = HashMap::new();
    for (ci, layer) in layers.iter().enumerate() {
        let col_cx = canvas.left() + pad_x + slot_w * (ci as f32 + 0.5);
        let members: Vec<&MapNode> = graph.nodes.iter().filter(|n| n.layer == *layer).collect();
        let n = members.len();
        if n == 0 {
            continue;
        }
        let avail = canvas.height() - pad_y * 2.0;
        let gap = if n > 1 { ((avail - n as f32 * node_h) / (n - 1) as f32).clamp(10.0, 28.0) } else { 0.0 };
        let total = n as f32 * node_h + (n - 1) as f32 * gap;
        let top = canvas.center().y - total * 0.5 + 2.0;
        for (ri, node) in members.iter().enumerate() {
            let x = col_cx - node_w * 0.5;
            let y = top + ri as f32 * (node_h + gap);
            out.insert(node.id.clone(), Rect::from_min_size(Pos2::new(x, y), Vec2::new(node_w, node_h)));
        }
    }
    out
}

fn bez(p0: Pos2, p1: Pos2, p2: Pos2, p3: Pos2, t: f32) -> Pos2 {
    let u = 1.0 - t;
    let a = u * u * u;
    let b = 3.0 * u * u * t;
    let c = 3.0 * u * t * t;
    let d = t * t * t;
    Pos2::new(p0.x * a + p1.x * b + p2.x * c + p3.x * d, p0.y * a + p1.y * b + p2.y * c + p3.y * d)
}

/// Wrapped paragraph; returns the y below it.
fn para(p: &Painter, text: &str, font_id: egui::FontId, color: Color32, x: f32, y: f32, w: f32) -> f32 {
    let g = p.layout(text.to_owned(), font_id, color, w.max(20.0));
    let h = g.size().y;
    p.galley(Pos2::new(x, y), g, color);
    y + h
}

/// Small list of flow lines for the detail pane. Returns the y below it.
fn flow_block(p: &Painter, th: &Theme, x: f32, y: f32, w: f32, title: &str, lines: &[String]) -> f32 {
    let pal = &th.pal;
    let mut cy = y;
    p.label_at(Pos2::new(x, cy + 6.0), Align2::LEFT_CENTER, title, font(Weight::SemiBold, 9.8), pal.text_muted);
    cy += 20.0;
    if lines.is_empty() {
        p.label_at(Pos2::new(x, cy + 6.0), Align2::LEFT_CENTER, "Nothing yet at this step.", font(Weight::Regular, 11.5), pal.text_muted);
        return cy + 20.0;
    }
    let max = 4usize;
    for (i, line) in lines.iter().take(max).enumerate() {
        if i > 0 {
            cy += 2.0;
        }
        let t = p.ellipsize(line, font(Weight::Regular, 11.5), w);
        p.label_at(Pos2::new(x, cy + 7.0), Align2::LEFT_CENTER, &t, font(Weight::Regular, 11.5), pal.text_secondary);
        cy += 18.0;
    }
    if lines.len() > max {
        p.label_at(Pos2::new(x, cy + 6.0), Align2::LEFT_CENTER, &format!("+ {} more", lines.len() - max), font(Weight::Regular, 11.0), pal.text_muted);
        cy += 18.0;
    }
    cy
}
