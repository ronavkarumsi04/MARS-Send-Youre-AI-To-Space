//! Self-update and first-run setup state machines.
//!
//! Both engines are pure state: `tick(dt)` advances time, and every visible
//! state (checking, available, downloading, verifying, ready, installing,
//! done, failed) has explicit transitions. The desktop app renders them; the
//! unit tests drive them without a window.

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Update engine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReleaseInfo {
    pub version: String,
    pub size_mb: f32,
    pub published: String,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum UpdateStage {
    Idle,
    Checking { elapsed: f32 },
    UpToDate { checked_label: String },
    Available { release: ReleaseInfo },
    Downloading { progress: f32, speed_mbps: f32, elapsed: f32, release: ReleaseInfo },
    Verifying { progress: f32, release: ReleaseInfo },
    ReadyToRestart { release: ReleaseInfo },
    Installing { step: usize, step_progress: f32, release: ReleaseInfo },
    Done { version: String },
    Failed { during: &'static str, message: String, detail: String, release: Option<ReleaseInfo> },
}

impl UpdateStage {
    pub fn release(&self) -> Option<&ReleaseInfo> {
        match self {
            UpdateStage::Available { release }
            | UpdateStage::Downloading { release, .. }
            | UpdateStage::Verifying { release, .. }
            | UpdateStage::ReadyToRestart { release }
            | UpdateStage::Installing { release, .. } => Some(release),
            UpdateStage::Failed { release, .. } => release.as_ref(),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct UpdateEngine {
    pub stage: UpdateStage,
    pub latest: ReleaseInfo,
    pub has_update: bool,
    pub current_version: String,
    pub install_steps: Vec<&'static str>,
    /// Test hook: fail during this phase ("download" | "verify" | "install").
    pub fail_in: Option<&'static str>,
    /// Set when the user asked to restart right away after install.
    pub restart_requested: bool,
}

pub const CURRENT_VERSION: &str = "0.4.0";
pub const INSTALL_STEPS: [&str; 5] = [
    "Quiescing the workbench",
    "Replacing the app bundle",
    "Migrating settings",
    "Checking the signature",
    "Finishing up",
];

impl Default for UpdateEngine {
    fn default() -> Self {
        Self {
            stage: UpdateStage::Idle,
            latest: ReleaseInfo {
                version: "0.4.1".into(),
                size_mb: 34.8,
                published: "December 30, 2026".into(),
                notes: vec![
                    "Faster first paint: the sidebar and title bar draw before workbench connect.".into(),
                    "Toasts now pause their timer while hovered or focused.".into(),
                    "Fixed: a stale verdict could still enable Export after a candidate edit.".into(),
                    "New: `⌘K` jumps straight to tasks, chats, artifacts and settings.".into(),
                ],
            },
            has_update: true,
            current_version: CURRENT_VERSION.into(),
            install_steps: INSTALL_STEPS.to_vec(),
            fail_in: None,
            restart_requested: false,
        }
    }
}

impl UpdateEngine {
    pub fn check(&mut self) {
        if matches!(self.stage, UpdateStage::Checking { .. }) {
            return;
        }
        self.stage = UpdateStage::Checking { elapsed: 0.0 };
    }

    pub fn dismiss(&mut self) {
        self.stage = UpdateStage::Idle;
    }

    pub fn begin_download(&mut self) {
        if let UpdateStage::Available { release } = &self.stage {
            self.stage = UpdateStage::Downloading { progress: 0.0, speed_mbps: 6.2, elapsed: 0.0, release: release.clone() };
        }
    }

    pub fn cancel_download(&mut self) {
        if let UpdateStage::Downloading { release, .. } | UpdateStage::Verifying { release, .. } = &self.stage {
            self.stage = UpdateStage::Available { release: release.clone() };
        }
    }

    pub fn begin_install(&mut self) {
        if let UpdateStage::ReadyToRestart { release } = &self.stage {
            self.stage = UpdateStage::Installing { step: 0, step_progress: 0.0, release: release.clone() };
        }
    }

    pub fn restart(&mut self) {
        if let UpdateStage::Installing { release, .. } = &self.stage {
            self.restart_requested = true;
            self.stage = UpdateStage::Done { version: release.version.clone() };
        }
    }

    pub fn retry(&mut self) {
        if let UpdateStage::Failed { release, .. } = &self.stage {
            match release.clone() {
                Some(r) => self.stage = UpdateStage::Available { release: r },
                None => self.stage = UpdateStage::Idle,
            }
        }
    }

    pub fn tick(&mut self, dt: f32) {
        let dt = dt.clamp(0.0, 0.25);
        match &mut self.stage {
            UpdateStage::Checking { elapsed } => {
                *elapsed += dt;
                if *elapsed >= 1.1 {
                    if self.has_update {
                        self.stage = UpdateStage::Available { release: self.latest.clone() };
                    } else {
                        self.stage = UpdateStage::UpToDate { checked_label: "Just now".into() };
                    }
                }
            }
            UpdateStage::Downloading { progress, speed_mbps, elapsed, release } => {
                // Size-proportional transfer at ~6 MB/s with mild ramp-up.
                let base = 5.6 + (*elapsed * 2.0).min(1.6);
                let jitter = 0.25 * ((*elapsed * 7.3).sin());
                *speed_mbps = (base + jitter).max(1.0);
                let seconds_needed = (release.size_mb / *speed_mbps).max(0.8);
                *elapsed += dt;
                *progress = (*progress + dt / seconds_needed).min(1.0);
                if *progress >= 1.0 {
                    if self.fail_in == Some("download") {
                        self.fail_in = None;
                        self.stage = UpdateStage::Failed {
                            during: "download",
                            message: "The download stopped before it finished.".into(),
                            detail: "The update server closed the connection at 71%. Your current installation was not changed.".into(),
                            release: Some(release.clone()),
                        };
                    } else {
                        self.stage = UpdateStage::Verifying { progress: 0.0, release: release.clone() };
                    }
                }
            }
            UpdateStage::Verifying { progress, release } => {
                *progress = (*progress + dt / 0.9).min(1.0);
                if *progress >= 1.0 {
                    if self.fail_in == Some("verify") {
                        self.fail_in = None;
                        self.stage = UpdateStage::Failed {
                            during: "verification",
                            message: "The update signature did not match.".into(),
                            detail: "MARS rejected the download because its SHA-256 digest does not match the signed release manifest. Nothing was installed. This can happen when a proxy changes download bytes.".into(),
                            release: Some(release.clone()),
                        };
                    } else {
                        self.stage = UpdateStage::ReadyToRestart { release: release.clone() };
                    }
                }
            }
            UpdateStage::Installing { step, step_progress, release } => {
                *step_progress += dt / 0.55;
                if *step_progress >= 1.0 {
                    *step_progress = 0.0;
                    *step += 1;
                    if *step >= self.install_steps.len() {
                        if self.fail_in == Some("install") {
                            self.fail_in = None;
                            let rel = release.clone();
                            self.stage = UpdateStage::Failed {
                                during: "installation",
                                message: "The update could not replace the app bundle.".into(),
                                detail: "A file in the app bundle was in use. MARS rolled back to the previous version and kept your settings.".into(),
                                release: Some(rel),
                            };
                        } else {
                            let version = release.version.clone();
                            if self.restart_requested {
                                self.restart_requested = false;
                            }
                            self.stage = UpdateStage::Done { version };
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// Overall progress 0..=1 for the update dialog's top-level indicator.
    pub fn overall_progress(&self) -> f32 {
        match &self.stage {
            UpdateStage::Idle => 0.0,
            UpdateStage::Checking { elapsed } => (elapsed / 1.1).clamp(0.0, 1.0),
            UpdateStage::UpToDate { .. } => 1.0,
            UpdateStage::Available { .. } => 0.0,
            UpdateStage::Downloading { progress, .. } => progress * 0.82,
            UpdateStage::Verifying { progress, .. } => 0.82 + progress * 0.08,
            UpdateStage::ReadyToRestart { .. } => 0.9,
            UpdateStage::Installing { step, step_progress, .. } => 0.9 + 0.1 * ((*step as f32 + *step_progress) / self.install_steps.len() as f32),
            UpdateStage::Done { .. } => 1.0,
            UpdateStage::Failed { .. } => 0.0,
        }
    }
}

// ---------------------------------------------------------------------------
// Setup (install components) engine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum StepState {
    Pending,
    Running { progress: f32 },
    Done { seconds: f32 },
    Failed { message: String },
    Skipped,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupStep {
    pub title: String,
    pub detail: String,
    pub bytes: String,
    pub weight: f32,
    pub state: StepState,
    pub duration: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupOutcome {
    Running,
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupEngine {
    pub steps: Vec<SetupStep>,
    pub outcome: SetupOutcome,
    pub fail_at: Option<usize>,
    pub elapsed: f32,
}

impl Default for SetupEngine {
    fn default() -> Self {
        let mk = |title: &str, detail: &str, bytes: &str, weight: f32, duration: f32| SetupStep {
            title: title.into(),
            detail: detail.into(),
            bytes: bytes.into(),
            weight,
            state: StepState::Pending,
            duration,
        };
        Self {
            steps: vec![
                mk("Workbench runtime", "Bundled Bun 1.4.4 runtime for the local workbench", "68.4 MB", 0.30, 1.5),
                mk("Verification sandbox", "Pinned busybox image · checks run without network", "14.2 MB", 0.34, 2.1),
                mk("Extension catalog", "13 verified entries pinned by SHA-256", "1.1 MB", 0.14, 0.9),
                mk("Project workspace", "Demo project copy and isolated task directories", "412 files", 0.16, 0.8),
                mk("Finish", "Register the desktop entry and write first-run state", "—", 0.06, 0.4),
            ],
            outcome: SetupOutcome::Running,
            fail_at: None,
            elapsed: 0.0,
        }
    }
}

impl SetupEngine {
    pub fn restart(&mut self) {
        let fail = self.fail_at;
        *self = SetupEngine::default();
        self.fail_at = fail;
    }

    pub fn cancel(&mut self) {
        if self.outcome == SetupOutcome::Running {
            self.outcome = SetupOutcome::Cancelled;
        }
    }

    pub fn retry(&mut self) {
        let fail = self.fail_at.take();
        self.restart();
        self.fail_at = fail;
    }

    /// Overall progress 0..=1 weighted by step size.
    pub fn progress(&self) -> f32 {
        let total: f32 = self.steps.iter().map(|s| s.weight).sum();
        let mut done = 0.0;
        for s in &self.steps {
            done += s.weight
                * match &s.state {
                    StepState::Pending => 0.0,
                    StepState::Running { progress } => *progress,
                    StepState::Done { .. } | StepState::Skipped => 1.0,
                    StepState::Failed { .. } => 0.0,
                };
        }
        if total <= 0.0 { 0.0 } else { (done / total).clamp(0.0, 1.0) }
    }

    pub fn tick(&mut self, dt: f32) {
        if self.outcome != SetupOutcome::Running {
            return;
        }
        let mut remaining = dt.clamp(0.0, 0.25);
        self.elapsed += remaining;
        while remaining > 0.0 {
            let Some(idx) = self.steps.iter().position(|s| !matches!(s.state, StepState::Done { .. } | StepState::Skipped)) else {
                self.outcome = SetupOutcome::Done;
                return;
            };
            let step = &mut self.steps[idx];
            if matches!(step.state, StepState::Pending) {
                step.state = StepState::Running { progress: 0.0 };
            }
            if let StepState::Running { progress } = &mut step.state {
                let step_dur = step.duration.max(0.1);
                let needed = (1.0 - *progress) * step_dur;
                let used = remaining.min(needed);
                *progress += used / step_dur;
                remaining -= used;
                if *progress >= 0.999 {
                    if self.fail_at == Some(idx) {
                        let msg = match idx {
                            1 => "Could not download the pinned image. Check the network connection and retry.".to_string(),
                            _ => "This step did not finish. Retry to continue from the failed step.".to_string(),
                        };
                        self.steps[idx].state = StepState::Failed { message: msg };
                        self.outcome = SetupOutcome::Failed;
                        return;
                    }
                    let secs = step.duration;
                    self.steps[idx].state = StepState::Done { seconds: secs };
                } else {
                    break;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn run_until_settled(engine: &mut UpdateEngine, max_steps: usize) -> usize {
        let mut steps = 0;
        let before = engine.stage.clone();
        while steps < max_steps {
            engine.tick(1.0 / 60.0);
            steps += 1;
            if engine.stage != before && !matches!(engine.stage, UpdateStage::Checking { .. } | UpdateStage::Downloading { .. } | UpdateStage::Verifying { .. } | UpdateStage::Installing { .. }) {
                break;
            }
        }
        steps
    }

    #[test]
    fn update_happy_path_reaches_done_via_every_stage() {
        let mut e = UpdateEngine::default();
        assert_eq!(e.stage, UpdateStage::Idle);
        e.check();
        run_until_settled(&mut e, 600);
        assert!(matches!(e.stage, UpdateStage::Available { .. }), "got {:?}", e.stage);
        e.begin_download();
        let steps = run_until_settled(&mut e, 3000);
        assert!(matches!(e.stage, UpdateStage::ReadyToRestart { .. }), "got {:?}", e.stage);
        assert!(steps < 60 * 15, "download should complete in under 15 s of simulated time");
        e.begin_install();
        run_until_settled(&mut e, 3000);
        assert_eq!(e.stage, UpdateStage::Done { version: "0.4.1".into() });
        assert!((e.overall_progress() - 1.0).abs() < 0.01);
    }

    #[test]
    fn update_progress_is_monotonic_while_downloading() {
        let mut e = UpdateEngine::default();
        e.check();
        run_until_settled(&mut e, 600);
        e.begin_download();
        let mut last = 0.0f32;
        for _ in 0..600 {
            e.tick(1.0 / 60.0);
            let p = e.overall_progress();
            assert!(p + 1e-4 >= last, "progress went backwards: {last} -> {p}");
            last = p;
        }
    }

    #[test]
    fn update_no_update_path_reports_up_to_date() {
        let mut e = UpdateEngine::default();
        e.has_update = false;
        e.check();
        run_until_settled(&mut e, 600);
        assert!(matches!(e.stage, UpdateStage::UpToDate { .. }));
    }

    #[test]
    fn update_cancel_returns_to_available_and_keeps_release() {
        let mut e = UpdateEngine::default();
        e.check();
        run_until_settled(&mut e, 600);
        e.begin_download();
        for _ in 0..30 {
            e.tick(1.0 / 60.0);
        }
        assert!(matches!(e.stage, UpdateStage::Downloading { .. }));
        e.cancel_download();
        assert!(matches!(e.stage, UpdateStage::Available { .. }));
    }

    #[test]
    fn update_verification_failure_offers_retry_and_never_installs() {
        let mut e = UpdateEngine::default();
        e.fail_in = Some("verify");
        e.check();
        run_until_settled(&mut e, 600);
        e.begin_download();
        run_until_settled(&mut e, 3000);
        match &e.stage {
            UpdateStage::Failed { during, release, .. } => {
                assert_eq!(*during, "verification");
                assert!(release.is_some());
            }
            other => panic!("expected failure, got {other:?}"),
        }
        e.retry();
        assert!(matches!(e.stage, UpdateStage::Available { .. }));
        // Retry succeeds this time.
        e.begin_download();
        run_until_settled(&mut e, 3000);
        assert!(matches!(e.stage, UpdateStage::ReadyToRestart { .. }));
    }

    #[test]
    fn update_download_failure_reports_stage_and_keeps_release() {
        let mut e = UpdateEngine::default();
        e.fail_in = Some("download");
        e.check();
        run_until_settled(&mut e, 600);
        e.begin_download();
        run_until_settled(&mut e, 3000);
        assert!(matches!(e.stage, UpdateStage::Failed { during: "download", .. }));
    }

    #[test]
    fn install_failure_rolls_back_to_failed_with_release_available() {
        let mut e = UpdateEngine::default();
        e.check();
        run_until_settled(&mut e, 600);
        e.begin_download();
        run_until_settled(&mut e, 3000);
        e.begin_install();
        e.fail_in = Some("install");
        run_until_settled(&mut e, 3000);
        match &e.stage {
            UpdateStage::Failed { during: "installation", detail, .. } => assert!(detail.contains("rolled back")),
            other => panic!("expected install failure, got {other:?}"),
        }
    }

    #[test]
    fn setup_completes_all_steps_with_monotonic_progress() {
        let mut s = SetupEngine::default();
        let mut last = 0.0;
        let mut guard = 0;
        while s.outcome == SetupOutcome::Running && guard < 5000 {
            s.tick(1.0 / 60.0);
            guard += 1;
            let p = s.progress();
            assert!(p + 1e-4 >= last, "setup progress went backwards");
            last = p;
        }
        assert_eq!(s.outcome, SetupOutcome::Done);
        assert!((s.progress() - 1.0).abs() < 1e-4);
        assert!(s.steps.iter().all(|st| matches!(st.state, StepState::Done { .. })));
    }

    #[test]
    fn setup_failure_stops_at_failed_step_and_retry_finishes() {
        let mut s = SetupEngine::default();
        s.fail_at = Some(1);
        let mut guard = 0;
        while s.outcome == SetupOutcome::Running && guard < 5000 {
            s.tick(1.0 / 60.0);
            guard += 1;
        }
        assert_eq!(s.outcome, SetupOutcome::Failed);
        assert!(matches!(s.steps[0].state, StepState::Done { .. }));
        assert!(matches!(s.steps[1].state, StepState::Failed { .. }));
        assert!(matches!(s.steps[2].state, StepState::Pending));
        s.fail_at = None;
        s.retry();
        let mut guard = 0;
        while s.outcome == SetupOutcome::Running && guard < 5000 {
            s.tick(1.0 / 60.0);
            guard += 1;
        }
        assert_eq!(s.outcome, SetupOutcome::Done);
    }

    #[test]
    fn setup_cancel_stops_progress() {
        let mut s = SetupEngine::default();
        for _ in 0..30 {
            s.tick(1.0 / 60.0);
        }
        s.cancel();
        assert_eq!(s.outcome, SetupOutcome::Cancelled);
        let p = s.progress();
        s.tick(0.2);
        assert_eq!(s.progress(), p);
    }
}
