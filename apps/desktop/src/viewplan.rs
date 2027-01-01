//! View tools (V0): a Rover can fit an Outpost's layout and pin typed cards.
//!
//! Everything a Rover asks for is validated here before the UI draws it.
//! Rules: no HTML or code, fixed card registry, host-record cards take data
//! only from host records, user-pinned cards always win, one undo per change,
//! and a per-Outpost switch the Rover cannot turn on itself.
//!
//! This module is pure logic (no egui) so it is easy to test headlessly.

use crate::model::TaskStatus;
use serde::{Deserialize, Serialize};

pub const VIEW_PLAN_VERSION: u32 = 1;
pub const MAX_CARDS: usize = 6;
pub const MAX_TABLE_ROWS: usize = 50;
pub const MAX_TABLE_COLS: usize = 6;
pub const MAX_CHART_POINTS: usize = 40;
pub const MAX_NOTE_CHARS: usize = 500;
pub const MAX_LINKS: usize = 12;
pub const MAX_PLAN_ITEMS: usize = 30;
const MAX_HISTORY: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewPreset {
    Chat,
    Workbench,
    Review,
    Board,
    Focus,
}

impl ViewPreset {
    pub const ALL: [ViewPreset; 5] = [ViewPreset::Chat, ViewPreset::Workbench, ViewPreset::Review, ViewPreset::Board, ViewPreset::Focus];

    pub fn label(self) -> &'static str {
        match self {
            ViewPreset::Chat => "Chat",
            ViewPreset::Workbench => "Workbench",
            ViewPreset::Review => "Review",
            ViewPreset::Board => "Board",
            ViewPreset::Focus => "Focus",
        }
    }

    pub fn desc(self) -> &'static str {
        match self {
            ViewPreset::Chat => "One message column. The default.",
            ViewPreset::Workbench => "Chat plus a side panel of cards.",
            ViewPreset::Review => "Chat plus a wide preview for a patch or document.",
            ViewPreset::Board => "Chat plus status cards and the Drone list.",
            ViewPreset::Focus => "Chat only, with a wider reading column.",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ViewPreset::Chat => "chat",
            ViewPreset::Workbench => "workbench",
            ViewPreset::Review => "review",
            ViewPreset::Board => "board",
            ViewPreset::Focus => "focus",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        ViewPreset::ALL.into_iter().find(|p| p.as_str() == s)
    }

    /// True when the preset shows the side panel.
    pub fn uses_panel(self) -> bool {
        matches!(self, ViewPreset::Workbench | ViewPreset::Review | ViewPreset::Board)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CardOrigin {
    Rover,
    User,
}

impl CardOrigin {
    pub fn label(self) -> &'static str {
        match self {
            CardOrigin::Rover => "Rover",
            CardOrigin::User => "You",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanState {
    Todo,
    Doing,
    Done,
}

impl PlanState {
    pub fn label(self) -> &'static str {
        match self {
            PlanState::Todo => "To do",
            PlanState::Doing => "In progress",
            PlanState::Done => "Done",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanItem {
    pub text: String,
    pub state: PlanState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TableData {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChartPoint {
    pub label: String,
    pub value: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChartData {
    pub points: Vec<ChartPoint>,
    pub unit: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LinkItem {
    pub label: String,
    /// `artifact:<id>` or one of the fixed routes: `route:map`, `route:outpost`, `route:bases`.
    pub target: String,
}

/// The fixed set of cards. Host-record cards (`Steps`, `Files`, `Preview`, `Checks`)
/// take data only from host records; the rest are labeled Rover content.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CardData {
    Plan { items: Vec<PlanItem> },
    Steps,
    Files,
    Preview { artifact_id: String },
    Checks,
    Table(TableData),
    Chart(ChartData),
    Note { text: String },
    Links { items: Vec<LinkItem> },
}

impl CardData {
    pub fn kind(&self) -> &'static str {
        match self {
            CardData::Plan { .. } => "plan",
            CardData::Steps => "steps",
            CardData::Files => "files",
            CardData::Preview { .. } => "preview",
            CardData::Checks => "checks",
            CardData::Table(_) => "table",
            CardData::Chart(_) => "chart",
            CardData::Note { .. } => "note",
            CardData::Links { .. } => "links",
        }
    }

    /// True when the card is filled from host-owned records, never model output.
    pub fn is_host_record(&self) -> bool {
        matches!(self, CardData::Steps | CardData::Files | CardData::Preview { .. } | CardData::Checks)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewCard {
    pub id: String,
    pub title: String,
    pub origin: CardOrigin,
    pub data: CardData,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewPlan {
    pub version: u32,
    pub preset: ViewPreset,
    pub cards: Vec<ViewCard>,
}

impl ViewPlan {
    pub fn new(preset: ViewPreset) -> Self {
        Self { version: VIEW_PLAN_VERSION, preset, cards: Vec::new() }
    }
    pub fn card(&self, id: &str) -> Option<&ViewCard> {
        self.cards.iter().find(|c| c.id == id)
    }
    pub fn preview(&self) -> Option<&str> {
        self.cards.iter().find_map(|c| match &c.data {
            CardData::Preview { artifact_id } => Some(artifact_id.as_str()),
            _ => None,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ViewChange {
    pub at: f64,
    /// Plain summary, for example "pinned Plan" or "opened the preview".
    pub label: String,
    /// "Rover" or "You".
    pub by: String,
    pub preset: ViewPreset,
}

/// Per-Outpost view state, stored in the host Outpost record (demo: AppState).
#[derive(Debug, Clone, PartialEq)]
pub struct ViewPlanState {
    pub plan: ViewPlan,
    /// "Let this Rover adapt the view". The user sets it; the Rover only reads it.
    pub switch_on: bool,
    /// Previous valid plans for Undo (oldest first).
    pub history: Vec<ViewPlan>,
    pub changes: Vec<ViewChange>,
    /// Time of the last accepted Rover change, if any.
    pub last_rover_change: Option<f64>,
    pub changed_at: Option<f64>,
}

impl ViewPlanState {
    pub fn new(preset: ViewPreset, switch_on: bool) -> Self {
        Self { plan: ViewPlan::new(preset), switch_on, history: Vec::new(), changes: Vec::new(), last_rover_change: None, changed_at: None }
    }

    pub fn default_plan(preset: ViewPreset) -> ViewPlan {
        ViewPlan::new(preset)
    }

    /// True when the side panel is shown for the current preset.
    /// This is the single layout rule: Chat and Focus hide the panel, the other presets show it.
    pub fn panel_shown(&self) -> bool {
        self.plan.preset.uses_panel()
    }

    /// Reading column width for the current preset. It stays inside the user's width
    /// setting, except Focus (no panel) which may widen it by up to 120 px, capped at 840 px.
    pub fn reading_width(&self, available: f32, user_px: f32) -> f32 {
        let spare = (available - 48.0).max(300.0);
        let want = match self.plan.preset {
            ViewPreset::Focus => (user_px + 120.0).min(840.0),
            _ => user_px,
        };
        spare.min(want).max(300.0)
    }

    pub fn is_default(&self) -> bool {
        self.plan.cards.is_empty() && self.plan.preset == ViewPreset::Chat
    }
}

const ROUTES: [&str; 3] = ["route:map", "route:outpost", "route:bases"];

/// Validate a plan before it reaches the frame. A bad plan never changes state.
pub fn validate_plan(plan: &ViewPlan, artifact_exists: &dyn Fn(&str) -> bool) -> Result<(), String> {
    if plan.version != VIEW_PLAN_VERSION {
        return Err(format!("unsupported view plan version {}", plan.version));
    }
    if plan.cards.len() > MAX_CARDS {
        return Err(format!("too many cards ({} > {MAX_CARDS})", plan.cards.len()));
    }
    let mut seen: Vec<&str> = Vec::new();
    for card in &plan.cards {
        let id = card.id.trim();
        if id.is_empty() || id.len() > 32 {
            return Err("a card needs a short id".into());
        }
        if seen.contains(&id) {
            return Err(format!("duplicate card id “{id}”"));
        }
        seen.push(id);
        let title = card.title.trim();
        if title.is_empty() || title.chars().count() > 64 {
            return Err("a card needs a title of 1 to 64 characters".into());
        }
        if title.contains('<') || title.contains('>') || title.contains('`') || title.contains('\n') || title.contains('\r') {
            return Err("a card title is plain text only".into());
        }
        match &card.data {
            CardData::Plan { items } => {
                if items.is_empty() || items.len() > MAX_PLAN_ITEMS {
                    return Err(format!("a plan needs 1 to {MAX_PLAN_ITEMS} items"));
                }
                for it in items {
                    let t = it.text.trim();
                    if t.is_empty() || t.chars().count() > 120 {
                        return Err("a plan item needs 1 to 120 characters".into());
                    }
                }
            }
            CardData::Steps | CardData::Files | CardData::Checks => {}
            CardData::Preview { artifact_id } => {
                if artifact_id.trim().is_empty() || !artifact_exists(artifact_id) {
                    return Err(format!("unknown artifact “{artifact_id}”"));
                }
            }
            CardData::Table(t) => {
                if t.columns.is_empty() || t.columns.len() > MAX_TABLE_COLS {
                    return Err(format!("a table needs 1 to {MAX_TABLE_COLS} columns"));
                }
                if t.rows.len() > MAX_TABLE_ROWS {
                    return Err(format!("a table can show at most {MAX_TABLE_ROWS} rows"));
                }
                for c in &t.columns {
                    if c.trim().is_empty() || c.chars().count() > 40 {
                        return Err("a column name needs 1 to 40 characters".into());
                    }
                }
                for row in &t.rows {
                    if row.len() != t.columns.len() {
                        return Err("every table row needs one cell per column".into());
                    }
                    if row.iter().any(|cell| cell.chars().count() > 120) {
                        return Err("a table cell is too long (120 characters max)".into());
                    }
                }
            }
            CardData::Chart(ch) => {
                if ch.points.is_empty() || ch.points.len() > MAX_CHART_POINTS {
                    return Err(format!("a chart needs 1 to {MAX_CHART_POINTS} points"));
                }
                if ch.unit.chars().count() > 16 {
                    return Err("a chart unit needs 16 characters or fewer".into());
                }
                for p in &ch.points {
                    if p.label.trim().is_empty() || p.label.chars().count() > 24 {
                        return Err("a chart point needs a short label".into());
                    }
                    if !p.value.is_finite() {
                        return Err("a chart value must be a finite number".into());
                    }
                }
            }
            CardData::Note { text } => {
                let t = text.trim();
                if t.is_empty() || t.chars().count() > MAX_NOTE_CHARS {
                    return Err(format!("a note needs 1 to {MAX_NOTE_CHARS} characters"));
                }
            }
            CardData::Links { items } => {
                if items.is_empty() || items.len() > MAX_LINKS {
                    return Err(format!("a links card needs 1 to {MAX_LINKS} links"));
                }
                for l in items {
                    if l.label.trim().is_empty() || l.label.chars().count() > 48 {
                        return Err("a link needs a label of 1 to 48 characters".into());
                    }
                    let ok_route = ROUTES.contains(&l.target.as_str());
                    let ok_artifact = l.target.strip_prefix("artifact:").map(|id| artifact_exists(id)).unwrap_or(false);
                    if !ok_route && !ok_artifact {
                        return Err("links may point only to a known artifact or an internal route".into());
                    }
                }
            }
        }
    }
    Ok(())
}

fn record(st: &mut ViewPlanState, label: &str, by: &str, now: f64) {
    st.changes.push(ViewChange { at: now, label: label.into(), by: by.into(), preset: st.plan.preset });
    if st.changes.len() > 20 {
        let cut = st.changes.len() - 20;
        st.changes.drain(0..cut);
    }
    st.changed_at = Some(now);
    if by != "You" {
        st.last_rover_change = Some(now);
    }
}

fn commit(st: &mut ViewPlanState, plan: ViewPlan, label: &str, by: &str, now: f64, artifact_exists: &dyn Fn(&str) -> bool) -> Result<(), String> {
    validate_plan(&plan, artifact_exists)?;
    if plan == st.plan {
        return Ok(());
    }
    st.history.push(st.plan.clone());
    if st.history.len() > MAX_HISTORY {
        let cut = st.history.len() - MAX_HISTORY;
        st.history.drain(0..cut);
    }
    st.plan = plan;
    record(st, label, by, now);
    Ok(())
}

fn switch_off() -> String {
    "View changes are off for this Outpost. Ask the user to turn on “Let this Rover adapt the view”.".into()
}

/// Rover tool: set the layout preset.
pub fn rover_set_preset(st: &mut ViewPlanState, preset: ViewPreset, now: f64, rover: &str, artifact_exists: &dyn Fn(&str) -> bool) -> Result<(), String> {
    if !st.switch_on {
        return Err(switch_off());
    }
    let mut plan = st.plan.clone();
    plan.preset = preset;
    commit(st, plan, &format!("set the {} layout", preset.label().to_lowercase()), rover, now, artifact_exists)
}

/// Rover tool: add or replace one card. Never replaces or removes a user-pinned card.
pub fn rover_pin(st: &mut ViewPlanState, mut card: ViewCard, now: f64, rover: &str, artifact_exists: &dyn Fn(&str) -> bool) -> Result<(), String> {
    if !st.switch_on {
        return Err(switch_off());
    }
    card.origin = CardOrigin::Rover;
    let mut plan = st.plan.clone();
    if let Some(pos) = plan.cards.iter().position(|c| c.id == card.id) {
        if plan.cards[pos].origin == CardOrigin::User {
            return Err(format!("the card “{}” is pinned by the user and cannot be replaced", card.id));
        }
        plan.cards[pos] = card.clone();
    } else {
        if plan.cards.len() >= MAX_CARDS {
            return Err(format!("the side panel is full ({MAX_CARDS} cards). Unpin a card first."));
        }
        plan.cards.push(card.clone());
    }
    let label = format!("pinned {}", card.title.trim());
    commit(st, plan, &label, rover, now, artifact_exists)
}

/// Rover tool: remove a Rover card.
pub fn rover_unpin(st: &mut ViewPlanState, card_id: &str, now: f64, rover: &str, artifact_exists: &dyn Fn(&str) -> bool) -> Result<(), String> {
    if !st.switch_on {
        return Err(switch_off());
    }
    let mut plan = st.plan.clone();
    let Some(pos) = plan.cards.iter().position(|c| c.id == card_id) else {
        return Err(format!("no card with id “{card_id}”"));
    };
    if plan.cards[pos].origin == CardOrigin::User {
        return Err("that card is pinned by the user and cannot be removed".into());
    }
    let title = plan.cards[pos].title.clone();
    plan.cards.remove(pos);
    commit(st, plan, &format!("unpinned {title}"), rover, now, artifact_exists)
}

/// Rover tool: show a host-verified artifact in the preview.
pub fn rover_open(st: &mut ViewPlanState, artifact_id: &str, now: f64, rover: &str, artifact_exists: &dyn Fn(&str) -> bool) -> Result<(), String> {
    if !st.switch_on {
        return Err(switch_off());
    }
    if !artifact_exists(artifact_id) {
        return Err(format!("unknown artifact “{artifact_id}”"));
    }
    let mut plan = st.plan.clone();
    if let Some(card) = plan.cards.iter_mut().find(|c| matches!(c.data, CardData::Preview { .. })) {
        if card.origin == CardOrigin::User {
            return Err("the preview is pinned by the user and cannot be changed".into());
        }
        card.data = CardData::Preview { artifact_id: artifact_id.into() };
    } else {
        if plan.cards.len() >= MAX_CARDS {
            return Err(format!("the side panel is full ({MAX_CARDS} cards). Unpin a card first."));
        }
        let mut id = "preview".to_string();
        let mut n = 2;
        while plan.cards.iter().any(|c| c.id == id) {
            id = format!("preview-{n}");
            n += 1;
        }
        plan.cards.push(ViewCard { id, title: "Preview".into(), origin: CardOrigin::Rover, data: CardData::Preview { artifact_id: artifact_id.into() } });
    }
    commit(st, plan, "opened the preview", rover, now, artifact_exists)
}

/// Remove every card that points at a missing artifact (used after an artifact is deleted).
pub fn prune_missing(st: &mut ViewPlanState, artifact_exists: &dyn Fn(&str) -> bool) {
    st.plan.cards.retain(|c| match &c.data {
        CardData::Preview { artifact_id } => artifact_exists(artifact_id),
        CardData::Links { items } => items.iter().all(|l| l.target.strip_prefix("artifact:").map(|id| artifact_exists(id)).unwrap_or(true)),
        _ => true,
    });
}

/// Undo the last accepted change. Returns false when there is nothing to undo.
pub fn undo(st: &mut ViewPlanState, now: f64, who: &str) -> bool {
    let Some(prev) = st.history.pop() else { return false; };
    st.plan = prev;
    record(st, "undid the last view change", who, now);
    true
}

/// Reset to the default view. The user's default after reset is plain Chat.
pub fn reset(st: &mut ViewPlanState, now: f64, who: &str) {
    let plan = ViewPlan::new(ViewPreset::Chat);
    if st.plan == plan && st.history.is_empty() {
        return;
    }
    st.history.push(st.plan.clone());
    if st.history.len() > MAX_HISTORY {
        let cut = st.history.len() - MAX_HISTORY;
        st.history.drain(0..cut);
    }
    st.plan = plan;
    record(st, "reset the view", who, now);
}

/// The user picks a layout by hand. This never counts as a Rover change.
pub fn user_set_preset(st: &mut ViewPlanState, preset: ViewPreset, now: f64) {
    if st.plan.preset == preset {
        return;
    }
    st.history.push(st.plan.clone());
    if st.history.len() > MAX_HISTORY {
        let cut = st.history.len() - MAX_HISTORY;
        st.history.drain(0..cut);
    }
    st.plan.preset = preset;
    record(st, &format!("chose the {} layout", preset.label().to_lowercase()), "You", now);
}

/// Demo Rover tool call: fit the Outpost to the job at hand.
///
/// c1 (a finished verified task with artifacts) gets a review layout with a
/// plan, files, checks, steps and the preview. Chats with artifacts get the
/// preview. Other Outposts get a short note in a workbench layout.
pub fn apply_demo_fit(st: &mut ViewPlanState, _chat_id: &str, task: Option<&crate::model::Task>, now: f64, rover: &str, artifact_exists: &dyn Fn(&str) -> bool) -> Result<(), String> {
    if !st.switch_on {
        return Err(switch_off());
    }
    let mut cards: Vec<ViewCard> = Vec::new();
    let mut preset = ViewPreset::Workbench;
    let mut what = "the conversation";

    if let Some(t) = task {
        what = "this task";
        preset = if t.files.is_empty() { ViewPreset::Workbench } else { ViewPreset::Review };
        let items: Vec<PlanItem> = t
            .acceptance
            .iter()
            .enumerate()
            .map(|(i, text)| {
                let state = match t.status {
                    TaskStatus::Completed => PlanState::Done,
                    TaskStatus::Running => match i {
                        0 => PlanState::Done,
                        1 => PlanState::Doing,
                        _ => PlanState::Todo,
                    },
                    _ => PlanState::Todo,
                };
                PlanItem { text: text.clone(), state }
            })
            .collect();
        if !items.is_empty() {
            cards.push(ViewCard { id: "plan".into(), title: "Plan".into(), origin: CardOrigin::Rover, data: CardData::Plan { items } });
        }
        if !t.files.is_empty() {
            cards.push(ViewCard { id: "files".into(), title: "Changed files".into(), origin: CardOrigin::Rover, data: CardData::Files });
        }
        if !t.checks.is_empty() {
            cards.push(ViewCard { id: "checks".into(), title: "Checks".into(), origin: CardOrigin::Rover, data: CardData::Checks });
        }
        cards.push(ViewCard { id: "steps".into(), title: "Steps".into(), origin: CardOrigin::Rover, data: CardData::Steps });
    }

    // Host-record fallback: only a task Outpost may pick up its default preview artifact.
    if let Some(preview_id) = st.plan.preview().or_else(|| if task.is_some() && artifact_exists("a1") { Some("a1") } else { None }) {
        if artifact_exists(preview_id) {
            let exists = cards.iter().any(|c| matches!(c.data, CardData::Preview { .. }));
            if !exists && cards.len() < MAX_CARDS {
                cards.push(ViewCard { id: "preview".into(), title: "Preview".into(), origin: CardOrigin::Rover, data: CardData::Preview { artifact_id: preview_id.into() } });
                if task.is_none() {
                    what = "this Outpost";
                }
            }
        }
    }

    if cards.is_empty() {
        preset = ViewPreset::Workbench;
        cards.push(ViewCard {
            id: "note".into(),
            title: "A quiet place to think".into(),
            origin: CardOrigin::Rover,
            data: CardData::Note { text: "This Outpost is a conversation. Keep the chat wide and pin a plan when the work has steps.".into() },
        });
    }

    let mut plan = ViewPlan::new(preset);
    plan.cards = cards;
    let label = format!("fitted the view to {what}");
    commit(st, plan, &label, rover, now, artifact_exists)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::*;

    fn arts() -> std::collections::HashSet<String> {
        ["a1", "a2", "a3", "a4"].into_iter().map(String::from).collect()
    }
    fn exists(set: &std::collections::HashSet<String>) -> impl Fn(&str) -> bool + '_ {
        move |id: &str| set.contains(id)
    }
    fn state(switch_on: bool) -> ViewPlanState {
        ViewPlanState::new(ViewPreset::Chat, switch_on)
    }
    fn note_card(id: &str, text: &str) -> ViewCard {
        ViewCard { id: id.into(), title: "Note".into(), origin: CardOrigin::Rover, data: CardData::Note { text: text.into() } }
    }

    #[test]
    fn presets_round_trip_and_panel_flag() {
        for p in ViewPreset::ALL {
            assert_eq!(ViewPreset::parse(p.as_str()), Some(p));
        }
        assert!(!ViewPreset::Chat.uses_panel());
        assert!(!ViewPreset::Focus.uses_panel());
        assert!(ViewPreset::Workbench.uses_panel());
        assert!(ViewPreset::Review.uses_panel());
        assert!(ViewPreset::Board.uses_panel());
        assert_eq!(ViewPreset::ALL.len(), 5);
    }

    #[test]
    fn validator_rejects_bad_plans() {
        let set = arts();
        let ex = exists(&set);
        let mut plan = ViewPlan::new(ViewPreset::Workbench);
        assert!(validate_plan(&plan, &ex).is_ok());
        plan.version = 9;
        assert!(validate_plan(&plan, &ex).is_err());
        plan.version = VIEW_PLAN_VERSION;
        for i in 0..=MAX_CARDS {
            plan.cards.push(note_card(&format!("n{i}"), "ok"));
        }
        assert!(validate_plan(&plan, &ex).unwrap_err().contains("too many cards"));
        let mut dup = ViewPlan::new(ViewPreset::Chat);
        dup.cards.push(note_card("same", "one"));
        dup.cards.push(note_card("same", "two"));
        assert!(validate_plan(&dup, &ex).unwrap_err().contains("duplicate"));
        let mut bad_preview = ViewPlan::new(ViewPreset::Review);
        bad_preview.cards.push(ViewCard { id: "p".into(), title: "Preview".into(), origin: CardOrigin::Rover, data: CardData::Preview { artifact_id: "nope".into() } });
        assert!(validate_plan(&bad_preview, &ex).unwrap_err().contains("unknown artifact"));
        let mut long_note = ViewPlan::new(ViewPreset::Workbench);
        long_note.cards.push(note_card("n", &"x".repeat(MAX_NOTE_CHARS + 1)));
        assert!(validate_plan(&long_note, &ex).unwrap_err().contains("note"));
        let mut bad_link = ViewPlan::new(ViewPreset::Workbench);
        bad_link.cards.push(ViewCard { id: "l".into(), title: "Links".into(), origin: CardOrigin::Rover, data: CardData::Links { items: vec![LinkItem { label: "Evil".into(), target: "https://example.com".into() }] } });
        assert!(validate_plan(&bad_link, &ex).unwrap_err().contains("links may point only"));
        let mut big_table = ViewPlan::new(ViewPreset::Workbench);
        big_table.cards.push(ViewCard { id: "t".into(), title: "Table".into(), origin: CardOrigin::Rover, data: CardData::Table(TableData { columns: vec!["a".into(), "b".into()], rows: vec![vec!["x".into()]] }) });
        assert!(validate_plan(&big_table, &ex).unwrap_err().contains("one cell per column"));
        let mut many_rows = ViewPlan::new(ViewPreset::Workbench);
        let rows = (0..=MAX_TABLE_ROWS).map(|i| vec![i.to_string()]).collect();
        many_rows.cards.push(ViewCard { id: "t".into(), title: "Table".into(), origin: CardOrigin::Rover, data: CardData::Table(TableData { columns: vec!["n".into()], rows }) });
        assert!(validate_plan(&many_rows, &ex).unwrap_err().contains("at most"));
    }

    #[test]
    fn switch_off_blocks_every_rover_tool_and_changes_nothing() {
        let set = arts();
        let ex = exists(&set);
        let mut st = state(false);
        let before = st.clone();
        assert!(rover_set_preset(&mut st, ViewPreset::Board, 1.0, "Ember", &ex).is_err());
        assert!(rover_pin(&mut st, note_card("n", "hi"), 1.0, "Ember", &ex).is_err());
        assert!(rover_unpin(&mut st, "n", 1.0, "Ember", &ex).is_err());
        assert!(rover_open(&mut st, "a1", 1.0, "Ember", &ex).is_err());
        assert!(apply_demo_fit(&mut st, "c1", None, 1.0, "Ember", &ex).is_err());
        assert_eq!(st, before);
    }

    #[test]
    fn bad_tool_call_leaves_state_untouched() {
        let set = arts();
        let ex = exists(&set);
        let mut st = state(true);
        rover_pin(&mut st, note_card("n", "ok"), 1.0, "Ember", &ex).unwrap();
        let before = st.clone();
        let bad = ViewCard { id: "p".into(), title: "Preview".into(), origin: CardOrigin::Rover, data: CardData::Preview { artifact_id: "missing".into() } };
        assert!(rover_pin(&mut st, bad, 2.0, "Ember", &ex).is_err());
        assert!(rover_open(&mut st, "missing", 2.0, "Ember", &ex).is_err());
        assert!(rover_unpin(&mut st, "ghost", 2.0, "Ember", &ex).is_err());
        assert_eq!(st, before);
    }

    #[test]
    fn user_pins_always_win() {
        let set = arts();
        let ex = exists(&set);
        let mut st = state(true);
        st.plan.cards.push(ViewCard { id: "mine".into(), title: "My note".into(), origin: CardOrigin::User, data: CardData::Note { text: "Keep me".into() } });
        assert!(rover_unpin(&mut st, "mine", 1.0, "Ember", &ex).is_err());
        let mut replacement = note_card("mine", "Rover text");
        replacement.origin = CardOrigin::User;
        assert!(rover_pin(&mut st, replacement, 1.0, "Ember", &ex).is_err());
        assert_eq!(st.plan.cards.len(), 1);
        assert_eq!(st.plan.cards[0].data, CardData::Note { text: "Keep me".into() });
    }

    #[test]
    fn pin_limit_is_six_and_rover_cannot_touch_the_switch() {
        let set = arts();
        let ex = exists(&set);
        let mut st = state(true);
        for i in 0..MAX_CARDS {
            rover_pin(&mut st, note_card(&format!("n{i}"), "ok"), i as f64, "Ember", &ex).unwrap();
        }
        assert!(rover_pin(&mut st, note_card("one-more", "no"), 9.0, "Ember", &ex).unwrap_err().contains("full"));
        // Switching off is a user action; the Rover functions only read it.
        st.switch_on = false;
        assert!(rover_unpin(&mut st, "n0", 9.0, "Ember", &ex).is_err());
    }

    #[test]
    fn undo_resets_and_user_change_is_not_a_rover_change() {
        let set = arts();
        let ex = exists(&set);
        let mut st = state(true);
        rover_pin(&mut st, note_card("n", "ok"), 1.0, "Ember", &ex).unwrap();
        assert_eq!(st.last_rover_change, Some(1.0));
        user_set_preset(&mut st, ViewPreset::Board, 2.0);
        assert_eq!(st.last_rover_change, Some(1.0));
        assert_eq!(st.changes.last().unwrap().by, "You");
        assert_eq!(st.plan.preset, ViewPreset::Board);
        assert!(undo(&mut st, 3.0, "You"));
        assert_eq!(st.plan.preset, ViewPreset::Chat);
        assert_eq!(st.plan.cards.len(), 1);
        assert!(undo(&mut st, 4.0, "You"));
        assert!(st.plan.cards.is_empty());
        assert!(!undo(&mut st, 5.0, "You"), "nothing left to undo");
        rover_pin(&mut st, note_card("x", "ok"), 6.0, "Ember", &ex).unwrap();
        reset(&mut st, 7.0, "You");
        assert!(st.is_default());
        assert_eq!(st.changes.last().unwrap().by, "You");
    }

    #[test]
    fn demo_fit_builds_a_valid_plan_for_a_verified_task_and_undo_restores() {
        let set = arts();
        let ex = exists(&set);
        let now = 1_700_000_000;
        let tasks = demo_tasks(now);
        let t1 = tasks.iter().find(|t| t.id == "t1").unwrap();
        let mut st = state(true);
        apply_demo_fit(&mut st, "c1", Some(t1), 10.0, "Ember", &ex).unwrap();
        assert!(st.plan.preset.uses_panel());
        validate_plan(&st.plan, &ex).unwrap();
        let kinds: Vec<&str> = st.plan.cards.iter().map(|c| c.data.kind()).collect();
        assert!(kinds.contains(&"plan") && kinds.contains(&"files") && kinds.contains(&"checks") && kinds.contains(&"steps") && kinds.contains(&"preview"), "{kinds:?}");
        assert!(st.plan.cards.iter().all(|c| c.origin == CardOrigin::Rover));
        assert_eq!(st.last_rover_change, Some(10.0));
        assert_eq!(st.changes.last().unwrap().by, "Ember");
        // The plan checklist reflects the completed task.
        let CardData::Plan { items } = &st.plan.cards[0].data else { panic!() };
        assert!(items.iter().all(|i| i.state == PlanState::Done));
        assert!(undo(&mut st, 11.0, "You"));
        assert_eq!(st.plan.preset, ViewPreset::Chat);
        assert!(st.plan.cards.is_empty());
    }

    #[test]
    fn demo_fit_for_a_chat_without_a_task_and_a_chat_without_artifacts() {
        let set = arts();
        let ex = exists(&set);
        let mut st = state(true);
        apply_demo_fit(&mut st, "c4", None, 1.0, "Fixer", &ex).unwrap();
        validate_plan(&st.plan, &ex).unwrap();
        assert_eq!(st.plan.cards.len(), 1);
        assert_eq!(st.plan.cards[0].data.kind(), "note");
        let mut st2 = ViewPlanState::new(ViewPreset::Chat, true);
        let empty: std::collections::HashSet<String> = Default::default();
        let no_art = exists(&empty);
        apply_demo_fit(&mut st2, "c9", None, 1.0, "Fixer", &no_art).unwrap();
        assert_eq!(st2.plan.preset, ViewPreset::Workbench);
        assert_eq!(st2.plan.cards[0].data.kind(), "note");
    }

    #[test]
    fn missing_artifact_never_lands_in_plan() {
        let empty: std::collections::HashSet<String> = Default::default();
        let no_art = exists(&empty);
        let mut st = state(true);
        rover_open(&mut st, "a1", 1.0, "Ember", &no_art).unwrap_err();
        let now = 1_700_000_000;
        let tasks = demo_tasks(now);
        let t1 = tasks.iter().find(|t| t.id == "t1").unwrap();
        let mut st2 = state(true);
        apply_demo_fit(&mut st2, "c1", Some(t1), 1.0, "Ember", &no_art).unwrap();
        assert!(!st2.plan.cards.iter().any(|c| c.data.kind() == "preview"));
        validate_plan(&st2.plan, &no_art).unwrap();
    }

    #[test]
    fn host_record_cards_are_marked_for_provenance() {
        assert!(CardData::Steps.is_host_record());
        assert!(CardData::Files.is_host_record());
        assert!(CardData::Checks.is_host_record());
        assert!(CardData::Preview { artifact_id: "a1".into() }.is_host_record());
        assert!(!CardData::Note { text: "hi".into() }.is_host_record());
        assert!(!CardData::Links { items: vec![] }.is_host_record());
    }

    #[test]
    fn prune_missing_drops_dead_preview_and_links() {
        let empty: std::collections::HashSet<String> = Default::default();
        let no_art = exists(&empty);
        let mut st = state(true);
        st.plan.cards.push(ViewCard { id: "p".into(), title: "Preview".into(), origin: CardOrigin::Rover, data: CardData::Preview { artifact_id: "a1".into() } });
        st.plan.cards.push(note_card("n", "keep"));
        prune_missing(&mut st, &no_art);
        assert_eq!(st.plan.cards.len(), 1);
        assert_eq!(st.plan.cards[0].id, "n");
    }

    #[test]
    fn layout_policy_hides_panel_and_widens_focus() {
        let mut st = state(true);
        st.plan.preset = ViewPreset::Chat;
        assert!(!st.panel_shown());
        assert_eq!(st.reading_width(1176.0, 640.0), 640.0);
        st.plan.preset = ViewPreset::Focus;
        assert!(!st.panel_shown());
        assert_eq!(st.reading_width(1176.0, 640.0), 760.0);
        // Focus never widens past 840 px.
        assert_eq!(st.reading_width(1176.0, 840.0), 840.0);
        // A narrow main area shrinks the column instead of overflowing.
        assert_eq!(st.reading_width(500.0, 720.0), 452.0);
        for p in [ViewPreset::Workbench, ViewPreset::Review, ViewPreset::Board] {
            st.plan.preset = p;
            assert!(st.panel_shown(), "{p:?} shows the panel");
        }
    }

    #[test]
    fn validator_rejects_markup_in_titles() {
        let set = arts();
        let ex = exists(&set);
        for bad in ["<b>Plan</b>", "Plan `code`", "Two\nlines"] {
            let mut plan = ViewPlan::new(ViewPreset::Workbench);
            plan.cards.push(ViewCard { id: "c".into(), title: bad.into(), origin: CardOrigin::Rover, data: CardData::Note { text: "ok".into() } });
            assert!(validate_plan(&plan, &ex).is_err(), "title {bad:?} must be rejected");
        }
    }
}
