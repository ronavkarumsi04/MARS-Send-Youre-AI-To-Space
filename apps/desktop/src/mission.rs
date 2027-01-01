//! Mission Map (M0).
//!
//! The map is built only from Outpost records: the chat, its task (if any),
//! its Drones, its Rover and its artifacts. Nothing here calls an external
//! service or invents metrics, and there is no embedded Skydive view.
//!
//! A graph is a left-to-right DAG. Every node and edge has a `born` step; the
//! replay view at step `s` shows exactly the items with `born <= s`. `steps[0]`
//! is the Outpost baseline and `steps[k]` is a plain sentence for step `k`.

use crate::model::{Artifact, Chat, CheckStatus, Drone, DroneStatus, Rover, Task, TaskStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapNodeKind {
    User,
    Rover,
    Outpost,
    Drone,
    Base,
    Tool,
    ModelRoute,
    Artifact,
    Check,
    Approval,
    Answer,
}

impl MapNodeKind {
    pub fn label(self) -> &'static str {
        match self {
            MapNodeKind::User => "You",
            MapNodeKind::Rover => "Rover",
            MapNodeKind::Outpost => "Outpost",
            MapNodeKind::Drone => "Drone",
            MapNodeKind::Base => "Base",
            MapNodeKind::Tool => "Tool",
            MapNodeKind::ModelRoute => "Model route",
            MapNodeKind::Artifact => "Artifact",
            MapNodeKind::Check => "Check",
            MapNodeKind::Approval => "Approval",
            MapNodeKind::Answer => "Answer",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapStatus {
    Done,
    Active,
    Waiting,
    Failed,
    Stopped,
}

impl MapStatus {
    pub fn label(self) -> &'static str {
        match self {
            MapStatus::Done => "Done",
            MapStatus::Active => "Active",
            MapStatus::Waiting => "Waiting",
            MapStatus::Failed => "Failed",
            MapStatus::Stopped => "Stopped",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct MapNode {
    pub id: String,
    pub kind: MapNodeKind,
    pub label: String,
    pub sub: String,
    /// Column for the layered layout (0 = left).
    pub layer: u8,
    /// Step index when this node first appears.
    pub born: usize,
    pub status: MapStatus,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MapEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub label: String,
    pub meta: String,
    /// Step index when this flow first appears.
    pub born: usize,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct MissionGraph {
    pub nodes: Vec<MapNode>,
    pub edges: Vec<MapEdge>,
    /// Plain summary of each step (step 0 = the Outpost exists).
    pub steps: Vec<String>,
}

impl MissionGraph {
    pub fn end_step(&self) -> usize {
        self.steps.len().saturating_sub(1)
    }
    pub fn node(&self, id: &str) -> Option<&MapNode> {
        self.nodes.iter().find(|n| n.id == id)
    }
    pub fn edge(&self, id: &str) -> Option<&MapEdge> {
        self.edges.iter().find(|e| e.id == id)
    }
    pub fn flow_count(&self) -> usize {
        self.edges.len()
    }
    /// Ids visible at replay step `step`: only items born at or before it,
    /// and only edges whose two endpoints are also visible.
    pub fn view_at(&self, step: usize) -> MissionView {
        let visible = |id: &str| self.node(id).map(|n| n.born <= step).unwrap_or(false);
        MissionView {
            nodes: self.nodes.iter().filter(|n| n.born <= step).map(|n| n.id.clone()).collect(),
            edges: self.edges.iter().filter(|e| e.born <= step && visible(&e.from) && visible(&e.to)).map(|e| e.id.clone()).collect(),
        }
    }
}

/// Visible ids at a replay step.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MissionView {
    pub nodes: Vec<String>,
    pub edges: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapFilter {
    All,
    Drones,
    Tools,
    Bases,
}

impl MapFilter {
    pub const ALL: [MapFilter; 4] = [MapFilter::All, MapFilter::Drones, MapFilter::Tools, MapFilter::Bases];
    pub fn label(self) -> &'static str {
        match self {
            MapFilter::All => "All",
            MapFilter::Drones => "Drones",
            MapFilter::Tools => "Tools",
            MapFilter::Bases => "Bases",
        }
    }
}

/// UI state for the open Mission Map sheet.
#[derive(Debug, Clone, PartialEq)]
pub struct MapUi {
    pub chat_id: String,
    pub step: usize,
    pub end: usize,
    /// True while the map follows the newest step.
    pub live: bool,
    pub playing: bool,
    pub filter: MapFilter,
    pub selected: Option<String>,
    pub last_tick: f64,
}

impl MapUi {
    pub fn new(chat_id: &str, end: usize) -> Self {
        Self { chat_id: chat_id.into(), step: end, end, live: true, playing: false, filter: MapFilter::All, selected: None, last_tick: 0.0 }
    }
}

// ---------------------------------------------------------------------------
// Graph builder
// ---------------------------------------------------------------------------

/// Layer columns, left to right.
const L_INPUT: u8 = 0;
const L_ROVER: u8 = 1;
const L_DRONE: u8 = 2;
const L_TOOL: u8 = 3;
const L_ARTIFACT: u8 = 4;
const L_ANSWER: u8 = 5;

/// Tools shown per kind so the map stays readable. The detail text names the
/// count that was left out so no record is silently claimed as complete.
const MAX_FILE_TOOLS: usize = 2;
const MAX_CHECK_TOOLS: usize = 2;
const MAX_ARTIFACTS: usize = 3;

fn short(s: &str, max: usize) -> String {
    let one = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() <= max {
        return one;
    }
    let cut: String = one.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", cut.trim_end())
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Build the demo graph for an Outpost from its records. Deterministic: same
/// inputs always produce the same nodes, edges and steps.
pub fn build_demo_graph(chat: &Chat, task: Option<&Task>, drones: &[Drone], rover: &Rover, artifacts: &[Artifact]) -> MissionGraph {
    let mut nodes: Vec<MapNode> = Vec::new();
    let mut edges: Vec<MapEdge> = Vec::new();
    // One entry per step; step 0 is the baseline.
    let mut step_lines: Vec<Vec<String>> = vec![vec![format!("Outpost opened: {}.", short(&chat.title, 60))]];
    let mut tick = |note: String| -> usize {
        step_lines.push(vec![note]);
        step_lines.len() - 1
    };

    let task_status = task.map(|t| t.status);
    let task_active = matches!(task_status, Some(TaskStatus::Running) | Some(TaskStatus::Pending));
    let any_drone_active = drones.iter().any(|d| matches!(d.status, DroneStatus::Running | DroneStatus::Waiting));
    let task_failed = task_status == Some(TaskStatus::Failed);

    // Step 1: the request.
    let s = tick("You sent the request.".into());
    nodes.push(MapNode { id: "input".into(), kind: MapNodeKind::User, label: "Your request".into(), sub: short(&chat.title, 32), layer: L_INPUT, born: s, status: MapStatus::Done });

    // Step 2: the Rover picks it up and the built-in Base hosts the work.
    let s = tick(format!("{} took the request on this computer.", rover.name));
    let rover_status = if task_failed {
        MapStatus::Failed
    } else if task_active || any_drone_active {
        MapStatus::Active
    } else {
        MapStatus::Done
    };
    nodes.push(MapNode { id: "rover".into(), kind: MapNodeKind::Rover, label: rover.name.clone(), sub: format!("{} · {}", rover.role, rover.model), layer: L_ROVER, born: s, status: rover_status });
    nodes.push(MapNode { id: "base".into(), kind: MapNodeKind::Base, label: "This computer".into(), sub: "Built-in worker".into(), layer: L_INPUT, born: s, status: MapStatus::Done });
    edges.push(MapEdge { id: "e-asks".into(), from: "input".into(), to: "rover".into(), label: "asks".into(), meta: String::new(), born: s });
    edges.push(MapEdge { id: "e-hosts".into(), from: "base".into(), to: "rover".into(), label: "hosts".into(), meta: String::new(), born: s });

    // Drones: one step each, in record order.
    let mut drone_ids: Vec<String> = Vec::new();
    for d in drones {
        let status = match d.status {
            DroneStatus::Running => MapStatus::Active,
            DroneStatus::Waiting => MapStatus::Waiting,
            DroneStatus::Done => MapStatus::Done,
            DroneStatus::Failed => MapStatus::Failed,
            DroneStatus::Stopped => MapStatus::Stopped,
        };
        let id = format!("drone-{}", d.id);
        let s = tick(format!("{} started {}.", rover.name, d.name));
        let sub = if d.progress.trim().is_empty() { short(&d.brief, 30) } else { short(&d.progress, 30) };
        nodes.push(MapNode { id: id.clone(), kind: MapNodeKind::Drone, label: d.name.clone(), sub, layer: L_DRONE, born: s, status });
        edges.push(MapEdge { id: format!("e-start-{}", d.id), from: "rover".into(), to: id.clone(), label: "starts".into(), meta: d.model.clone(), born: s });
        drone_ids.push(id);
    }

    let mut edit_ids: Vec<String> = Vec::new();
    let mut check_ids: Vec<String> = Vec::new();
    let mut tool_ids: Vec<String> = Vec::new();

    if let Some(t) = task {
        // A pending task needs a go-ahead before tools run.
        if t.status == TaskStatus::Pending {
            let s = tick("Waiting for your approval to start.".into());
            nodes.push(MapNode { id: "approval".into(), kind: MapNodeKind::Approval, label: "Approval".into(), sub: "Waiting for your go-ahead".into(), layer: L_TOOL, born: s, status: MapStatus::Waiting });
            edges.push(MapEdge { id: "e-approval".into(), from: "rover".into(), to: "approval".into(), label: "asks".into(), meta: String::new(), born: s });
        }

        let edit_status = match t.status {
            TaskStatus::Completed | TaskStatus::Running => MapStatus::Done,
            TaskStatus::Failed => MapStatus::Failed,
            TaskStatus::Cancelled => MapStatus::Stopped,
            TaskStatus::Pending | TaskStatus::Paused => MapStatus::Waiting,
        };
        let files_total = t.files.len();
        for (i, f) in t.files.iter().take(MAX_FILE_TOOLS).enumerate() {
            let mut note = format!("Edited {}.", f.path);
            if i + 1 == MAX_FILE_TOOLS && files_total > MAX_FILE_TOOLS {
                note = format!("Edited {}. {} more files changed in the task record.", f.path, files_total - MAX_FILE_TOOLS);
            }
            let s = tick(note);
            let id = format!("tool-edit-{i}");
            let label = format!("Edit {}", file_name(&f.path));
            let sub = format!("+{} −{}", f.added, f.removed);
            nodes.push(MapNode { id: id.clone(), kind: MapNodeKind::Tool, label, sub, layer: L_TOOL, born: s, status: edit_status });
            edges.push(MapEdge { id: format!("e-tool-{i}"), from: "rover".into(), to: id.clone(), label: "uses".into(), meta: f.path.clone(), born: s });
            tool_ids.push(id.clone());
            edit_ids.push(id);
        }

        let checks_total = t.checks.len();
        for (i, c) in t.checks.iter().take(MAX_CHECK_TOOLS).enumerate() {
            let status = match c.status {
                CheckStatus::Passed => MapStatus::Done,
                CheckStatus::Running => MapStatus::Active,
                CheckStatus::Queued => MapStatus::Waiting,
                CheckStatus::Failed => MapStatus::Failed,
                CheckStatus::Skipped => MapStatus::Stopped,
            };
            let mut note = format!("Ran {}: {}.", c.name, c.status.label());
            if i + 1 == MAX_CHECK_TOOLS && checks_total > MAX_CHECK_TOOLS {
                note = format!("Ran {}: {}. {} more checks are in the task record.", c.name, c.status.label(), checks_total - MAX_CHECK_TOOLS);
            }
            let s = tick(note);
            let id = format!("check-{}", c.id);
            let sub = if c.duration_ms > 0 {
                format!("{} · {:.1}s", c.status.label(), c.duration_ms as f64 / 1000.0)
            } else {
                c.status.label().to_string()
            };
            nodes.push(MapNode { id: id.clone(), kind: MapNodeKind::Check, label: c.name.clone(), sub, layer: L_TOOL, born: s, status });
            edges.push(MapEdge { id: format!("e-check-{}", c.id), from: "rover".into(), to: id.clone(), label: "runs".into(), meta: c.command.clone(), born: s });
            tool_ids.push(id.clone());
            check_ids.push(id);
        }
    }

    // Artifacts: written by the last edit (or tool, Drone, or Rover).
    let mut artifact_ids: Vec<String> = Vec::new();
    let artifacts_total = artifacts.len();
    for (i, a) in artifacts.iter().take(MAX_ARTIFACTS).enumerate() {
        let mut note = format!("Artifact ready: {}.", a.title);
        if i + 1 == MAX_ARTIFACTS && artifacts_total > MAX_ARTIFACTS {
            note = format!("Artifact ready: {}. {} more artifacts are in this Outpost.", a.title, artifacts_total - MAX_ARTIFACTS);
        }
        let s = tick(note);
        let id = format!("artifact-{}", a.id);
        let sub = if a.lang.trim().is_empty() { "Artifact".to_string() } else { short(&a.lang, 28) };
        nodes.push(MapNode { id: id.clone(), kind: MapNodeKind::Artifact, label: a.title.clone(), sub, layer: L_ARTIFACT, born: s, status: MapStatus::Done });
        let (from, elabel) = if let Some(prev) = edit_ids.last() {
            (prev.clone(), "writes")
        } else if let Some(prev) = tool_ids.last() {
            (prev.clone(), "writes")
        } else if let Some(prev) = drone_ids.last() {
            (prev.clone(), "produces")
        } else {
            ("rover".to_string(), "writes")
        };
        edges.push(MapEdge { id: format!("e-artifact-{}", a.id), from, to: id.clone(), label: elabel.into(), meta: a.title.clone(), born: s });
        artifact_ids.push(id);
    }

    // The Outpost answer closes the map.
    // A completed task has delivered its final answer, even if a helper Drone is still busy.
    let task_done = task_status == Some(TaskStatus::Completed);
    let answer_status = if task_failed {
        MapStatus::Failed
    } else if task_done {
        MapStatus::Done
    } else if task_active || any_drone_active {
        MapStatus::Active
    } else if task_status == Some(TaskStatus::Cancelled) {
        MapStatus::Stopped
    } else {
        MapStatus::Done
    };
    let answer_sub = if answer_status == MapStatus::Active { "In progress" } else { "Final reply" };
    let s = tick("The Outpost recorded its answer.".into());
    nodes.push(MapNode { id: "answer".into(), kind: MapNodeKind::Answer, label: "Answer".into(), sub: answer_sub.into(), layer: L_ANSWER, born: s, status: answer_status });
    for id in &drone_ids {
        edges.push(MapEdge { id: format!("e-report-{id}"), from: id.clone(), to: "answer".into(), label: "reports".into(), meta: String::new(), born: s });
    }
    for id in &artifact_ids {
        edges.push(MapEdge { id: format!("e-return-{id}"), from: id.clone(), to: "answer".into(), label: "returns".into(), meta: String::new(), born: s });
    }
    if let Some(last_check) = check_ids.last() {
        edges.push(MapEdge { id: "e-verify".into(), from: last_check.clone(), to: "answer".into(), label: "verifies".into(), meta: String::new(), born: s });
    }
    // Plain Outposts (no Drones, tools or artifacts) still connect Rover to answer.
    if drone_ids.is_empty() && artifact_ids.is_empty() && check_ids.is_empty() {
        let from = tool_ids.last().cloned().unwrap_or_else(|| "rover".to_string());
        edges.push(MapEdge { id: "e-return".into(), from, to: "answer".into(), label: "returns".into(), meta: String::new(), born: s });
    }

    let steps: Vec<String> = step_lines.into_iter().map(|v| v.join(" ")).collect();
    MissionGraph { nodes, edges, steps }
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet, VecDeque};

    use super::*;
    use crate::model::*;

    fn fixture_c1() -> (Chat, Task, Vec<Drone>, Rover, Vec<Artifact>) {
        let now = 1_700_000_000i64;
        let chat = demo_chats(now).into_iter().find(|c| c.id == "c1").unwrap();
        let task = demo_tasks(now).into_iter().find(|t| t.id == "t1").unwrap();
        let drones: Vec<Drone> = demo_drones().into_iter().filter(|d| d.chat_id == "c1").collect();
        let rover = demo_rovers().into_iter().find(|r| r.id == "ember").unwrap();
        let artifacts: Vec<Artifact> = demo_artifacts(now).into_iter().filter(|a| a.chat_id == "c1").collect();
        (chat, task, drones, rover, artifacts)
    }

    fn plain_chat() -> Chat {
        demo_chats(1_700_000_000i64).into_iter().find(|c| c.id == "c4").unwrap()
    }

    fn assert_well_formed(g: &MissionGraph) {
        assert!(!g.nodes.is_empty(), "graph has nodes");
        assert!(!g.edges.is_empty(), "graph has edges");
        let end = g.end_step();
        assert!(end >= 1, "graph has replay steps");
        assert_eq!(g.steps.len(), end + 1, "one summary per step, starting at 0");
        let ids: HashSet<&str> = g.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids.len(), g.nodes.len(), "node ids are unique");
        let edge_ids: HashSet<&str> = g.edges.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(edge_ids.len(), g.edges.len(), "edge ids are unique");
        for n in &g.nodes {
            assert!(n.born >= 1 && n.born <= end, "node {} born {} within 1..={}", n.id, n.born, end);
            assert!(!n.label.trim().is_empty(), "node {} has a label", n.id);
        }
        for e in &g.edges {
            assert!(ids.contains(e.from.as_str()), "edge {} from node exists", e.id);
            assert!(ids.contains(e.to.as_str()), "edge {} to node exists", e.id);
            assert!(e.born >= 1 && e.born <= end, "edge {} born {} within 1..={}", e.id, e.born, end);
            let a = g.node(&e.from).unwrap();
            let b = g.node(&e.to).unwrap();
            assert!(a.layer < b.layer, "edge {} goes forward ({} -> {})", e.id, a.layer, b.layer);
        }
        // Kahn's check: the graph is a DAG.
        let mut indeg: HashMap<&str, usize> = g.nodes.iter().map(|n| (n.id.as_str(), 0)).collect();
        let mut out: HashMap<&str, Vec<&str>> = HashMap::new();
        for e in &g.edges {
            *indeg.get_mut(e.to.as_str()).unwrap() += 1;
            out.entry(e.from.as_str()).or_default().push(e.to.as_str());
        }
        let mut q: VecDeque<&str> = indeg.iter().filter(|(_, d)| **d == 0).map(|(id, _)| *id).collect();
        let mut seen = 0usize;
        while let Some(id) = q.pop_front() {
            seen += 1;
            if let Some(nexts) = out.get(id) {
                for n in nexts {
                    let d = indeg.get_mut(n).unwrap();
                    *d -= 1;
                    if *d == 0 {
                        q.push_back(n);
                    }
                }
            }
        }
        assert_eq!(seen, g.nodes.len(), "graph is acyclic");
        // Every step after 0 has a plain summary.
        for (i, s) in g.steps.iter().enumerate() {
            assert!(!s.trim().is_empty(), "step {i} has a summary");
        }
        assert_eq!(g.flow_count(), g.edges.len());
    }

    #[test]
    fn c1_graph_is_rich_and_deterministic() {
        let (chat, task, drones, rover, artifacts) = fixture_c1();
        let a = build_demo_graph(&chat, Some(&task), &drones, &rover, &artifacts);
        let b = build_demo_graph(&chat, Some(&task), &drones, &rover, &artifacts);
        assert_eq!(a, b, "same records give the same graph");
        assert_well_formed(&a);
        for id in ["input", "rover", "base", "drone-d1", "drone-d2", "tool-edit-0", "tool-edit-1", "check-unit", "check-typecheck", "artifact-a1", "artifact-a2", "answer"] {
            assert!(a.node(id).is_some(), "c1 graph has node {id}");
        }
        assert_eq!(a.node("drone-d1").unwrap().status, MapStatus::Done);
        assert_eq!(a.node("drone-d2").unwrap().status, MapStatus::Active);
        assert_eq!(a.node("rover").unwrap().status, MapStatus::Active, "a running Drone keeps the Rover active");
        // The task is completed, so the answer is final even though a helper Drone still runs.
        assert_eq!(a.node("answer").unwrap().status, MapStatus::Done);
        assert_eq!(a.node("check-unit").unwrap().status, MapStatus::Done);
        assert_eq!(a.node("artifact-a1").unwrap().status, MapStatus::Done);
        assert!(a.end_step() >= 8, "c1 replay has a step per stage, got {}", a.end_step());
        // Every node is reachable from the two roots: the request and the Base.
        let mut reach: HashSet<&str> = HashSet::new();
        let mut stack = vec!["input", "base"];
        while let Some(id) = stack.pop() {
            if !reach.insert(id) {
                continue;
            }
            for e in a.edges.iter().filter(|e| e.from == id) {
                stack.push(e.to.as_str());
            }
        }
        for n in &a.nodes {
            assert!(reach.contains(n.id.as_str()), "node {} is reachable from input", n.id);
        }
    }

    #[test]
    fn plain_chat_still_connects_request_to_answer() {
        let chat = plain_chat();
        assert!(chat.task_id.is_none());
        let rover = demo_rovers().into_iter().find(|r| r.id == "ember").unwrap();
        let g = build_demo_graph(&chat, None, &[], &rover, &[]);
        assert_well_formed(&g);
        let ids: Vec<&str> = g.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["input", "rover", "base", "answer"], "no task or Drones means no tool nodes");
        assert!(g.edges.iter().any(|e| e.from == "rover" && e.to == "answer"));
        assert_eq!(g.node("answer").unwrap().status, MapStatus::Done);
        assert_eq!(g.end_step(), 3);
    }

    #[test]
    fn replay_view_reveals_the_graph_step_by_step() {
        let (chat, task, drones, rover, artifacts) = fixture_c1();
        let g = build_demo_graph(&chat, Some(&task), &drones, &rover, &artifacts);
        let end = g.end_step();
        let v0 = g.view_at(0);
        assert!(v0.nodes.is_empty() && v0.edges.is_empty(), "step 0 is the Outpost baseline only");
        let v2 = g.view_at(2);
        assert!(v2.nodes.contains(&"input".to_string()));
        assert!(v2.nodes.contains(&"rover".to_string()));
        assert!(v2.nodes.contains(&"base".to_string()));
        assert!(v2.edges.contains(&"e-asks".to_string()));
        assert!(!v2.nodes.contains(&"drone-d1".to_string()), "Drones appear after the Rover");
        let full = g.view_at(end);
        assert_eq!(full.nodes.len(), g.nodes.len());
        assert_eq!(full.edges.len(), g.edges.len());
        let mut last = 0usize;
        for s in 0..=end {
            let n = g.view_at(s).nodes.len();
            assert!(n >= last, "visible nodes never shrink");
            last = n;
        }
    }

    #[test]
    fn plain_chat_with_artifacts_links_rover_to_artifact() {
        let now = 1_700_000_000i64;
        let chat = demo_chats(now).into_iter().find(|c| c.id == "c2").unwrap();
        let artifacts: Vec<Artifact> = demo_artifacts(now).into_iter().filter(|a| a.chat_id == "c2").collect();
        let rover = demo_rovers().into_iter().find(|r| r.id == "ember").unwrap();
        let g = build_demo_graph(&chat, None, &[], &rover, &artifacts);
        assert_well_formed(&g);
        assert!(g.node("artifact-a3").is_some());
        assert!(g.edges.iter().any(|e| e.from == "rover" && e.to == "artifact-a3"));
        assert!(g.edges.iter().any(|e| e.from == "artifact-a3" && e.to == "answer"));
    }

    #[test]
    fn pending_task_waits_for_approval() {
        let now = 1_700_000_000i64;
        let chat = demo_chats(now).into_iter().find(|c| c.id == "c1").unwrap();
        let task = demo_tasks(now).into_iter().find(|t| t.id == "t3").unwrap();
        assert_eq!(task.status, TaskStatus::Pending);
        let rover = demo_rovers().into_iter().find(|r| r.id == "ember").unwrap();
        let g = build_demo_graph(&chat, Some(&task), &[], &rover, &[]);
        assert_well_formed(&g);
        assert_eq!(g.node("approval").unwrap().status, MapStatus::Waiting);
        assert_eq!(g.node("rover").unwrap().status, MapStatus::Active);
        assert_eq!(g.node("answer").unwrap().status, MapStatus::Active);
        assert!(g.edges.iter().any(|e| e.from == "rover" && e.to == "approval"));
    }

    #[test]
    fn failed_check_and_stopped_drone_have_honest_states() {
        let (chat, mut task, mut drones, rover, artifacts) = fixture_c1();
        task.files.clear();
        task.checks[0].status = CheckStatus::Failed;
        task.checks.truncate(1);
        drones.clear();
        let g = build_demo_graph(&chat, Some(&task), &drones, &rover, &artifacts);
        assert_well_formed(&g);
        assert_eq!(g.node("check-unit").unwrap().status, MapStatus::Failed);
        let mut d = demo_drones().into_iter().find(|d| d.id == "d1").unwrap();
        d.status = DroneStatus::Stopped;
        let g2 = build_demo_graph(&chat, None, &[d], &rover, &[]);
        assert_well_formed(&g2);
        assert_eq!(g2.node("drone-d1").unwrap().status, MapStatus::Stopped);
    }

    #[test]
    fn filters_are_all_distinct_and_complete() {
        let labels: HashSet<&str> = MapFilter::ALL.iter().map(|f| f.label()).collect();
        assert_eq!(labels.len(), MapFilter::ALL.len());
        assert!(MapFilter::ALL.contains(&MapFilter::All));
        assert!(MapFilter::ALL.contains(&MapFilter::Drones));
        assert!(MapFilter::ALL.contains(&MapFilter::Tools));
        assert!(MapFilter::ALL.contains(&MapFilter::Bases));
    }

    /// Synthetic graph with `n` nodes across 7 layers (benchmark input, not demo data).
    fn synthetic_graph(n: usize) -> MissionGraph {
        let mut nodes = Vec::with_capacity(n);
        let mut edges = Vec::with_capacity(n.saturating_sub(1));
        let last_step = 1 + (n / 50) as usize;
        nodes.push(MapNode { id: "n0".into(), kind: MapNodeKind::Rover, label: "Rover".into(), sub: "root".into(), layer: 0, born: 1, status: MapStatus::Done });
        for i in 1..n.saturating_sub(1) {
            nodes.push(MapNode { id: format!("n{i}"), kind: MapNodeKind::Tool, label: format!("Node {i}"), sub: "tool".into(), layer: (i % 5 + 1) as u8, born: 1 + (i / 50) as usize, status: MapStatus::Done });
        }
        nodes.push(MapNode { id: format!("n{}", n - 1), kind: MapNodeKind::Answer, label: "Answer".into(), sub: "end".into(), layer: 6, born: last_step, status: MapStatus::Done });
        for i in 1..n {
            let from = (i - 1) / 3;
            edges.push(MapEdge { id: format!("e{i}"), from: format!("n{from}"), to: format!("n{i}"), label: "flow".into(), meta: String::new(), born: 1 + (i / 50) as usize });
        }
        MissionGraph { steps: (0..=last_step).map(|i| format!("Step {i}")).collect(), nodes, edges }
    }

    #[test]
    fn replay_snapshot_and_500_node_layout_benchmark() {
        let (chat, task, drones, rover, artifacts) = fixture_c1();
        let g = build_demo_graph(&chat, Some(&task), &drones, &rover, &artifacts);
        // Snapshot and replay: each step only adds nodes and flows; the last step is the full graph.
        let mut prev = MissionView::default();
        for step in 0..=g.end_step() {
            let v = g.view_at(step);
            assert!(v.nodes.len() >= prev.nodes.len(), "step {step} never loses nodes");
            assert!(v.edges.len() >= prev.edges.len(), "step {step} never loses flows");
            assert!(v.nodes.iter().all(|id| g.node(id).is_some()));
            assert!(v.edges.iter().all(|id| g.edge(id).is_some()));
            assert_eq!(v, g.view_at(step), "the same step gives the same snapshot");
            prev = v;
        }
        assert_eq!(prev.nodes.len(), g.nodes.len());
        assert_eq!(prev.edges.len(), g.edges.len());
        assert_eq!(g.node("answer").unwrap().born, g.end_step());
        // 500-node synthetic benchmark: deterministic layout, well inside a frame budget.
        let big = synthetic_graph(500);
        assert_eq!(big.nodes.len(), 500);
        let canvas = egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(900.0, 600.0));
        let t0 = std::time::Instant::now();
        let a = crate::views::mission_map::layout_graph(&big, canvas);
        let elapsed = t0.elapsed();
        let b = crate::views::mission_map::layout_graph(&big, canvas);
        assert_eq!(a.len(), 500);
        assert_eq!(a, b, "layout is deterministic");
        assert!(a.values().all(|r| r.width().is_finite() && r.height().is_finite() && r.width() > 0.0));
        // Large graphs are aggregated above 200 nodes (ROADMAP §4), so this measures layout only.
        assert!(elapsed.as_millis() < 100, "layout of 500 nodes took {elapsed:?}");
        eprintln!("500-node synthetic layout: {elapsed:?}");
    }
}
