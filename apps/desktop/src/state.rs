//! Application state, actions and the reducer that applies them.
//!
//! UI code emits [`Action`] values; [`AppState::apply`] changes state. This
//! keeps behavior testable without a window (see the tests at the bottom).


use crate::icons::Icon;
use crate::mission::{MapFilter, MapUi};
use crate::model::*;
use crate::theme::ThemePref;
use crate::viewplan::{ViewPlanState, ViewPreset};
use crate::update::{SetupEngine, SetupOutcome, UpdateEngine, UpdateStage, CURRENT_VERSION};

// ---------------------------------------------------------------------------
// Navigation & overlays
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum View {
    Home,
    Chat(String),
    Agent,
    Task(String),
    Artifacts,
    Customize(ExtKind),
    Team(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InspectorTab {
    Overview,
    Changes,
    Checks,
    Evidence,
}

impl InspectorTab {
    pub const ALL: [InspectorTab; 4] = [InspectorTab::Overview, InspectorTab::Changes, InspectorTab::Checks, InspectorTab::Evidence];
    pub fn label(self) -> &'static str {
        match self {
            InspectorTab::Overview => "Overview",
            InspectorTab::Changes => "Changes",
            InspectorTab::Checks => "Checks",
            InspectorTab::Evidence => "Evidence",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum RightPane {
    Artifact { id: String, chat_id: String },
    Inspector { task_id: String, tab: InspectorTab },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArtifactMode {
    Preview,
    Source,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComposerMode {
    Chat,
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effort {
    Low,
    Standard,
    High,
}

impl Effort {
    pub fn label(self) -> &'static str {
        match self {
            Effort::Low => "Quick",
            Effort::Standard => "Standard",
            Effort::High => "Deep thinking",
        }
    }
    pub fn note(self) -> &'static str {
        match self {
            Effort::Low => "Short answers with little waiting.",
            Effort::Standard => "The balanced default.",
            Effort::High => "Longer thinking before the first word.",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsTab {
    General,
    Appearance,
    Models,
    Agent,
    Extensions,
    Notifications,
    Bases,
    Shortcuts,
    Privacy,
    About,
}

impl SettingsTab {
    pub const ALL: [SettingsTab; 10] = [
        SettingsTab::General,
        SettingsTab::Appearance,
        SettingsTab::Models,
        SettingsTab::Agent,
        SettingsTab::Extensions,
        SettingsTab::Notifications,
        SettingsTab::Bases,
        SettingsTab::Shortcuts,
        SettingsTab::Privacy,
        SettingsTab::About,
    ];
    pub fn label(self) -> &'static str {
        match self {
            SettingsTab::General => "General",
            SettingsTab::Appearance => "Appearance",
            SettingsTab::Models => "Models",
            SettingsTab::Agent => "Agent & sandbox",
            SettingsTab::Extensions => "Extensions",
            SettingsTab::Notifications => "Notifications",
            SettingsTab::Bases => "Bases",
            SettingsTab::Shortcuts => "Keyboard",
            SettingsTab::Privacy => "Privacy & data",
            SettingsTab::About => "About & updates",
        }
    }
    pub fn icon(self) -> Icon {
        match self {
            SettingsTab::General => Icon::Settings,
            SettingsTab::Appearance => Icon::Palette,
            SettingsTab::Models => Icon::Sparkles,
            SettingsTab::Agent => Icon::ShieldCheck,
            SettingsTab::Extensions => Icon::Blocks,
            SettingsTab::Notifications => Icon::Bell,
            SettingsTab::Bases => Icon::HardDrive,
            SettingsTab::Shortcuts => Icon::Keyboard,
            SettingsTab::Privacy => Icon::Lock,
            SettingsTab::About => Icon::Info,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Sheet {
    None,
    Onboarding,
    Setup,
    Update,
    Shortcuts,
    About,
    MissionMap,
    Bases,
}

/// Step inside the Bases sheet's "Add a Base" flow.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BasesAdd {
    Choose,
    Computer,
    Colab,
}

// ---------------------------------------------------------------------------
// Menus, dialogs, toasts, palette
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct MenuItem {
    pub label: String,
    pub icon: Option<Icon>,
    pub shortcut: Option<String>,
    pub action: Option<Action>,
    pub danger: bool,
    pub disabled: bool,
    pub checked: Option<bool>,
    pub submenu: Vec<MenuItem>,
    pub desc: Option<String>,
    pub sep_after: bool,
    pub header: bool,
}

impl MenuItem {
    pub fn new(label: &str, action: Action) -> Self {
        Self { label: label.into(), icon: None, shortcut: None, action: Some(action), danger: false, disabled: false, checked: None, submenu: vec![], desc: None, sep_after: false, header: false }
    }
    pub fn icon(icon: Icon, label: &str, action: Action) -> Self {
        Self { icon: Some(icon), ..Self::new(label, action) }
    }
    pub fn danger(label: &str, action: Action) -> Self {
        Self { danger: true, ..Self::new(label, action) }
    }
    pub fn shortcut(mut self, s: &str) -> Self {
        self.shortcut = Some(s.into());
        self
    }
    pub fn desc(mut self, d: &str) -> Self {
        self.desc = Some(d.into());
        self
    }
    pub fn checked(mut self, v: bool) -> Self {
        self.checked = Some(v);
        self
    }
    pub fn disabled(mut self, v: bool) -> Self {
        self.disabled = v;
        self
    }
    pub fn sep(mut self) -> Self {
        self.sep_after = true;
        self
    }
    /// A standalone horizontal separator row.
    pub fn sep_line() -> Self {
        Self { label: String::new(), icon: None, shortcut: None, action: None, danger: false, disabled: true, checked: None, submenu: vec![], desc: None, sep_after: false, header: false }
    }
    pub fn submenu(icon: Icon, label: &str, items: Vec<MenuItem>) -> Self {
        Self { label: label.into(), icon: Some(icon), submenu: items, ..Self::new(label, Action::Noop) }
    }
    pub fn header(label: &str) -> Self {
        Self { header: true, disabled: true, ..Self::new(label, Action::Noop) }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct MenuState {
    pub id: String,
    pub anchor: egui::Pos2,
    pub items: Vec<MenuItem>,
    pub min_width: f32,
    pub focus: Option<usize>,
    pub sub_open: Option<usize>,
    pub opened_at: f64,
    /// When true the menu flips above the anchor if the lower side is short.
    pub above_if_tight: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DialogPurpose {
    RenameChat(String),
    DeleteChat(String),
    DeleteAllChats,
    RemoveExtension(String),
    RenewExtension(String),
    ExportPatch(String),
    EditApiKey,
    RollbackUpdate,
    ResetSettings,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DialogField {
    pub label: String,
    pub value: String,
    pub placeholder: String,
    pub hint: String,
    pub password: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Neutral,
    Brand,
    Danger,
    Warning,
    Success,
    Info,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DialogState {
    pub purpose: DialogPurpose,
    pub icon: Icon,
    pub tone: Tone,
    pub title: String,
    pub body: String,
    pub bullets: Vec<String>,
    pub detail: Option<String>,
    pub field: Option<DialogField>,
    pub confirm_label: String,
    pub cancel_label: String,
    pub danger: bool,
    pub opened_at: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToastKind {
    Info,
    Success,
    Warning,
    Error,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Toast {
    pub id: u64,
    pub kind: ToastKind,
    pub title: String,
    pub body: String,
    pub action: Option<(String, Action)>,
    pub duration: f32,
    pub remaining: f32,
    pub leaving_since: Option<f64>,
    pub created: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PaletteState {
    pub query: String,
    pub selected: usize,
    pub opened_at: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TooltipState {
    pub rect: egui::Rect,
    pub text: String,
    pub shortcut: Option<String>,
    pub since: f64,
    pub id: String,
}

// ---------------------------------------------------------------------------
// Async-ish UI state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum AsyncTest {
    Idle,
    Testing { started: f64 },
    Ok { latency_ms: u32 },
    Err { message: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct StreamRun {
    pub chat_id: String,
    pub msg_id: String,
    pub started: f64,
    pub phase: StreamPhase,
    pub reply: DemoReply,
    pub next_word_at: f64,
    pub word_cursor: usize,
    pub seconds_per_word: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamPhase {
    Thinking,
    Writing,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DemoReply {
    pub thinking: String,
    pub body: String,
    pub after: Vec<Block>,
    pub words: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TaskSim {
    pub task_id: String,
    pub started: f64,
    pub next_step: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OnboardingState {
    pub step: usize,
    pub key_input: String,
    pub key_test: AsyncTest,
    pub skipped_connect: bool,
}

impl Default for OnboardingState {
    fn default() -> Self {
        Self { step: 0, key_input: String::new(), key_test: AsyncTest::Idle, skipped_connect: false }
    }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum SettingChange {
    DetailLevel(crate::model::DetailLevel),
    FontScale(f32),
    UiSound(bool),
    ShowTimestamps(bool),
    FreeFirst(bool),
    StreamReplies(bool),
    DefaultEffort(String),
    ApproveWriteDefault(bool),
    ApproveExecuteDefault(bool),
    CheckSandboxOnLaunch(bool),
    KeepFailedCopies(bool),
    NotifySound(bool),
    HistoryDays(u32),
    SaveDrafts(bool),
    AutoUpdateDownload(bool),
    RoverAdaptView(bool),
    Theme(ThemePref),
    Density(Density),
    ChatWidth(ChatWidth),
    ReduceMotion(bool),
    FocusMode(bool),
    ShowThinking(bool),
    SendOnEnter(bool),
    OpenAtLogin(bool),
    AllowPaid(bool),
    CheckUnit(bool),
    CheckTypecheck(bool),
    CheckLint(bool),
    NotifyTaskFinished(bool),
    NotifyNeedsYou(bool),
    NotifyUpdates(bool),
    UpdateChannel(UpdateChannel),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Noop,
    // navigation
    GoHome,
    GoAgent,
    GoArtifacts,
    GoCustomize(ExtKind),
    GoTeam,
    OpenChat(String),
    OpenTask(String),
    OpenSettings(SettingsTab),
    CloseSettings,
    NewChat,
    NewAgentTask,
    // Rovers, Outposts, Drones, view tools, Mission Map and Bases (Wave 1)
    SetNewOutpostRover(String),
    RoverFitView(String),
    SetViewPreset(String, ViewPreset),
    UndoView(String),
    ResetView(String),
    SetViewAdapt(String, bool),
    StopAllDrones(String),
    OpenMissionMap(String),
    MapStep(usize),
    MapStepBy(i32),
    MapTogglePlay,
    MapSetFilter(MapFilter),
    MapSelect(Option<String>),
    OpenBases,
    BasesSelect(String),
    BasesAddMode(Option<BasesAdd>),
    BasesDemoJoin,
    BasesRevoke(String),
    BasesSetPolicy(String, BasePolicy),
    ToggleSidebar,
    ToggleTheme,
    // sidebar / chat management
    StarChat(String),
    ReorderStarred(String, usize),
    AskRenameChat(String),
    CommitRename(String, String),
    AskDeleteChat(String),
    ConfirmDeleteChat(String),
    UndoDeleteLast,
    DuplicateChat(String),
    OpenChatMenu(String),
    CopyText(String, String),
    RetryMessage(String),
    Feedback(String, String, Feedback),
    UseSuggestion(String),
    SetComposerMode(ComposerMode),
    SetChatModel(String),
    SetEffort(Effort),
    StopStreaming,
    SendComposer,
    MakeTaskFrom(String),
    // artifacts
    OpenArtifact(String, String),
    OpenInspector(String, InspectorTab),
    CloseRightPane,
    SetArtifactMode(ArtifactMode),
    // agent
    SetAgentApproval(ApprovalKind, bool),
    SetAgentCheck(CheckKind, bool),
    SetAgentModel(String),
    ToggleAgentPaidConsent,
    StartAgentFromComposer,
    StartTask(String),
    CancelTask(String),
    ResumeTask(String),
    SendSteer,
    RefreshTask(String),
    SimulateCandidateEdit(String),
    ExportPatch(String),
    ConfirmExport(String),
    ToggleTimelineEvent(String, String),
    ToggleFileCollapsed(String, String),
    ToggleCheckLog(String, String),
    // extensions
    ToggleExtension(String),
    UndoRemoveExtension(String),
    AskRemoveExtension(String),
    AskRenewExtension(String),
    ConfirmRemoveExtension(String),
    ConfirmRenewExtension(String),
    // team
    SetTeamChannel(String),
    SendTeamMessage,
    ToggleReaction(String, usize),
    TogglePinMessage(String, usize),
    // settings
    SetSetting(SettingChange),
    SetLanguage(String),
    SetStartView(String),
    SetDefaultModel(String),
    TestApiKey,
    SaveApiKey,
    ClearApiKey,
    AskEditApiKey,
    ConfirmEditApiKey(String),
    RunSandboxCheck,
    AskResetSettings,
    ConfirmResetSettings,
    AskDeleteAllChats,
    ConfirmDeleteAllChats,
    SendTestNotification,
    ExportData,
    CopyDiagnostics,
    // sheets & dialogs
    OpenShortcuts,
    OpenAbout,
    OpenOnboarding,
    OpenSetup,
    OpenUpdate,
    OpenExport(String),
    OpenRollback,
    OpenCommandPalette,
    CloseOverlay,
    DialogConfirm,
    DialogCancel,
    // update flow
    UpdateCheck,
    UpdateDownload,
    UpdateCancel,
    UpdateInstall,
    UpdateRetry,
    UpdateDismiss,
    UpdateRestart,
    UpdateSimulateFailure,
    DismissCrash,
    // setup flow
    SetupStart,
    SetupCancel,
    SetupRetry,
    SetupSimulateFailure,
    SetupFinish,
    // onboarding
    OnboardNext,
    OnboardBack,
    OnboardSkipConnect,
    OnboardTestKey,
    OnboardFinish,
    // toasts
    DismissToast(u64),
    ToastAction(u64),
    // menus (keyboard)
    MenuHover(usize),
    MenuActivate(usize),
    MenuClose,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalKind {
    Read,
    Write,
    Execute,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckKind {
    Unit,
    Typecheck,
    Lint,
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct DeletedChat {
    pub chat: Chat,
    pub index: usize,
}

pub struct AppState {
    pub settings: Settings,
    pub chats: Vec<Chat>,
    pub artifacts: Vec<Artifact>,
    pub tasks: Vec<Task>,
    pub extensions: Vec<Extension>,
    pub team: Vec<TeamChannel>,
    pub members: Vec<Member>,
    // Wave 1 demo data: Rovers, Drones, view plans, Mission Map and Bases.
    pub rovers: Vec<Rover>,
    pub drones: Vec<Drone>,
    /// Which Rover runs each Outpost (chat id -> rover id).
    pub outpost_rovers: std::collections::HashMap<String, String>,
    /// Rover chosen for the next New Outpost.
    pub new_outpost_rover: String,
    /// Per-Outpost view plans (the host Outpost record owns this in production).
    pub view_plans: std::collections::HashMap<String, ViewPlanState>,
    pub map: Option<MapUi>,
    pub bases: Vec<BaseInfo>,
    pub bases_selected: String,
    pub bases_add: Option<BasesAdd>,
    pub bases_join_at: Option<f64>,
    pub view: View,
    pub right_pane: Option<RightPane>,
    pub right_pane_width: f32,
    pub artifact_mode: ArtifactMode,
    pub composer_mode: ComposerMode,
    pub composer_text: String,
    pub chat_model: String,
    pub effort: Effort,
    pub agent_draft: String,
    pub agent_approvals: Approvals,
    pub agent_model: String,
    pub agent_paid_consent: bool,
    pub agent_unit: bool,
    pub agent_typecheck: bool,
    pub agent_lint: bool,
    pub steer_text: String,
    pub search_query: String,
    pub team_channel: String,
    pub team_draft: String,
    pub team_search: Option<String>,
    pub settings_tab: Option<SettingsTab>,
    pub settings_api_input: String,
    pub settings_api_visible: bool,
    pub api_test: AsyncTest,
    pub sandbox_check: Option<f64>,
    pub sheet: Sheet,
    pub onboarding: OnboardingState,
    pub update: UpdateEngine,
    pub setup: SetupEngine,
    pub palette: Option<PaletteState>,
    pub menu: Option<MenuState>,
    pub dialog: Option<DialogState>,
    pub tooltip: Option<TooltipState>,
    pub toasts: Vec<Toast>,
    pub next_toast_id: u64,
    pub stream: Option<StreamRun>,
    pub task_sims: Vec<TaskSim>,
    pub deleted_stack: Vec<DeletedChat>,
    pub rename_value: Option<(String, String)>,
    pub now: f64,
    pub now_ts: i64,
    pub sidebar_scroll_to: Option<String>,
    pub scroll_pinned: bool,
    pub last_user_scroll_at: f64,
    pub drag_chat: Option<String>,
    pub search_focus_at: Option<f64>,
    pub settings_just_opened_at: Option<f64>,
    pub update_badge_dismissed: bool,
    pub ext_filter_installed_only: bool,
    pub ext_search: String,
    /// True while the pointer rests on the toast stack (timers pause).
    pub pause_toasts: bool,
}

pub const APP_VERSION: &str = CURRENT_VERSION;

impl AppState {
    pub fn new_demo() -> Self {
        let now_ts = now_ts();
        let mut s = Self {
            settings: Settings::default(),
            chats: demo_chats(now_ts),
            artifacts: demo_artifacts(now_ts),
            tasks: demo_tasks(now_ts),
            extensions: demo_extensions(),
            team: demo_team(),
            members: demo_members(),
            rovers: demo_rovers(),
            drones: demo_drones(),
            outpost_rovers: [("c1", "ember"), ("c2", "ember"), ("c3", "scribe"), ("c4", "fixer"), ("c5", "scout"), ("c6", "fixer")].into_iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
            new_outpost_rover: "ember".into(),
            view_plans: std::collections::HashMap::new(),
            map: None,
            bases: demo_bases(),
            bases_selected: "local".into(),
            bases_add: None,
            bases_join_at: None,
            view: View::Home,
            right_pane: None,
            right_pane_width: crate::theme::layout::RIGHT_PANE_W,
            artifact_mode: ArtifactMode::Preview,
            composer_mode: ComposerMode::Chat,
            composer_text: String::new(),
            chat_model: "mars-ember".into(),
            effort: Effort::Standard,
            agent_draft: String::new(),
            agent_approvals: Approvals::all(),
            agent_model: "mars-ember".into(),
            agent_paid_consent: false,
            agent_unit: true,
            agent_typecheck: true,
            agent_lint: false,
            steer_text: String::new(),
            search_query: String::new(),
            team_channel: "ch-general".into(),
            team_draft: String::new(),
            team_search: None,
            settings_tab: None,
            settings_api_input: String::new(),
            settings_api_visible: false,
            api_test: AsyncTest::Idle,
            sandbox_check: None,
            sheet: Sheet::None,
            onboarding: OnboardingState::default(),
            update: UpdateEngine::default(),
            setup: SetupEngine::default(),
            palette: None,
            menu: None,
            dialog: None,
            tooltip: None,
            toasts: Vec::new(),
            next_toast_id: 1,
            stream: None,
            task_sims: Vec::new(),
            deleted_stack: Vec::new(),
            rename_value: None,
            now: 0.0,
            now_ts,
            sidebar_scroll_to: None,
            scroll_pinned: true,
            last_user_scroll_at: -10.0,
            drag_chat: None,
            search_focus_at: None,
            settings_just_opened_at: None,
            update_badge_dismissed: false,
            ext_filter_installed_only: false,
            ext_search: String::new(),
            pause_toasts: false,
        };
        s.settings.project_name = "mars-workbench".into();
        s
    }

    // -- lookups ----------------------------------------------------------

    pub fn chat(&self, id: &str) -> Option<&Chat> {
        self.chats.iter().find(|c| c.id == id)
    }
    pub fn chat_mut(&mut self, id: &str) -> Option<&mut Chat> {
        self.chats.iter_mut().find(|c| c.id == id)
    }

    pub fn rover(&self, id: &str) -> Option<&Rover> {
        self.rovers.iter().find(|r| r.id == id)
    }

    /// The Rover that runs this Outpost. Falls back to Ember, then to the first Rover.
    pub fn rover_for_chat(&self, chat: &Chat) -> Rover {
        let id = self.outpost_rovers.get(&chat.id).map(|s| s.as_str()).unwrap_or("ember");
        self.rover(id).cloned().or_else(|| self.rovers.first().cloned()).unwrap_or_else(|| Rover {
            id: "ember".into(),
            name: "Ember".into(),
            role: "Everyday copilot".into(),
            model: "mars-ember".into(),
            effort: "standard".into(),
            color_idx: 0,
        })
    }

    /// Next free Outpost id. Skips ids still known to Rover or view maps.
    fn next_chat_id(&self) -> String {
        let mut n = self.chats.len() + 1;
        loop {
            let id = format!("c{n}");
            if !self.chats.iter().any(|c| c.id == id) && !self.outpost_rovers.contains_key(&id) && !self.view_plans.contains_key(&id) {
                return id;
            }
            n += 1;
        }
    }

    pub fn drones_for(&self, chat_id: &str) -> Vec<Drone> {
        self.drones.iter().filter(|d| d.chat_id == chat_id).cloned().collect()
    }

    /// The view state for an Outpost. A fresh default until the Outpost saves one.
    pub fn view_state(&self, chat_id: &str) -> ViewPlanState {
        self.view_plans.get(chat_id).cloned().unwrap_or_else(|| ViewPlanState::new(ViewPreset::Chat, self.settings.rover_adapt_view))
    }

    /// Mutable view state. New Outposts start with the user's default switch.
    pub fn view_state_mut(&mut self, chat_id: &str) -> &mut ViewPlanState {
        let sw = self.settings.rover_adapt_view;
        self.view_plans.entry(chat_id.to_string()).or_insert_with(|| ViewPlanState::new(ViewPreset::Chat, sw))
    }

    /// Mission Map graph for an Outpost, built from Outpost records only.
    pub fn mission_graph(&self, chat_id: &str) -> crate::mission::MissionGraph {
        let Some(chat) = self.chat(chat_id) else { return crate::mission::MissionGraph::default(); };
        let task = chat.task_id.as_deref().and_then(|id| self.tasks.iter().find(|t| t.id == id));
        let rover = self.rover_for_chat(chat);
        let drones = self.drones_for(chat_id);
        let artifacts: Vec<Artifact> = self.artifacts.iter().filter(|a| a.chat_id == chat_id).cloned().collect();
        crate::mission::build_demo_graph(chat, task, &drones, &rover, &artifacts)
    }
    pub fn task(&self, id: &str) -> Option<&Task> {
        self.tasks.iter().find(|t| t.id == id)
    }
    pub fn task_mut(&mut self, id: &str) -> Option<&mut Task> {
        self.tasks.iter_mut().find(|t| t.id == id)
    }
    pub fn artifact(&self, id: &str) -> Option<&Artifact> {
        self.artifacts.iter().find(|a| a.id == id)
    }
    pub fn extension(&self, id: &str) -> Option<&Extension> {
        self.extensions.iter().find(|e| e.id == id)
    }
    pub fn channel(&self, id: &str) -> Option<&TeamChannel> {
        self.team.iter().find(|c| c.id == id)
    }
    pub fn channel_mut(&mut self, id: &str) -> Option<&mut TeamChannel> {
        self.team.iter_mut().find(|c| c.id == id)
    }
    pub fn member(&self, id: &str) -> Option<&Member> {
        self.members.iter().find(|m| m.id == id)
    }
    pub fn current_chat_id(&self) -> Option<&str> {
        match &self.view {
            View::Chat(id) => Some(id),
            _ => None,
        }
    }
    pub fn current_task_id(&self) -> Option<&str> {
        match &self.view {
            View::Task(id) => Some(id),
            _ => None,
        }
    }
    pub fn artifacts_for_chat(&self, chat_id: &str) -> Vec<&Artifact> {
        self.artifacts.iter().filter(|a| a.chat_id == chat_id).collect()
    }

    /// True while timers or animations need frequent repaints.
    pub fn is_busy(&self) -> bool {
        let update_busy = matches!(
            self.update.stage,
            crate::update::UpdateStage::Checking { .. }
                | crate::update::UpdateStage::Downloading { .. }
                | crate::update::UpdateStage::Verifying { .. }
                | crate::update::UpdateStage::Installing { .. }
        ) && self.sheet == Sheet::Update;
        let setup_busy = self.setup.outcome == SetupOutcome::Running && self.sheet == Sheet::Setup;
        let toast_anim = self.toasts.iter().any(|t| t.leaving_since.is_some() || (self.now - t.created) < 0.5);
        self.stream.is_some() || !self.task_sims.is_empty() || update_busy || setup_busy || toast_anim || self.sandbox_check.is_some() || matches!(self.api_test, AsyncTest::Testing { .. }) || matches!(self.onboarding.key_test, AsyncTest::Testing { .. })
    }

    pub fn any_modal_open(&self) -> bool {
        self.settings_tab.is_some() || self.dialog.is_some() || self.palette.is_some() || self.sheet != Sheet::None
    }

    pub fn thinking_visible(&self) -> bool {
        self.effort != Effort::Low || self.settings.show_thinking
    }

    // -- toasts -----------------------------------------------------------

    pub fn toast(&mut self, kind: ToastKind, title: &str, body: &str) {
        self.toast_with_action(kind, title, body, None, None);
    }

    pub fn toast_with_action(&mut self, kind: ToastKind, title: &str, body: &str, action: Option<(String, Action)>, duration: Option<f32>) {
        let id = self.next_toast_id;
        self.next_toast_id += 1;
        let default_dur = match kind {
            ToastKind::Error => 9.0,
            ToastKind::Warning => 7.0,
            _ => 4.6,
        };
        // Keep the stack short: the oldest non-pinned toast leaves first.
        while self.toasts.iter().filter(|t| t.leaving_since.is_none()).count() >= 3 {
            if let Some(t) = self.toasts.iter_mut().find(|t| t.leaving_since.is_none()) {
                t.leaving_since = Some(self.now);
            } else {
                break;
            }
        }
        self.toasts.push(Toast {
            id,
            kind,
            title: title.into(),
            body: body.into(),
            action,
            duration: duration.unwrap_or(default_dur),
            remaining: duration.unwrap_or(default_dur),
            leaving_since: None,
            created: self.now,
        });
    }

    // -- menus ------------------------------------------------------------

    pub fn open_menu(&mut self, id: &str, anchor: egui::Pos2, items: Vec<MenuItem>, min_width: f32) {
        self.menu = Some(MenuState { id: id.into(), anchor, items, min_width, focus: None, sub_open: None, opened_at: self.now, above_if_tight: true });
    }

    pub fn close_menu(&mut self) {
        self.menu = None;
    }

    // -- dialogs ----------------------------------------------------------

    pub fn open_dialog(&mut self, dialog: DialogState) {
        self.menu = None;
        self.palette = None;
        self.dialog = Some(dialog);
    }

    pub fn dialog_rename_chat(&mut self, id: &str) {
        let Some(chat) = self.chat(id) else { return };
        let title = chat.title.clone();
        self.open_dialog(DialogState {
            purpose: DialogPurpose::RenameChat(id.to_string()),
            icon: Icon::SquarePen,
            tone: Tone::Neutral,
            title: "Rename Outpost".into(),
            body: "Give this Outpost a short, clear name.".into(),
            bullets: vec![],
            detail: None,
            field: Some(DialogField { label: "Title".into(), value: title, placeholder: "Outpost title".into(), hint: "Shown in the sidebar and search.".into(), password: false, error: None }),
            confirm_label: "Rename".into(),
            cancel_label: "Cancel".into(),
            danger: false,
            opened_at: self.now,
        });
    }

    pub fn dialog_delete_chat(&mut self, id: &str) {
        let Some(chat) = self.chat(id) else { return };
        let title = chat.title.clone();
        let count = chat.messages.len();
        self.open_dialog(DialogState {
            purpose: DialogPurpose::DeleteChat(id.to_string()),
            icon: Icon::Trash2,
            tone: Tone::Danger,
            title: "Delete Outpost?".into(),
            body: format!("“{title}” and its {count} messages will be removed from this computer. You can undo this right after."),
            bullets: vec![],
            detail: None,
            field: None,
            confirm_label: "Delete Outpost".into(),
            cancel_label: "Cancel".into(),
            danger: true,
            opened_at: self.now,
        });
    }

    pub fn dialog_remove_extension(&mut self, id: &str) {
        let Some(ext) = self.extension(id) else { return };
        let name = ext.name.clone();
        let kind = ext.kind;
        let bullets = match kind {
            ExtKind::Mcp => vec!["Live approval is revoked. Later tool calls are denied.".into(), "The registration is removed for this project only.".into(), "The catalog entry stays available to add again.".into()],
            ExtKind::Skill => vec!["Archives the instructions supplied by this item.".into(), "Skills that are shared, customized or pinned stay active.".into(), "Instructions already given to a running task are not undone.".into()],
            ExtKind::Plugin => vec!["Archives skills supplied only by this kit.".into(), "Skills shared with another item stay active.".into(), "You can add the kit again at any time.".into()],
        };
        self.open_dialog(DialogState {
            purpose: DialogPurpose::RemoveExtension(id.to_string()),
            icon: Icon::Trash2,
            tone: Tone::Warning,
            title: format!("Remove {name}?"),
            body: "This applies to the open project. You can add it again from the catalog.".into(),
            bullets,
            detail: None,
            field: None,
            confirm_label: "Remove".into(),
            cancel_label: "Cancel".into(),
            danger: true,
            opened_at: self.now,
        });
    }

    pub fn dialog_export_patch(&mut self, task_id: &str) {
        let Some(task) = self.task(task_id) else { return };
        if !task.can_export() {
            self.toast(ToastKind::Warning, "Export is locked", "Only a completed task with a current passing verdict can be exported.");
            return;
        }
        let path = format!("~/code/mars-workbench/../handoff/{}-r{}.patch", task.id, task.revision);
        let sha = task.patch_sha256.clone();
        let short = if sha.len() >= 12 { format!("{}…{}", &sha[..8], &sha[sha.len() - 4..]) } else { sha.clone() };
        self.open_dialog(DialogState {
            purpose: DialogPurpose::ExportPatch(task_id.to_string()),
            icon: Icon::Download,
            tone: Tone::Brand,
            title: "Export verified patch".into(),
            body: "MARS saves the exact patch bytes and a receipt with the host verdict. It never applies, commits or pushes the change.".into(),
            bullets: vec![
                format!("Patch SHA-256 {short} matches the verified verdict."),
                format!("Verdict bound to revision {} and 2 passed checks.", task.revision),
                "Receipt includes each check outcome, without log tails.".into(),
            ],
            detail: None,
            field: Some(DialogField { label: "Save to".into(), value: path, placeholder: "Destination outside the checkout".into(), hint: "Must be outside the source checkout.".into(), password: false, error: None }),
            confirm_label: "Save patch + receipt".into(),
            cancel_label: "Cancel".into(),
            danger: false,
            opened_at: self.now,
        });
    }

    // -- sending chat messages -------------------------------------------

    pub fn send_composer(&mut self) {
        let text = self.composer_text.trim().to_string();
        if text.is_empty() {
            return;
        }
        if self.composer_mode == ComposerMode::Agent {
            self.start_agent_from_prompt(&text);
            return;
        }
        if self.stream.is_some() {
            self.toast(ToastKind::Info, "Still answering", "Wait for the current reply or press Esc to stop it.");
            return;
        }
        self.composer_text.clear();
        // A new Outpost starts with the chosen Rover's model and effort. An open Outpost keeps its own.
        let is_new_outpost = !matches!(&self.view, View::Chat(id) if self.chat(id).is_some());
        let model = if is_new_outpost {
            let rid = self.new_outpost_rover.clone();
            match self.rover(&rid).cloned() {
                Some(r) => {
                    self.chat_model = r.model.clone();
                    self.effort = match r.effort.as_str() {
                        "low" => Effort::Low,
                        "high" => Effort::High,
                        _ => self.default_effort(),
                    };
                    r.model
                }
                None => {
                    self.effort = self.default_effort();
                    self.chat_model.clone()
                }
            }
        } else {
            self.chat_model.clone()
        };
        let reply = demo_reply(&text, &model, self.effort);
        let now = self.now;
        let ts = now_ts();

        let chat_id = match &self.view {
            View::Chat(id) if self.chat(id).is_some() => id.clone(),
            _ => {
                // Start a new Outpost from the home view.
                let id = self.next_chat_id();
                let title = title_from_prompt(&text);
                self.chats.insert(0, Chat { id: id.clone(), title, starred: false, updated_at: ts, created_at: ts, messages: vec![], task_id: None, model: model.clone(), unread: false });
                self.outpost_rovers.insert(id.clone(), self.new_outpost_rover.clone());
                self.view = View::Chat(id.clone());
                self.right_pane = None;
                id
            }
        };
        let user_msg_id = format!("u{}", ts);
        let asst_msg_id = format!("a{}", ts);
        if let Some(chat) = self.chat_mut(&chat_id) {
            chat.updated_at = ts;
            chat.model = model.clone();
            chat.messages.push(Message { id: user_msg_id, role: Role::User, blocks: vec![Block::Text(text.clone())], created_at: ts, feedback: None, edited: false, streaming: false, thinking_secs: None });
            chat.messages.push(Message {
                id: asst_msg_id.clone(),
                role: Role::Assistant,
                blocks: vec![Block::Thinking(reply.thinking.clone()), Block::Text(String::new())],
                created_at: ts,
                feedback: None,
                edited: false,
                streaming: true,
                thinking_secs: None,
            });
            // Move the chat to the top of Recents.
            if let Some(pos) = self.chats.iter().position(|c| c.id == chat_id) {
                let c = self.chats.remove(pos);
                self.chats.insert(0, c);
            }
        }
        self.scroll_pinned = true;
        self.last_user_scroll_at = -10.0;
        if !self.settings.stream_replies {
            // Streaming is off: show the whole reply at once.
            if let Some(msg) = self.chat_mut(&chat_id).and_then(|chat| chat.messages.iter_mut().find(|m| m.id == asst_msg_id)) {
                msg.streaming = false;
                let mut blocks = vec![Block::Thinking(reply.thinking.clone()), Block::Text(format!("{}\n\n*Demo reply — connect a model in Settings for live answers.*", reply.body))];
                blocks.extend(reply.after.iter().cloned());
                msg.blocks = blocks;
            }
            return;
        }
        self.stream = Some(StreamRun {
            chat_id,
            msg_id: asst_msg_id,
            started: now,
            phase: StreamPhase::Thinking,
            next_word_at: 0.0,
            word_cursor: 0,
            seconds_per_word: 0.018 + if self.effort == Effort::High { 0.012 } else { 0.0 },
            reply: DemoReply { thinking: reply.thinking, body: reply.body, after: reply.after, words: reply.words },
        });
    }

    fn default_effort(&self) -> Effort {
        match self.settings.default_effort.as_str() {
            "low" => Effort::Low,
            "high" => Effort::High,
            _ => Effort::Standard,
        }
    }

    pub fn start_agent_from_prompt(&mut self, text: &str) {
        let checks = self.selected_agent_checks();
        let tier = model_info(&self.agent_model).tier;
        if tier == ModelTier::Paid && !self.agent_paid_consent {
            self.toast(ToastKind::Warning, "Paid model needs consent", "Turn on “Allow paid model for this task” before starting.");
            return;
        }
        let ts = now_ts();
        let id = format!("t{}", self.tasks.len() + 1);
        // New tasks start from the approval defaults chosen in Settings.
        let mut approvals = self.agent_approvals;
        approvals.write = self.settings.approve_write_default;
        approvals.execute = self.settings.approve_execute_default;
        let task = Task {
            id: id.clone(),
            title: title_from_prompt(text),
            request: text.to_string(),
            acceptance: vec![text.to_string()],
            status: TaskStatus::Pending,
            created_at: ts,
            updated_at: ts,
            revision: 1,
            model: self.agent_model.clone(),
            tier,
            paid_consent: self.agent_paid_consent,
            approvals,
            required_checks: checks,
            timeline: vec![TimelineEvent { id: "e1".into(), icon: "message-square".into(), title: "Task created".into(), detail: "Waiting for your approval to start".into(), time: clock_label(ts), status: EventStatus::Pending, expandable: None, expanded: false }],
            checks: vec![],
            files: vec![],
            verdict: VerdictState::Unverified,
            verdict_reason: String::new(),
            patch_sha256: String::new(),
            duration: "—".into(),
            cost_usd: 0.0,
            needs_attention: true,
            exported_path: None,
            workspace: self.settings.project_path.clone(),
            baseline_snapshot: "snap-4c1e8a".into(),
        };
        self.tasks.insert(0, task);
        self.agent_draft.clear();
        self.agent_paid_consent = false;
        self.view = View::Task(id);
        self.right_pane = None;
        self.toast(ToastKind::Info, "Task created", "Review the approvals and choose Start task.");
    }

    pub fn selected_agent_checks(&self) -> Vec<String> {
        let mut v = Vec::new();
        if self.agent_unit { v.push("unit".to_string()); }
        if self.agent_typecheck { v.push("typecheck".to_string()); }
        if self.agent_lint { v.push("lint".to_string()); }
        v
    }

    // -- agent task lifecycle --------------------------------------------

    pub fn start_task(&mut self, id: &str) {
        let now = self.now;
        let ts = now_ts();
        let Some(task) = self.task_mut(id) else { return };
        if task.status == TaskStatus::Running || task.status == TaskStatus::Completed {
            return;
        }
        if task.approvals.count() == 0 {
            self.toast(ToastKind::Warning, "No approvals granted", "Grant at least Read so the agent can inspect the task copy.");
            return;
        }
        if task.required_checks.iter().any(|c| c == "typecheck" || c == "lint") || !task.required_checks.is_empty() {
            if !task.approvals.execute && !task.required_checks.is_empty() {
                self.toast(ToastKind::Warning, "Execute approval needed", "Host checks run in the sandbox. Turn on Execute to run required checks.");
                return;
            }
        }
        task.status = TaskStatus::Running;
        task.revision += 1;
        task.verdict = VerdictState::Unverified;
        task.verdict_reason.clear();
        task.patch_sha256.clear();
        task.updated_at = ts;
        task.needs_attention = false;
        task.exported_path = None;
        task.duration = "0m 01s".into();
        task.timeline.push(TimelineEvent { id: format!("e{}", task.timeline.len() + 1), icon: "play".into(), title: "Task started".into(), detail: format!("Approvals: {} · {} · {}", flag(task.approvals.read, "read"), flag(task.approvals.write, "write"), flag(task.approvals.execute, "execute")), time: clock_label(ts), status: EventStatus::Info, expandable: None, expanded: false });
        task.checks = task
            .required_checks
            .iter()
            .map(|c| CheckRun { id: c.clone(), name: check_label(c).into(), command: check_command(c).into(), status: CheckStatus::Queued, duration_ms: 0, protected: false, log: String::new() })
            .collect();
        self.task_sims.retain(|s| s.task_id != id);
        self.task_sims.push(TaskSim { task_id: id.to_string(), started: now, next_step: 0 });
        self.scroll_pinned = true;
    }

    fn advance_task_sim(&mut self, idx: usize, now: f64) {
        let Some(sim) = self.task_sims.get(idx).cloned() else { return };
        let step_times = [0.7f64, 1.4, 2.0, 2.7, 3.4, 4.0, 4.6, 5.2];
        let mut progressed = false;
        loop {
            let Some(step) = self.task_sims.get(idx).map(|s| s.next_step) else { break };
            if step >= step_times.len() || now - sim.started < step_times[step] {
                break;
            }
            self.apply_task_step(&sim.task_id, step);
            if let Some(s) = self.task_sims.get_mut(idx) {
                s.next_step = step + 1;
            }
            progressed = true;
        }
        let _ = progressed;
        if let Some(s) = self.task_sims.get(idx) {
            if s.next_step >= step_times.len() {
                let done_id = s.task_id.clone();
                self.task_sims.remove(idx);
                self.on_task_finished(&done_id);
            }
        }
    }

    fn apply_task_step(&mut self, task_id: &str, step: usize) {
        let checks = self.task(task_id).map(|t| t.required_checks.clone()).unwrap_or_default();
        let Some(task) = self.task_mut(task_id) else { return };
        let ts = now_ts();
        let t = clock_label(ts);
        let push = |task: &mut Task, icon: &str, title: &str, detail: &str, status: EventStatus| {
            task.timeline.push(TimelineEvent { id: format!("e{}", task.timeline.len() + 1), icon: icon.into(), title: title.into(), detail: detail.into(), time: t.clone(), status, expandable: None, expanded: false });
        };
        match step {
            0 => push(task, "brain", "Thinking", "Reading the request and planning the smallest safe change", EventStatus::Running),
            1 => {
                if let Some(ev) = task.timeline.iter_mut().rev().find(|e| e.title == "Thinking") {
                    ev.status = EventStatus::Success;
                    ev.title = "Thought for 3.8s".into();
                    ev.detail = "Plan: inspect the task copy, make one focused edit, run the required checks.".into();
                }
                push(task, "file-text", "Read project files", "Workspace copy · 6 files inspected", EventStatus::Success);
            }
            2 => push(task, "square-pen", "Edited src/main.ts", "+18 −4", EventStatus::Success),
            3 => {
                if let Some(c) = task.checks.iter_mut().find(|c| c.id == "unit") {
                    c.status = CheckStatus::Running;
                    c.log = "bun test\n\nrunning 8 tests…".into();
                }
                if let Some(c) = task.checks.iter_mut().find(|c| c.id == "typecheck") {
                    c.status = CheckStatus::Running;
                }
                push(task, "flask-conical", "Running host checks", "Sandbox · network disabled", EventStatus::Running);
            }
            4 => {
                if let Some(c) = task.checks.iter_mut().find(|c| c.id == "unit") {
                    c.status = CheckStatus::Passed;
                    c.duration_ms = 2130;
                    c.log = "bun test\n\n✓ parses config (2 ms)\n✓ rejects unknown keys (1 ms)\n✓ applies defaults (1 ms)\n\n 8 pass\n 0 fail\nRan 8 tests across 2 files. [2.13s]".into();
                }
            }
            5 => {
                if let Some(c) = task.checks.iter_mut().find(|c| c.id == "typecheck") {
                    c.status = CheckStatus::Passed;
                    c.duration_ms = 1640;
                    c.log = "tsc --noEmit\n\n0 errors".into();
                }
                if let Some(c) = task.checks.iter_mut().find(|c| c.id == "lint") {
                    c.status = CheckStatus::Passed;
                    c.duration_ms = 480;
                    c.log = "biome check\n\nChecked 42 files. 0 errors, 0 warnings.".into();
                }
            }
            6 => {
                if let Some(ev) = task.timeline.iter_mut().rev().find(|e| e.title == "Running host checks") {
                    ev.status = EventStatus::Success;
                    ev.title = "Host checks passed".into();
                    ev.detail = format!("{} of {} required checks passed", checks.len(), checks.len());
                }
                push(task, "message-square-text", "Summary", "The change is ready for review. The verdict is bound to this revision.", EventStatus::Info);
            }
            7 => {
                task.status = TaskStatus::Completed;
                task.updated_at = ts;
                task.duration = "0m 38s".into();
                if checks.is_empty() {
                    task.verdict = VerdictState::Unverified;
                    task.verdict_reason.clear();
                } else if task.checks.iter().all(|c| c.status == CheckStatus::Passed) {
                    task.verdict = VerdictState::Verified;
                    task.verdict_reason.clear();
                    task.patch_sha256 = "7d1e9a4b2c6f8031a5e7d9b1c3f5a7e9d1b3c5f7a9e1d3b5c7f9a1e3d5b7c9f1".into();
                } else {
                    task.verdict = VerdictState::Failed;
                    task.verdict_reason = "A required check did not pass.".into();
                }
                task.files = if checks.is_empty() { vec![] } else { vec![demo_patch_diff()] };
            }
            _ => {}
        }
    }

    fn on_task_finished(&mut self, task_id: &str) {
        let Some(task) = self.task(task_id) else { return };
        let title = task.title.clone();
        let verified = task.verdict == VerdictState::Verified;
        let failed = task.status == TaskStatus::Failed || task.verdict == VerdictState::Failed;
        if failed {
            self.toast(ToastKind::Error, "Task failed", &format!("“{title}” did not pass its required checks. Open the task to see the log."));
        } else if verified {
            let action = if self.settings.notify_task_finished { Some(("Review changes".to_string(), Action::OpenInspector(task_id.to_string(), InspectorTab::Changes))) } else { None };
            self.toast_with_action(ToastKind::Success, "Task verified", &format!("“{title}” passed every required check. Export is ready."), action, None);
        } else {
            self.toast(ToastKind::Info, "Task finished, unverified", &format!("“{title}” finished without required checks, so there is no verdict."));
        }
    }

    // -- tick -------------------------------------------------------------

    pub fn tick(&mut self, now: f64) {
        let dt = if self.now <= 0.0 { 0.0 } else { (now - self.now).clamp(0.0, 0.25) as f32 };
        self.now = now;

        // Mission Map replay: one step every 0.8 s while playing.
        if self.sheet == Sheet::MissionMap {
            if let Some(m) = self.map.as_mut() {
                if m.playing && now - m.last_tick >= 0.8 {
                    m.last_tick = now;
                    if m.step < m.end {
                        m.step += 1;
                    }
                    m.live = m.step >= m.end;
                    if m.step >= m.end {
                        m.playing = false;
                    }
                }
            }
        }

        // Update & setup engines.
        self.update.tick(dt);
        self.setup.tick(dt);
        if self.setup.outcome == SetupOutcome::Done && !self.settings.sandbox_ready {
            self.settings.sandbox_ready = true;
        }

        // Chat stream.
        let mut clear_stream = false;
        if let Some(run) = &mut self.stream {
            if run.phase == StreamPhase::Thinking && now - run.started >= 0.75 {
                run.phase = StreamPhase::Writing;
                run.next_word_at = now;
                if let Some(chat) = self.chats.iter_mut().find(|c| c.id == run.chat_id) {
                    if let Some(msg) = chat.messages.iter_mut().find(|m| m.id == run.msg_id) {
                        msg.thinking_secs = Some(0.75);
                    }
                }
            }
            if run.phase == StreamPhase::Writing {
                let mut guard = 0;
                while now >= run.next_word_at && run.word_cursor < run.reply.words.len() && guard < 400 {
                    let w = run.reply.words[run.word_cursor].clone();
                    run.word_cursor += 1;
                    run.next_word_at += run.seconds_per_word as f64;
                    guard += 1;
                    if let Some(chat) = self.chats.iter_mut().find(|c| c.id == run.chat_id) {
                        if let Some(msg) = chat.messages.iter_mut().find(|m| m.id == run.msg_id) {
                            if let Some(Block::Text(t)) = msg.blocks.iter_mut().find(|b| matches!(b, Block::Text(_))) {
                                t.push_str(&w);
                            }
                        }
                    }
                }
                if run.word_cursor >= run.reply.words.len() {
                    clear_stream = true;
                }
            }
        }
        if clear_stream {
            self.finish_stream(false);
        }

        // Task simulations (copy indices to keep the borrow simple).
        let mut i = 0;
        while i < self.task_sims.len() {
            let started = self.task_sims[i].started;
            let _ = started;
            let before = self.task_sims.len();
            self.advance_task_sim(i, now);
            if self.task_sims.len() >= before {
                i += 1;
            }
        }

        // Simulated async checks.
        if let Some(started) = self.sandbox_check {
            if now - started >= 1.1 {
                self.sandbox_check = None;
                self.settings.sandbox_ready = true;
                self.toast(ToastKind::Success, "Sandbox is ready", "Docker answers on the local endpoint and the pinned image is present.");
            }
        }
        self.tick_api_test(now);

        // Toasts.
        let mut kept: Vec<Toast> = Vec::with_capacity(self.toasts.len());
        for mut t in self.toasts.drain(..) {
            if let Some(since) = t.leaving_since {
                if now - since >= 0.18 {
                    continue;
                }
            } else {
                if !self.pause_toasts {
                    t.remaining -= dt;
                }
                if t.remaining <= 0.0 {
                    t.leaving_since = Some(now);
                }
            }
            kept.push(t);
        }
        self.toasts = kept;
    }

    pub fn tick_api_test(&mut self, now: f64) {
        let started = match &self.api_test {
            AsyncTest::Testing { started } => Some(*started),
            _ => None,
        };
        if let Some(started) = started {
            if now - started >= 1.35 {
                let key = self.settings_api_input.trim();
                let valid = key.starts_with("sk-or-") && key.len() >= 16;
                if valid {
                    self.api_test = AsyncTest::Ok { latency_ms: 214 };
                } else if key.is_empty() {
                    self.api_test = AsyncTest::Err { message: "Paste a key first. You can create one on the OpenRouter API keys page.".into() };
                } else {
                    self.api_test = AsyncTest::Err { message: "That key was rejected. OpenRouter keys start with sk-or- and are at least 16 characters.".into() };
                }
            }
        }
        // Onboarding key test shares the same rules.
        if let AsyncTest::Testing { started } = self.onboarding.key_test {
            if now - started >= 1.1 {
                let key = self.onboarding.key_input.trim();
                if key.starts_with("sk-or-") && key.len() >= 16 {
                    self.onboarding.key_test = AsyncTest::Ok { latency_ms: 198 };
                } else {
                    self.onboarding.key_test = AsyncTest::Err { message: "That key was rejected. OpenRouter keys start with sk-or-.".into() };
                }
            }
        }
    }

    pub fn finish_stream(&mut self, stopped: bool) {
        let Some(run) = self.stream.take() else { return };
        let viewing = matches!(&self.view, View::Chat(id) if *id == run.chat_id);
        if let Some(chat) = self.chat_mut(&run.chat_id) {
            if let Some(msg) = chat.messages.iter_mut().find(|m| m.id == run.msg_id) {
                msg.streaming = false;
                if let Some(Block::Text(t)) = msg.blocks.iter_mut().find(|b| matches!(b, Block::Text(_))) {
                    if t.trim().is_empty() {
                        *t = if stopped { String::from("_Stopped._") } else { String::new() };
                    }
                    t.push_str("\n\n*Demo reply — connect a model in Settings for live answers.*");
                }
                if stopped {
                    msg.blocks.push(Block::Error { title: "Response stopped".into(), detail: "You stopped this reply. Retry to generate it again.".into() });
                }
                if !stopped {
                    msg.blocks.extend(run.reply.after.iter().cloned());
                }
            }
            chat.updated_at = now_ts();
            if !viewing {
                chat.unread = true;
            }
        }
    }

    pub fn selected_chat_artifact(&self) -> Option<&Artifact> {
        match &self.right_pane {
            Some(RightPane::Artifact { id, .. }) => self.artifact(id),
            _ => None,
        }
    }

    // -- reducer ----------------------------------------------------------

    pub fn apply(&mut self, action: Action) {
        match action {
            Action::Noop | Action::MenuHover(_) => {}
            // ---- Wave 1: Rovers, Drones, view tools, Mission Map, Bases ----
            Action::SetNewOutpostRover(id) => {
                if let Some(r) = self.rover(&id).cloned() {
                    self.new_outpost_rover = r.id.clone();
                    self.chat_model = r.model.clone();
                }
            }
            Action::RoverFitView(chat_id) => {
                let Some(chat) = self.chat(&chat_id).cloned() else { return; };
                let rover = self.rover_for_chat(&chat);
                let task = chat.task_id.as_deref().and_then(|id| self.tasks.iter().find(|t| t.id == id)).cloned();
                let art_ids: Vec<String> = self.artifacts.iter().filter(|a| a.chat_id == chat_id).map(|a| a.id.clone()).collect();
                let sw = self.settings.rover_adapt_view;
                let now = self.now;
                let state = self.view_plans.entry(chat_id.clone()).or_insert_with(|| ViewPlanState::new(ViewPreset::Chat, sw));
                let res = crate::viewplan::apply_demo_fit(state, &chat_id, task.as_ref(), now, &rover.name, &|id| art_ids.iter().any(|x| x == id));
                match res {
                    Ok(()) => self.toast_with_action(ToastKind::Info, &format!("View set by {}", rover.name), &format!("{} fitted this Outpost to the job. Undo any time.", rover.name), Some(("Undo".into(), Action::UndoView(chat_id))), Some(5.0)),
                    Err(msg) => self.toast(ToastKind::Info, "View not changed", &msg),
                }
            }
            Action::SetViewPreset(chat_id, preset) => {
                let now = self.now;
                crate::viewplan::user_set_preset(self.view_state_mut(&chat_id), preset, now);
            }
            Action::UndoView(chat_id) => {
                let now = self.now;
                if crate::viewplan::undo(self.view_state_mut(&chat_id), now, "You") {
                    self.toast(ToastKind::Info, "View change undone", "The Outpost is back to how it was.");
                }
            }
            Action::ResetView(chat_id) => {
                let now = self.now;
                crate::viewplan::reset(self.view_state_mut(&chat_id), now, "You");
            }
            Action::SetViewAdapt(chat_id, on) => {
                self.view_state_mut(&chat_id).switch_on = on;
            }
            Action::StopAllDrones(chat_id) => {
                let mut n = 0usize;
                for d in self.drones.iter_mut().filter(|d| d.chat_id == chat_id && d.status.active()) {
                    d.status = DroneStatus::Stopped;
                    d.progress = "Stopped by you".into();
                    n += 1;
                }
                if n > 0 {
                    self.toast(ToastKind::Info, "Drones stopped", &format!("{n} Drone{} stopped.", if n == 1 { "" } else { "s" }));
                } else if self.drones.iter().any(|d| d.chat_id == chat_id) {
                    self.toast(ToastKind::Info, "No Drones are running", "Nothing to stop.");
                } else {
                    self.toast(ToastKind::Info, "No Drones in this Outpost", "A Rover starts Drones when a job splits into parts.");
                }
            }
            Action::OpenMissionMap(chat_id) => {
                if self.chat(&chat_id).is_some() {
                    let end = self.mission_graph(&chat_id).end_step();
                    self.map = Some(MapUi::new(&chat_id, end));
                    self.sheet = Sheet::MissionMap;
                    self.menu = None;
                    self.palette = None;
                }
            }
            Action::MapStep(step) => {
                if let Some(m) = self.map.as_mut() {
                    m.step = step.min(m.end);
                    m.live = m.step >= m.end;
                    m.playing = false;
                }
            }
            Action::MapStepBy(delta) => {
                if let Some(m) = self.map.as_mut() {
                    let s = (m.step as i32 + delta).clamp(0, m.end as i32) as usize;
                    m.step = s;
                    m.live = s >= m.end;
                    m.playing = false;
                }
            }
            Action::MapTogglePlay => {
                let now = self.now;
                if let Some(m) = self.map.as_mut() {
                    if m.playing {
                        m.playing = false;
                    } else {
                        if m.step >= m.end {
                            m.step = 0;
                            m.live = false;
                        }
                        m.playing = true;
                        m.last_tick = now;
                    }
                }
            }
            Action::MapSetFilter(f) => {
                if let Some(m) = self.map.as_mut() {
                    m.filter = f;
                }
            }
            Action::MapSelect(sel) => {
                if let Some(m) = self.map.as_mut() {
                    m.selected = sel;
                }
            }
            Action::OpenBases => {
                self.menu = None;
                self.palette = None;
                self.settings_tab = None;
                if self.bases_selected.is_empty() || !self.bases.iter().any(|b| b.id == self.bases_selected) {
                    self.bases_selected = self.bases.first().map(|b| b.id.clone()).unwrap_or_default();
                }
                self.sheet = Sheet::Bases;
            }
            Action::BasesSelect(id) => {
                if self.bases.iter().any(|b| b.id == id) {
                    self.bases_selected = id;
                    self.bases_add = None;
                }
            }
            Action::BasesAddMode(mode) => {
                // Each visit to the computer step makes a fresh 15-minute join key.
                self.bases_add = mode;
                self.bases_join_at = if matches!(mode, Some(BasesAdd::Computer)) { Some(self.now) } else { None };
            }
            Action::BasesDemoJoin => {
                let mut name = String::new();
                if let Some(b) = self.bases.iter_mut().find(|b| b.id == "studio") {
                    b.status = BaseStatus::Online;
                    b.detail = "Paired just now · demo".into();
                    b.last_seen = "Just now".into();
                    name = b.name.clone();
                } else {
                    name = "Studio Mac".into();
                    self.bases.push(BaseInfo { id: "studio".into(), name: name.clone(), kind: BaseKind::RemoteComputer, status: BaseStatus::Online, detail: "Paired just now · demo".into(), os: "macOS 15 · arm64".into(), folder: "~/Projects".into(), policy: BasePolicy::FullApprovals, last_seen: "Just now".into(), version: crate::update::CURRENT_VERSION.into() });
                }
                self.bases_selected = "studio".into();
                self.bases_add = None;
                self.bases_join_at = None;
                self.toast(ToastKind::Success, &format!("{name} paired (demo)"), "This demo marks the Base online. No worker connected.");
            }
            Action::BasesRevoke(id) => {
                if id == "local" {
                    self.toast(ToastKind::Info, "This computer", "The computer you are on cannot be revoked.");
                } else if let Some(b) = self.bases.iter_mut().find(|b| b.id == id) {
                    b.status = BaseStatus::NotConnected;
                    b.detail = if b.kind == BaseKind::Colab { "Google account not connected".into() } else { "Access revoked. Pair again to reconnect.".into() };
                    b.last_seen = "Just now".into();
                    let name = b.name.clone();
                    self.toast(ToastKind::Warning, "Base revoked", &format!("{name} can no longer run work until it is paired again."));
                }
            }
            Action::BasesSetPolicy(id, policy) => {
                if let Some(b) = self.bases.iter_mut().find(|b| b.id == id) {
                    b.policy = policy;
                }
            }
            Action::GoHome => {
                self.view = View::Home;
                self.right_pane = None;
            }
            Action::GoAgent => {
                self.view = View::Agent;
                self.right_pane = None;
            }
            Action::GoArtifacts => {
                self.view = View::Artifacts;
                self.right_pane = None;
            }
            Action::GoCustomize(kind) => {
                self.view = View::Customize(kind);
                self.right_pane = None;
            }
            Action::GoTeam => {
                self.view = View::Team(self.team_channel.clone());
                self.right_pane = None;
            }
            Action::OpenChat(id) => {
                if self.chat(&id).is_some() {
                    self.view = View::Chat(id.clone());
                    if let Some(c) = self.chat_mut(&id) {
                        c.unread = false;
                    }
                    if let Some(RightPane::Artifact { chat_id, .. }) = &self.right_pane {
                        if chat_id != &id {
                            self.right_pane = None;
                        }
                    }
                    self.scroll_pinned = true;
                }
            }
            Action::OpenTask(id) => {
                if self.task(&id).is_some() {
                    self.view = View::Task(id);
                    self.scroll_pinned = true;
                    self.right_pane = None;
                }
            }
            Action::OpenSettings(tab) => {
                self.settings_tab = Some(tab);
                self.settings_just_opened_at = Some(self.now);
                self.menu = None;
                self.palette = None;
                self.sheet = Sheet::None;
            }
            Action::CloseSettings => {
                self.settings_tab = None;
                self.api_test = AsyncTest::Idle;
            }
            Action::NewChat => {
                self.view = View::Home;
                self.right_pane = None;
                self.composer_mode = ComposerMode::Chat;
                self.composer_text.clear();
                let rid = self.new_outpost_rover.clone();
                if let Some(r) = self.rover(&rid).cloned() {
                    self.chat_model = r.model.clone();
                    self.effort = match r.effort.as_str() {
                        "low" => Effort::Low,
                        "high" => Effort::High,
                        _ => self.default_effort(),
                    };
                } else {
                    self.effort = self.default_effort();
                }
            }
            Action::NewAgentTask => {
                self.view = View::Agent;
                self.right_pane = None;
                self.agent_approvals.write = self.settings.approve_write_default;
                self.agent_approvals.execute = self.settings.approve_execute_default;
            }
            Action::ToggleSidebar => {
                self.settings.sidebar_open = !self.settings.sidebar_open;
            }
            Action::ToggleTheme => {
                let next = if self.settings.theme == ThemePref::Dark { ThemePref::Light } else { ThemePref::Dark };
                self.settings.theme = next;
            }
            Action::StarChat(id) => {
                if let Some(chat) = self.chat_mut(&id) {
                    chat.starred = !chat.starred;
                    let now_starred = chat.starred;
                    let title = chat.title.clone();
                    if now_starred {
                        self.toast_with_action(ToastKind::Info, "Added to starred", &title, Some(("Undo".into(), Action::StarChat(id))), Some(3.2));
                    } else {
                        self.toast_with_action(ToastKind::Info, "Removed from starred", &title, Some(("Undo".into(), Action::StarChat(id))), Some(3.2));
                    }
                }
            }
            Action::ReorderStarred(id, target) => {
                let Some(from) = self.chats.iter().position(|c| c.id == id) else { return };
                let chat = self.chats.remove(from);
                let mut to = target.min(self.chats.len());
                // Keep starred and unstarred sections apart when possible.
                to = to.min(self.chats.iter().filter(|c| c.starred).count().max(if chat.starred { 1 } else { 0 }));
                self.chats.insert(to, chat);
            }
            Action::AskRenameChat(id) => {
                self.menu = None;
                self.dialog_rename_chat(&id);
            }
            Action::CommitRename(id, title) => {
                let title = title.trim().chars().take(80).collect::<String>();
                if title.is_empty() {
                    return;
                }
                if let Some(chat) = self.chat_mut(&id) {
                    chat.title = title.clone();
                }
                self.rename_value = None;
                self.toast(ToastKind::Success, "Chat renamed", &title);
            }
            Action::AskDeleteChat(id) => {
                self.menu = None;
                self.dialog_delete_chat(&id);
            }
            Action::ConfirmDeleteChat(id) => {
                if let Some(pos) = self.chats.iter().position(|c| c.id == id) {
                    let chat = self.chats.remove(pos);
                    self.deleted_stack.push(DeletedChat { chat, index: pos });
                    let title = self.deleted_stack.last().map(|d| d.chat.title.clone()).unwrap_or_default();
                    if matches!(&self.view, View::Chat(v) if *v == id) {
                        self.view = View::Home;
                    }
                    if matches!(&self.right_pane, Some(RightPane::Artifact { chat_id, .. }) if chat_id == &id) {
                        self.right_pane = None;
                    }
                    self.toast_with_action(ToastKind::Info, "Outpost deleted", &title, Some(("Undo".into(), Action::UndoDeleteLast)), Some(6.0));
                }
            }
            Action::UndoDeleteLast => {
                if let Some(d) = self.deleted_stack.pop() {
                    let idx = d.index.min(self.chats.len());
                    let title = d.chat.title.clone();
                    let id = d.chat.id.clone();
                    self.chats.insert(idx, d.chat);
                    self.view = View::Chat(id);
                    self.toast(ToastKind::Success, "Outpost restored", &title);
                }
            }
            Action::DuplicateChat(id) => {
                if let Some(chat) = self.chat(&id).cloned() {
                    let ts = now_ts();
                    let new_id = self.next_chat_id();
                    let mut copy = chat;
                    copy.id = new_id.clone();
                    copy.title = format!("{} (copy)", copy.title);
                    copy.starred = false;
                    copy.updated_at = ts;
                    copy.created_at = ts;
                    copy.unread = false;
                    self.chats.insert(0, copy);
                    // A copy keeps the same Rover and saved view plan as its source.
                    if let Some(r) = self.outpost_rovers.get(&id).cloned() {
                        self.outpost_rovers.insert(new_id.clone(), r);
                    }
                    if let Some(v) = self.view_plans.get(&id).cloned() {
                        self.view_plans.insert(new_id.clone(), v);
                    }
                    self.view = View::Chat(new_id);
                    self.toast(ToastKind::Success, "Outpost duplicated", "A copy was added to the top of Recents.");
                }
            }
            Action::OpenChatMenu(id) => {
                // Anchor is supplied by the view through state.menu directly; this is a no-op fallback.
                let _ = id;
            }
            Action::CopyText(text, label) => {
                let body = if label.is_empty() { "Copied to the clipboard.".to_string() } else { format!("{label} copied to the clipboard.") };
                self.toast(ToastKind::Success, "Copied", &body);
                let _ = text;
            }
            Action::RetryMessage(msg_id) => {
                let Some(chat_id) = self.current_chat_id().map(|s| s.to_string()) else { return };
                let Some(chat) = self.chat(&chat_id) else { return };
                let Some(pos) = chat.messages.iter().position(|m| m.id == msg_id) else { return };
                if self.stream.is_some() {
                    return;
                }
                // Find the user prompt right before this assistant message.
                let prompt = chat.messages[..pos].iter().rev().find(|m| m.role == Role::User).map(|m| m.text()).unwrap_or_default();
                let reply = demo_reply(&prompt, &chat.model.clone(), self.effort);
                let now = self.now;
                if let Some(chat) = self.chat_mut(&chat_id) {
                    chat.messages.truncate(pos);
                    chat.messages.push(Message {
                        id: msg_id.clone(),
                        role: Role::Assistant,
                        blocks: vec![Block::Thinking(reply.thinking.clone()), Block::Text(String::new())],
                        created_at: now_ts(),
                        feedback: None,
                        edited: false,
                        streaming: true,
                        thinking_secs: None,
                    });
                }
                self.scroll_pinned = true;
                self.stream = Some(StreamRun { chat_id, msg_id, started: now, phase: StreamPhase::Thinking, next_word_at: 0.0, word_cursor: 0, seconds_per_word: 0.018, reply: DemoReply { thinking: reply.thinking, body: reply.body, after: reply.after, words: reply.words } });
            }
            Action::Feedback(chat_id, msg_id, fb) => {
                if let Some(chat) = self.chat_mut(&chat_id) {
                    if let Some(msg) = chat.messages.iter_mut().find(|m| m.id == msg_id) {
                        msg.feedback = if msg.feedback == Some(fb) { None } else { Some(fb) };
                        let on = msg.feedback.is_some();
                        let kind = if fb == Feedback::Up { "Thanks for the feedback" } else { "Feedback recorded" };
                        if on {
                            self.toast(ToastKind::Info, kind, "It is stored with this chat on your computer.");
                        }
                    }
                }
            }
            Action::UseSuggestion(text) => {
                self.composer_text = text;
                self.composer_mode = ComposerMode::Chat;
                if !matches!(self.view, View::Home | View::Chat(_)) {
                    self.view = View::Home;
                }
            }
            Action::SetComposerMode(m) => {
                self.composer_mode = m;
            }
            Action::SetChatModel(id) => {
                self.chat_model = id;
                self.menu = None;
            }
            Action::SetEffort(e) => {
                self.effort = e;
                self.menu = None;
            }
            Action::StopStreaming => {
                self.finish_stream(true);
                self.toast(ToastKind::Info, "Response stopped", "Nothing else was sent.");
            }
            Action::SendComposer => self.send_composer(),
            Action::MakeTaskFrom(text) => {
                self.agent_draft = text;
                self.view = View::Agent;
                self.right_pane = None;
                self.toast(ToastKind::Info, "Copied to the task composer", "Nothing runs until you choose Start task.");
            }
            Action::OpenArtifact(id, chat_id) => {
                self.right_pane = Some(RightPane::Artifact { id: id.clone(), chat_id });
                self.artifact_mode = ArtifactMode::Preview;
                if let Some(a) = self.artifact(&id) {
                    self.artifact_mode = match a.kind {
                        ArtifactKind::Markdown | ArtifactKind::Json => ArtifactMode::Preview,
                        _ => ArtifactMode::Source,
                    };
                }
            }
            Action::OpenInspector(task_id, tab) => {
                self.right_pane = Some(RightPane::Inspector { task_id, tab });
            }
            Action::CloseRightPane => {
                self.right_pane = None;
            }
            Action::SetArtifactMode(m) => self.artifact_mode = m,
            Action::SetAgentApproval(kind, v) => match kind {
                ApprovalKind::Read => self.agent_approvals.read = v,
                ApprovalKind::Write => self.agent_approvals.write = v,
                ApprovalKind::Execute => self.agent_approvals.execute = v,
            },
            Action::SetAgentCheck(kind, v) => match kind {
                CheckKind::Unit => self.agent_unit = v,
                CheckKind::Typecheck => self.agent_typecheck = v,
                CheckKind::Lint => self.agent_lint = v,
            },
            Action::SetAgentModel(id) => {
                self.agent_model = id;
                self.menu = None;
            }
            Action::ToggleAgentPaidConsent => self.agent_paid_consent = !self.agent_paid_consent,
            Action::StartAgentFromComposer => {
                let text = self.agent_draft.trim().to_string();
                if text.is_empty() {
                    self.toast(ToastKind::Info, "Describe the work first", "Write what the agent should change, then start the task.");
                    return;
                }
                self.start_agent_from_prompt(&text);
            }
            Action::StartTask(id) => {
                // Copy the composer's approvals onto a freshly created pending task.
                if let Some(task) = self.task(&id) {
                    if task.status == TaskStatus::Pending && task.timeline.len() == 1 && task.revision == 1 {
                        let a = self.agent_approvals;
                        if let Some(t) = self.task_mut(&id) {
                            t.approvals = a;
                        }
                    }
                }
                self.start_task(&id);
            }
            Action::CancelTask(id) => {
                let ts = now_ts();
                let mut title = String::new();
                if let Some(task) = self.task_mut(&id) {
                    title = task.title.clone();
                    task.status = TaskStatus::Cancelled;
                    task.needs_attention = false;
                    task.updated_at = ts;
                    for c in task.checks.iter_mut() {
                        if matches!(c.status, CheckStatus::Running | CheckStatus::Queued) {
                            c.status = CheckStatus::Skipped;
                        }
                    }
                    task.timeline.push(TimelineEvent { id: format!("e{}", task.timeline.len() + 1), icon: "circle-stop".into(), title: "Task cancelled".into(), detail: "Stopped by you. The task copy is kept for review.".into(), time: clock_label(ts), status: EventStatus::Info, expandable: None, expanded: false });
                }
                self.task_sims.retain(|s| s.task_id != id);
                self.toast(ToastKind::Info, "Task cancelled", &title);
            }
            Action::ResumeTask(id) => {
                self.start_task(&id);
            }
            Action::SendSteer => {
                let text = self.steer_text.trim().to_string();
                if text.is_empty() {
                    return;
                }
                self.steer_text.clear();
                let Some(id) = self.current_task_id().map(|s| s.to_string()) else { return };
                let ts = now_ts();
                let mut running = false;
                if let Some(task) = self.task_mut(&id) {
                    running = task.status == TaskStatus::Running;
                    task.timeline.push(TimelineEvent { id: format!("e{}", task.timeline.len() + 1), icon: "corner-down-left".into(), title: "You steered the agent".into(), detail: text.clone(), time: clock_label(ts), status: EventStatus::Info, expandable: None, expanded: false });
                }
                if running {
                    self.toast(ToastKind::Success, "Instruction sent", "The agent will apply it on its next step.");
                } else {
                    self.toast(ToastKind::Info, "Saved as a note", "Steering applies while a task is running. Start the task to send it.");
                }
            }
            Action::RefreshTask(id) => {
                if let Some(task) = self.task_mut(&id) {
                    task.updated_at = now_ts();
                }
                self.toast(ToastKind::Info, "Task refreshed", "Status, checks and the verdict were re-read from the workbench.");
            }
            Action::SimulateCandidateEdit(id) => {
                let mut stale = false;
                if let Some(task) = self.task_mut(&id) {
                    let was_verified = task.verdict == VerdictState::Verified;
                    task.record_candidate_edit();
                    stale = was_verified;
                }
                if stale {
                    self.toast(ToastKind::Warning, "Verdict is now stale", "The candidate changed after checks ran. Export is locked until checks rerun.");
                }
            }
            Action::OpenExport(id) => {
                self.menu = None;
                self.dialog_export_patch(&id);
            }
            Action::ExportPatch(id) => self.dialog_export_patch(&id),
            Action::ConfirmExport(id) => {
                let dest = self.dialog.as_ref().and_then(|d| d.field.as_ref()).map(|f| f.value.trim().to_string()).unwrap_or_default();
                let inside_checkout = dest.contains("mars-workbench/") && !dest.contains("..");
                if dest.is_empty() || inside_checkout {
                    if let Some(d) = self.dialog.as_mut() {
                        if let Some(f) = d.field.as_mut() {
                            f.error = Some(if dest.is_empty() { "Choose a destination file.".into() } else { "Choose a folder outside the source checkout.".into() });
                        }
                    }
                    return;
                }
                if let Some(task) = self.task_mut(&id) {
                    task.exported_path = Some(dest.clone());
                }
                self.open_dialog(DialogState {
                    purpose: DialogPurpose::ExportPatch(format!("done:{id}")),
                    icon: Icon::PackageCheck,
                    tone: Tone::Success,
                    title: "Verified patch saved".into(),
                    body: "The patch and its receipt are on disk. MARS did not apply, commit or push anything.".into(),
                    bullets: vec![format!("Patch: {dest}"), "Receipt: check-receipt.json (same folder)".into(), "Next: git apply --check <patch> in your checkout.".into()],
                    detail: None,
                    field: None,
                    confirm_label: "Done".into(),
                    cancel_label: "Close".into(),
                    danger: false,
                    opened_at: self.now,
                });
            }
            Action::ToggleTimelineEvent(task_id, ev_id) => {
                if let Some(e) = self.task_mut(&task_id).and_then(|t| t.timeline.iter_mut().find(|e| e.id == ev_id)) {
                    e.expanded = !e.expanded;
                }
            }
            Action::ToggleFileCollapsed(task_id, path) => {
                if let Some(f) = self.task_mut(&task_id).and_then(|t| t.files.iter_mut().find(|f| f.path == path)) {
                    f.collapsed = !f.collapsed;
                }
            }
            Action::ToggleCheckLog(task_id, check_id) => {
                // Reuse an expanded marker by toggling whether the log is open in the inspector.
                if let Some(t) = self.task_mut(&task_id) {
                    if let Some(e) = t.timeline.iter_mut().find(|e| e.title == "Host checks passed" || e.title == "Running host checks") {
                        e.expanded = !e.expanded;
                    }
                    let _ = check_id;
                }
            }
            Action::ToggleExtension(id) => {
                let Some(ext) = self.extension(&id).cloned() else { return };
                if ext.installed {
                    self.dialog_remove_extension(&id);
                } else if ext.expired {
                    self.confirm_renew(&id);
                } else {
                    if let Some(e) = self.extensions.iter_mut().find(|e| e.id == id) {
                        e.installed = true;
                        e.expired = false;
                    }
                    self.toast_with_action(ToastKind::Success, &format!("{} added", ext.name), &format!("{} is now available to new agent tasks in this project.", ext.kind.label()), Some(("Remove".into(), Action::AskRemoveExtension(id))), None);
                }
            }
            Action::AskRemoveExtension(id) => {
                self.menu = None;
                self.dialog_remove_extension(&id);
            }
            Action::AskRenewExtension(id) => {
                self.menu = None;
                self.confirm_renew(&id);
            }
            Action::ConfirmRenewExtension(id) => {
                if let Some(ext) = self.extensions.iter_mut().find(|e| e.id == id) {
                    ext.installed = true;
                    ext.expired = false;
                    let name = ext.name.clone();
                    self.toast(ToastKind::Success, &format!("{name} renewed"), "The project grant is valid for 30 more days.");
                }
            }
            Action::ConfirmRemoveExtension(id) => {
                if let Some(ext) = self.extensions.iter_mut().find(|e| e.id == id) {
                    ext.installed = false;
                    let name = ext.name.clone();
                    self.toast_with_action(ToastKind::Info, &format!("{name} removed"), "It stays in the catalog and can be added again.", Some(("Undo".into(), Action::UndoRemoveExtension(id))), Some(5.0));
                }
            }
            Action::UndoRemoveExtension(id) => {
                if let Some(ext) = self.extensions.iter_mut().find(|e| e.id == id) {
                    ext.installed = true;
                }
            }
            Action::SetTeamChannel(id) => {
                self.team_channel = id.clone();
                if let Some(c) = self.channel_mut(&id) {
                    c.unread = 0;
                }
                self.view = View::Team(id);
            }
            Action::SendTeamMessage => {
                let text = self.team_draft.trim().to_string();
                if text.is_empty() {
                    return;
                }
                self.team_draft.clear();
                let ch_id = self.team_channel.clone();
                if let Some(c) = self.channel_mut(&ch_id) {
                    let n = c.messages.len() + 1;
                    c.messages.push(TeamMessage { id: format!("m{n}-{}", now_ts()), author_id: "u-ronav".into(), text: text.clone(), time: "Now".into(), reactions: vec![], pinned: false, is_mine: true });
                }
            }
            Action::ToggleReaction(ch_id, msg_idx) => {
                if let Some(msg) = self.channel_mut(&ch_id).and_then(|c| c.messages.get_mut(msg_idx)) {
                    if let Some(r) = msg.reactions.iter_mut().find(|r| r.emoji == "👍") {
                        r.mine = !r.mine;
                        r.count = if r.mine { r.count + 1 } else { r.count.saturating_sub(1) };
                    } else {
                        msg.reactions.push(Reaction { emoji: "👍".into(), count: 1, mine: true });
                    }
                }
            }
            Action::TogglePinMessage(ch_id, msg_idx) => {
                if let Some(msg) = self.channel_mut(&ch_id).and_then(|c| c.messages.get_mut(msg_idx)) {
                    msg.pinned = !msg.pinned;
                    let pinned = msg.pinned;
                    self.toast(ToastKind::Info, if pinned { "Message pinned" } else { "Message unpinned" }, "Pins are visible to everyone in this channel.");
                }
            }
            Action::SetSetting(change) => self.apply_setting(change),
            Action::SetLanguage(lang) => {
                self.settings.language = lang;
                self.menu = None;
            }
            Action::SetStartView(v) => {
                self.settings.start_view = v;
                self.menu = None;
            }
            Action::SetDefaultModel(id) => {
                self.settings.default_model = id.clone();
                self.chat_model = id;
                self.menu = None;
            }
            Action::TestApiKey => {
                self.api_test = AsyncTest::Testing { started: self.now };
            }
            Action::SaveApiKey => {
                let key = self.settings_api_input.trim().to_string();
                if key.starts_with("sk-or-") && key.len() >= 16 {
                    self.settings.api_key_saved = true;
                    self.settings.api_key_last4 = key[key.len() - 4..].to_string();
                    self.settings_api_input.clear();
                    self.api_test = AsyncTest::Idle;
                    self.toast(ToastKind::Success, "API key saved", "Stored encrypted in the OS keychain. Live requests are not sent in demo mode.");
                } else {
                    self.api_test = AsyncTest::Err { message: "Enter a valid OpenRouter key first. Keys start with sk-or-.".into() };
                }
            }
            Action::ClearApiKey => {
                self.settings.api_key_saved = false;
                self.settings.api_key_last4.clear();
                self.api_test = AsyncTest::Idle;
                self.toast(ToastKind::Info, "API key removed", "MARS will use the free demo route until you add a key again.");
            }
            Action::AskEditApiKey => {
                self.open_dialog(DialogState {
                    purpose: DialogPurpose::EditApiKey,
                    icon: Icon::KeyRound,
                    tone: Tone::Neutral,
                    title: "Replace API key".into(),
                    body: "Paste a new OpenRouter key. The old key is replaced only after the new one is saved.".into(),
                    bullets: vec![],
                    detail: None,
                    field: Some(DialogField { label: "OpenRouter API key".into(), value: String::new(), placeholder: "sk-or-v1-…".into(), hint: "Stored encrypted in the OS keychain when available.".into(), password: true, error: None }),
                    confirm_label: "Save key".into(),
                    cancel_label: "Cancel".into(),
                    danger: false,
                    opened_at: self.now,
                });
            }
            Action::ConfirmEditApiKey(key) => {
                let key = key.trim();
                if key.starts_with("sk-or-") && key.len() >= 16 {
                    self.settings.api_key_saved = true;
                    self.settings.api_key_last4 = key[key.len() - 4..].to_string();
                    self.dialog = None;
                    self.toast(ToastKind::Success, "API key replaced", "The new key is stored encrypted.");
                } else if let Some(d) = self.dialog.as_mut() {
                    if let Some(f) = d.field.as_mut() {
                        f.error = Some("OpenRouter keys start with sk-or- and are at least 16 characters.".into());
                    }
                }
            }
            Action::RunSandboxCheck => {
                self.sandbox_check = Some(self.now);
            }
            Action::AskResetSettings => {
                self.menu = None;
                self.open_dialog(DialogState { purpose: DialogPurpose::ResetSettings, icon: Icon::RotateCcw, tone: Tone::Warning, title: "Reset settings?".into(), body: "Appearance, model, notification and agent preferences return to their defaults. Chats and tasks are kept.".into(), bullets: vec![], detail: None, field: None, confirm_label: "Reset settings".into(), cancel_label: "Cancel".into(), danger: true, opened_at: self.now });
            }
            Action::ConfirmResetSettings => {
                let keep = (self.settings.user_name.clone(), self.settings.user_email.clone(), self.settings.onboarding_done, self.settings.project_name.clone(), self.settings.project_path.clone());
                self.settings = Settings { user_name: keep.0, user_email: keep.1, onboarding_done: keep.2, project_name: keep.3, project_path: keep.4, ..Settings::default() };
                self.toast(ToastKind::Success, "Settings reset", "Everything is back to the defaults.");
            }
            Action::AskDeleteAllChats => {
                self.menu = None;
                self.open_dialog(DialogState { purpose: DialogPurpose::DeleteAllChats, icon: Icon::Trash2, tone: Tone::Danger, title: "Delete all Outposts?".into(), body: format!("All {} Outposts and their messages will be removed from this computer. Agent tasks and artifacts are kept.", self.chats.len()), bullets: vec!["This clears local Outpost history only.".into(), "Data you exported to disk is not touched.".into()], detail: None, field: None, confirm_label: "Delete all Outposts".into(), cancel_label: "Cancel".into(), danger: true, opened_at: self.now });
            }
            Action::ConfirmDeleteAllChats => {
                let n = self.chats.len();
                self.chats.clear();
                self.view = View::Home;
                self.right_pane = None;
                self.toast(ToastKind::Success, "Outpost history cleared", &format!("{n} Outposts were removed from this computer."));
            }
            Action::SendTestNotification => {
                self.toast_with_action(ToastKind::Success, "Task verified", "“Fix quoted-newline CSV parser bug” passed every required check.", Some(("Review changes".into(), Action::OpenInspector("t1".into(), InspectorTab::Changes))), None);
            }
            Action::ExportData => {
                self.toast(ToastKind::Success, "Export prepared", "chats.json and settings.json were written to ~/mars-export/.");
            }
            Action::CopyDiagnostics => {
                self.toast(ToastKind::Success, "Diagnostics copied", "Version, platform, routes and feature flags — no prompts, keys or file contents.");
            }
            Action::OpenShortcuts => {
                self.menu = None;
                self.palette = None;
                self.sheet = Sheet::Shortcuts;
            }
            Action::OpenAbout => {
                self.menu = None;
                self.sheet = Sheet::About;
            }
            Action::OpenOnboarding => {
                self.onboarding = OnboardingState::default();
                self.sheet = Sheet::Onboarding;
                self.settings.onboarding_done = false;
            }
            Action::OpenSetup => {
                self.menu = None;
                self.sheet = Sheet::Setup;
                if self.setup.outcome != SetupOutcome::Running || self.setup.progress() == 0.0 {
                    self.setup = SetupEngine::default();
                }
            }
            Action::OpenUpdate => {
                self.menu = None;
                self.settings_tab = None;
                self.sheet = Sheet::Update;
                if self.update.stage == UpdateStage::Idle {
                    self.update.check();
                }
            }
            Action::OpenRollback => {
                self.menu = None;
                self.open_dialog(DialogState { purpose: DialogPurpose::RollbackUpdate, icon: Icon::RotateCcw, tone: Tone::Warning, title: "Roll back to 0.4.0?".into(), body: "MARS will restore the previous app bundle on the next launch. Your chats, tasks and settings stay as they are.".into(), bullets: vec!["Binaries only: user data is not reverted.".into(), "You can update again at any time.".into()], detail: None, field: None, confirm_label: "Roll back".into(), cancel_label: "Cancel".into(), danger: false, opened_at: self.now });
            }
            Action::OpenCommandPalette => {
                if self.palette.is_some() {
                    self.palette = None;
                } else {
                    self.menu = None;
                    self.sheet = Sheet::None;
                    self.palette = Some(PaletteState { query: String::new(), selected: 0, opened_at: self.now });
                }
            }
            Action::CloseOverlay => {
                if self.dialog.is_some() {
                    self.dialog = None;
                } else if self.palette.is_some() {
                    self.palette = None;
                } else if self.menu.is_some() {
                    self.menu = None;
                } else if self.settings_tab.is_some() {
                    self.settings_tab = None;
                } else if self.sheet != Sheet::None {
                    match self.sheet {
                        Sheet::Onboarding => {
                            // Esc on onboarding skips to demo mode instead of trapping the user.
                            self.settings.onboarding_done = true;
                            self.sheet = Sheet::None;
                        }
                        Sheet::Update if matches!(self.update.stage, UpdateStage::Downloading { .. } | UpdateStage::Checking { .. }) => {
                            self.update.cancel_download();
                            self.sheet = Sheet::None;
                        }
                        Sheet::MissionMap => {
                            self.map = None;
                            self.sheet = Sheet::None;
                        }
                        Sheet::Bases => {
                            self.bases_add = None;
                            self.bases_join_at = None;
                            self.sheet = Sheet::None;
                        }
                        _ => self.sheet = Sheet::None,
                    }
                } else if self.right_pane.is_some() && matches!(self.view, View::Task(_)) {
                    self.right_pane = None;
                } else if self.stream.is_some() {
                    self.finish_stream(true);
                } else if self.composer_text.is_empty() {
                    // nothing to close
                }
            }
            Action::DialogCancel => {
                self.dialog = None;
                self.update_badge_dismissed = false;
            }
            Action::DialogConfirm => self.apply_dialog_confirm(),
            Action::UpdateCheck => {
                self.update.fail_in = None;
                self.update.check();
            }
            Action::UpdateDownload => self.update.begin_download(),
            Action::UpdateCancel => self.update.cancel_download(),
            Action::UpdateInstall => self.update.begin_install(),
            Action::UpdateRetry => self.update.retry(),
            Action::UpdateDismiss => {
                self.update.dismiss();
                self.sheet = Sheet::None;
            }
            Action::UpdateRestart => {
                if matches!(self.update.stage, UpdateStage::Done { .. }) {
                    self.update.restart_requested = true;
                }
            }
            Action::UpdateSimulateFailure => {
                self.update.fail_in = Some("verify");
            }
            Action::DismissCrash => {
                self.settings.crash_test = false;
                self.toast(ToastKind::Success, "Session restored", "MARS restarted from the last saved state. Nothing was lost.");
            }
            Action::SetupStart => {
                self.setup.outcome = SetupOutcome::Running;
            }
            Action::SetupCancel => {
                self.setup.cancel();
                self.sheet = Sheet::None;
                self.toast(ToastKind::Info, "Setup cancelled", "Nothing was changed. You can run setup again from Settings.");
            }
            Action::SetupRetry => self.setup.retry(),
            Action::SetupSimulateFailure => {
                self.setup.fail_at = Some(1);
            }
            Action::SetupFinish => {
                self.settings.sandbox_ready = true;
                self.sheet = Sheet::None;
                self.toast(ToastKind::Success, "MARS is ready", "The workbench runtime and verification sandbox are installed.");
            }
            Action::OnboardNext => {
                match self.onboarding.step {
                    0 => self.onboarding.step = 1,
                    1 => {
                        self.onboarding.step = 2;
                        if matches!(self.onboarding.key_test, AsyncTest::Ok { .. }) || self.settings.api_key_saved {
                            self.settings.api_key_saved = true;
                        } else {
                            self.onboarding.skipped_connect = true;
                        }
                    }
                    _ => self.onboard_finish(),
                }
            }
            Action::OnboardBack => {
                self.onboarding.step = self.onboarding.step.saturating_sub(1);
            }
            Action::OnboardSkipConnect => {
                self.onboarding.skipped_connect = true;
                self.onboarding.step = 2;
            }
            Action::OnboardTestKey => {
                self.onboarding.key_test = AsyncTest::Testing { started: self.now };
            }
            Action::OnboardFinish => self.onboard_finish(),
            Action::DismissToast(id) => {
                if let Some(t) = self.toasts.iter_mut().find(|t| t.id == id) {
                    t.leaving_since = Some(self.now);
                }
            }
            Action::ToastAction(id) => {
                let action = self.toasts.iter().find(|t| t.id == id).and_then(|t| t.action.as_ref().map(|(_, a)| a.clone()));
                if let Some(t) = self.toasts.iter_mut().find(|t| t.id == id) {
                    t.leaving_since = Some(self.now);
                }
                if let Some(a) = action {
                    self.apply(a);
                }
            }
            Action::MenuActivate(_) | Action::MenuClose => self.menu = None,
        }
    }

    fn confirm_renew(&mut self, id: &str) {
        let Some(ext) = self.extension(id) else { return };
        let name = ext.name.clone();
        self.open_dialog(DialogState {
            purpose: DialogPurpose::RenewExtension(id.to_string()),
            icon: Icon::RefreshCw,
            tone: Tone::Neutral,
            title: format!("Renew {name}?"),
            body: "The project grant for this MCP server expired after 30 days. Renew it to allow tool calls again.".into(),
            bullets: ext.permissions.clone(),
            detail: None,
            field: None,
            confirm_label: "Renew access".into(),
            cancel_label: "Cancel".into(),
            danger: false,
            opened_at: self.now,
        });
    }

    fn onboard_finish(&mut self) {
        if matches!(self.onboarding.key_test, AsyncTest::Ok { .. }) {
            self.settings.api_key_saved = true;
            self.settings.api_key_last4 = "demo".into();
        }
        self.settings.onboarding_done = true;
        self.sheet = Sheet::None;
        self.onboarding = OnboardingState::default();
        self.toast(ToastKind::Success, "Welcome to MARS", if self.settings.api_key_saved { "Model connection saved. You are ready to chat." } else { "You are in demo mode. Add a key any time in Settings." });
    }

    fn apply_setting(&mut self, change: SettingChange) {
        match change {
            SettingChange::DetailLevel(v) => self.settings.detail_level = v,
            SettingChange::FontScale(v) => self.settings.font_scale = v,
            SettingChange::UiSound(v) => self.settings.ui_sound = v,
            SettingChange::ShowTimestamps(v) => self.settings.show_timestamps = v,
            SettingChange::FreeFirst(v) => self.settings.free_first = v,
            SettingChange::StreamReplies(v) => self.settings.stream_replies = v,
            SettingChange::DefaultEffort(v) => self.settings.default_effort = v,
            SettingChange::ApproveWriteDefault(v) => self.settings.approve_write_default = v,
            SettingChange::ApproveExecuteDefault(v) => self.settings.approve_execute_default = v,
            SettingChange::CheckSandboxOnLaunch(v) => self.settings.check_sandbox_on_launch = v,
            SettingChange::KeepFailedCopies(v) => self.settings.keep_failed_copies = v,
            SettingChange::NotifySound(v) => self.settings.notify_sound = v,
            SettingChange::HistoryDays(v) => {
                self.settings.history_days = v;
                // A shorter window removes older chats from the list at once.
                let cutoff = now_ts() - v as i64 * 86_400;
                self.chats.retain(|chat| chat.updated_at >= cutoff);
                if let View::Chat(id) = &self.view {
                    if self.chat(id).is_none() {
                        self.view = View::Home;
                    }
                }
            }
            SettingChange::SaveDrafts(v) => self.settings.save_drafts = v,
            SettingChange::AutoUpdateDownload(v) => self.settings.auto_update_download = v,
            SettingChange::RoverAdaptView(v) => self.settings.rover_adapt_view = v,
            SettingChange::Theme(v) => self.settings.theme = v,
            SettingChange::Density(v) => self.settings.density = v,
            SettingChange::ChatWidth(v) => self.settings.chat_width = v,
            SettingChange::ReduceMotion(v) => self.settings.reduce_motion = v,
            SettingChange::FocusMode(v) => self.settings.focus_mode = v,
            SettingChange::ShowThinking(v) => self.settings.show_thinking = v,
            SettingChange::SendOnEnter(v) => self.settings.send_on_enter = v,
            SettingChange::OpenAtLogin(v) => self.settings.open_at_login = v,
            SettingChange::AllowPaid(v) => {
                self.settings.allow_paid = v;
                if v {
                    self.toast(ToastKind::Warning, "Paid models allowed", "Tasks that use a paid model now ask for consent and show the price before they start.");
                }
            }
            SettingChange::CheckUnit(v) => self.settings.check_unit = v,
            SettingChange::CheckTypecheck(v) => self.settings.check_typecheck = v,
            SettingChange::CheckLint(v) => self.settings.check_lint = v,
            SettingChange::NotifyTaskFinished(v) => self.settings.notify_task_finished = v,
            SettingChange::NotifyNeedsYou(v) => self.settings.notify_needs_you = v,
            SettingChange::NotifyUpdates(v) => self.settings.notify_updates = v,
            SettingChange::UpdateChannel(v) => self.settings.update_channel = v,
        }
        self.menu = None;
    }

    pub fn apply_dialog_confirm(&mut self) {
        let Some(dialog) = self.dialog.clone() else { return };
        let field_value = dialog.field.as_ref().map(|f| f.value.trim().to_string()).unwrap_or_default();
        match dialog.purpose {
            DialogPurpose::RenameChat(id) => {
                if field_value.is_empty() {
                    if let Some(d) = self.dialog.as_mut() {
                        if let Some(f) = d.field.as_mut() {
                            f.error = Some("A chat needs a title.".into());
                        }
                    }
                    return;
                }
                if let Some(chat) = self.chat_mut(&id) {
                    chat.title = field_value.chars().take(80).collect();
                }
                self.dialog = None;
            }
            DialogPurpose::DeleteChat(id) => {
                self.dialog = None;
                self.apply(Action::ConfirmDeleteChat(id));
            }
            DialogPurpose::DeleteAllChats => {
                self.dialog = None;
                self.apply(Action::ConfirmDeleteAllChats);
            }
            DialogPurpose::RemoveExtension(id) => {
                self.dialog = None;
                self.apply(Action::ConfirmRemoveExtension(id));
            }
            DialogPurpose::RenewExtension(id) => {
                self.dialog = None;
                self.apply(Action::ConfirmRenewExtension(id));
            }
            DialogPurpose::ExportPatch(id) => {
                if id.starts_with("done:") {
                    self.dialog = None;
                } else {
                    self.apply(Action::ConfirmExport(id));
                }
            }
            DialogPurpose::EditApiKey => {
                self.apply(Action::ConfirmEditApiKey(field_value));
            }
            DialogPurpose::RollbackUpdate => {
                self.dialog = None;
                self.update.stage = UpdateStage::Idle;
                self.toast(ToastKind::Info, "Rollback scheduled", "MARS 0.4.0 will be restored the next time the app starts.");
            }
            DialogPurpose::ResetSettings => {
                self.dialog = None;
                self.apply(Action::ConfirmResetSettings);
            }
        }
    }
}

fn flag(on: bool, label: &str) -> String {
    if on { label.to_string() } else { format!("no {label}") }
}

pub fn check_label(id: &str) -> &'static str {
    match id {
        "unit" => "Unit tests",
        "typecheck" => "Typecheck",
        "lint" => "Lint",
        other => {
            // Leak-free fallback is not possible for arbitrary ids; return a static label.
            let _ = other;
            "Check"
        }
    }
}

pub fn check_command(id: &str) -> &'static str {
    match id {
        "unit" => "bun test",
        "typecheck" => "tsc --noEmit",
        "lint" => "biome check .",
        _ => "check",
    }
}

pub fn title_from_prompt(prompt: &str) -> String {
    let first_line = prompt.lines().find(|l| !l.trim().is_empty()).unwrap_or("New chat").trim();
    let mut title = String::new();
    for word in first_line.split_whitespace() {
        if title.len() + word.len() + 1 > 58 {
            title.push('…');
            break;
        }
        if !title.is_empty() {
            title.push(' ');
        }
        title.push_str(word);
    }
    let title = title.trim_end_matches(['.', '?', '!', '…']).to_string();
    if title.is_empty() { "New chat".into() } else { title }
}

fn demo_patch_diff() -> FileDiff {
    let lines = vec![
        DiffLine { kind: DiffKind::Hunk, old_no: None, new_no: None, text: "@@ -18,6 +18,20 @@ export function resolveSandbox() {".into() },
        DiffLine { kind: DiffKind::Ctx, old_no: Some(18), new_no: Some(18), text: "  const endpoint = dockerEndpoint(env);".into() },
        DiffLine { kind: DiffKind::Del, old_no: Some(19), new_no: None, text: "  return probe(endpoint);".into() },
        DiffLine { kind: DiffKind::Add, old_no: None, new_no: Some(19), text: "  const image = await probeImage(endpoint, PINNED_DIGEST);".into() },
        DiffLine { kind: DiffKind::Add, old_no: None, new_no: Some(20), text: "  return { endpoint, image, ready: image.present };".into() },
        DiffLine { kind: DiffKind::Add, old_no: None, new_no: Some(21), text: "}".into() },
        DiffLine { kind: DiffKind::Add, old_no: None, new_no: Some(22), text: "".into() },
        DiffLine { kind: DiffKind::Add, old_no: None, new_no: Some(23), text: "export const PINNED_DIGEST =".into() },
        DiffLine { kind: DiffKind::Add, old_no: None, new_no: Some(24), text: "  'sha256:5148f6742ac31fac28e6eab391ab1f11f6dfc0c8512c7a3679b374ec470f5982';".into() },
    ];
    FileDiff { path: "src/sandbox/resolve.ts".into(), added: 18, removed: 4, lines, collapsed: false }
}

// ---------------------------------------------------------------------------
// Demo replies
// ---------------------------------------------------------------------------

fn split_words(text: &str) -> Vec<String> {
    // Keep whitespace attached to each word so the streamed text matches exactly.
    let mut words = Vec::new();
    let mut cur = String::new();
    for ch in text.chars() {
        cur.push(ch);
        if ch.is_whitespace() {
            words.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        words.push(cur);
    }
    words
}

pub fn demo_reply(prompt: &str, _model: &str, effort: Effort) -> DemoReply {
    let p = prompt.to_lowercase();
    let extra_think = if effort == Effort::High { "\n\nLet me double-check the edge cases before I write the answer." } else { "" };
    if p.contains("test") && (p.contains("edge") || p.contains("csv") || p.contains("write")) {
        let thinking = format!("The suggestion asks for tests around the parser changes. The important behaviours are quoted newlines, doubled quotes, mixed line endings, a trailing newline, and an unterminated quote. I'll write one focused test per behaviour and name the error case clearly.{extra_think}");
        let body = "Here is a compact test file that covers the parser edge cases:\n\n```ts\nimport { describe, expect, it } from \"bun:test\";\nimport { parseCsv, CsvSyntaxError } from \"../src/csv/parse\";\n\ndescribe(\"parseCsv\", () => {\n  it(\"keeps a newline inside a quoted field\", () => {\n    const rows = parseCsv('id,note\\n1,\"line one\\nline two\"');\n    expect(rows).toEqual([\n      [\"id\", \"note\"],\n      [\"1\", \"line one\\nline two\"],\n    ]);\n  });\n\n  it(\"decodes doubled quotes\", () => {\n    expect(parseCsv('a\\n\"say \"\"hi\"\"\"')).toEqual([[\"a\"], ['say \"hi\"']]);\n  });\n\n  it(\"ignores a trailing newline\", () => {\n    expect(parseCsv(\"a,b\\n1,2\\n\")).toHaveLength(2);\n  });\n});\n```\n\nRun it with `bun test tests/csv.test.ts`. The unterminated-quote case is the one I would add next: expect a `CsvSyntaxError` that names the line where the quote opened.";
        return DemoReply {
            thinking: thinking.clone(),
            words: split_words(body),
            body: body.into(),
            after: vec![Block::Suggestions(vec!["Add the unterminated-quote test".into(), "Open as an agent task".into()])],
        };
    }
    if p.contains("release") || p.contains("changelog") {
        let thinking = "The user wants short release notes. Lead with the biggest user-visible change, keep each bullet to one sentence, and avoid claims the release does not support.".to_string();
        let body = "## MARS 0.4 — highlights\n\n- **Native Rust desktop app.** The window, menus, dialogs and flows are rebuilt for speed and low memory use.\n- **Verified patches you can trust.** Every verdict is tied to the exact patch bytes.\n- **Setup and update screens.** Each step says what it is doing and what happens on failure.\n- **Undo for destructive actions.** Deleting a chat now shows a toast with Undo.\n\nWant a shorter version for the release page? I can cut this to three bullets.".to_string();
        return DemoReply { thinking: thinking.clone(), words: split_words(&body), body: body.into(), after: vec![Block::Suggestions(vec!["Make it three bullets".into(), "Add upgrade notes".into()])] };
    }
    if p.contains("csv") || p.contains("quoted") || p.contains("import") {
        let thinking = "The symptom is a row count change when a quoted field contains a newline. That points at line-based splitting before quote tracking. The smallest safe fix is a single-pass scanner that keeps inQuotes across newlines.".to_string();
        let body = "The importer splits lines before it checks for quotes, so a newline inside a quoted field starts a new record.\n\nReplace the split-and-map loop with one pass that tracks `inQuotes`:\n\n```ts\nfor (let i = 0; i < input.length; i++) {\n  const ch = input[i];\n  if (ch === '\"') {\n    if (inQuotes && input[i + 1] === '\"') { field += '\"'; i++; }\n    else inQuotes = !inQuotes;\n  } else if (ch === \",\" && !inQuotes) {\n    row.push(field); field = \"\";\n  } else if ((ch === \"\\n\" || ch === \"\\r\") && !inQuotes) {\n    row.push(field); field = \"\"; rows.push(row); row = [];\n  } else {\n    field += ch;\n  }\n}\n```\n\nAdd one test for a quoted newline and one for doubled quotes, then run the required checks through an agent task.".to_string();
        return DemoReply { thinking: thinking.clone(), words: split_words(&body), body: body.into(), after: vec![Block::Suggestions(vec!["Write tests for these edge cases".into(), "Open as an agent task".into()])] };
    }
    if p.contains("explain") || p.contains("how does") || p.contains("verification") || p.contains("verified") {
        let thinking = "The question is about the verification rule. Explain it in four steps and keep the key invariant first: a verdict is bound to one revision and the exact patch bytes.".to_string();
        let body = "A patch counts as **verified** only when all three of these are true:\n\n1. The task completed.\n2. Every required host check passed on the exact candidate revision.\n3. The verdict still matches the patch bytes and check manifest when export runs.\n\nIf the candidate changes after checks ran, the verdict turns **stale** and export is refused until checks run again. When a task completes with no required checks, MARS shows *Finished, unverified* rather than claiming success.".to_string();
        return DemoReply { thinking: thinking.clone(), words: split_words(&body), body: body.into(), after: vec![Block::Suggestions(vec!["Show the host-check manifest".into(), "Open the verification example".into()])] };
    }
    // Honest demo fallback.
    let thinking = "No live model is connected, so I cannot give a real answer. I should say that plainly and point to the one action that fixes it: connect a key in Settings. I can still offer general next steps that do not depend on a model.".to_string();
    let body = "I can't answer that yet: **no model is connected**, so MARS is in demo mode and this reply is canned.\n\nTo get a real answer, open **Settings → Models** and add an OpenRouter API key. Until then you can still:\n\n- Browse the demo chats and agent tasks.\n- Open **Agent sessions** to see how approvals, host checks and verified export work.\n- Try **Customize** to add skills and MCP servers to the project.\n\nNothing in this demo leaves your computer.".to_string();
    DemoReply { thinking: thinking.clone(), words: split_words(&body), body: body.into(), after: vec![Block::Suggestions(vec!["Open Settings".into(), "Show me a verified task".into()])] }
}

// ---------------------------------------------------------------------------
// Scroll pinning policy (Claude's 150 ms cooldown + 40 px tolerance)
// ---------------------------------------------------------------------------

pub const SCROLL_COOLDOWN_SECS: f64 = 0.15;
pub const SCROLL_BOTTOM_TOLERANCE: f32 = 40.0;

/// Auto-scroll may run only when the user has not scrolled manually in the
/// last 150 ms. This stops streaming text from hijacking the viewport.
pub fn may_auto_scroll(now: f64, last_user_scroll_at: f64) -> bool {
    now - last_user_scroll_at >= SCROLL_COOLDOWN_SECS
}

/// True when the viewport is within 40 px of the bottom.
pub fn is_near_bottom(offset_y: f32, max_offset_y: f32) -> bool {
    max_offset_y - offset_y <= SCROLL_BOTTOM_TOLERANCE
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh() -> AppState {
        let mut s = AppState::new_demo();
        s.now = 10.0;
        s
    }

    #[test]
    fn greeting_changes_with_hour() {
        assert_eq!(greeting_for_hour(8, "Ronav"), "Good morning, Ronav");
        assert_eq!(greeting_for_hour(14, ""), "Good afternoon");
        assert_eq!(greeting_for_hour(20, "Ronav"), "Good evening, Ronav");
    }

    #[test]
    fn settings_detail_level_and_new_controls_round_trip() {
        use crate::model::DetailLevel;
        let mut s = fresh();
        s.apply(Action::SetSetting(SettingChange::DetailLevel(DetailLevel::Complete)));
        s.apply(Action::SetSetting(SettingChange::FontScale(1.08)));
        s.apply(Action::SetSetting(SettingChange::DefaultEffort("high".into())));
        assert_eq!(s.settings.detail_level, DetailLevel::Complete);
        let json = serde_json::to_string(&s.settings).unwrap();
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.detail_level, DetailLevel::Complete);
        assert!((back.font_scale - 1.08).abs() < 1e-4);
        assert_eq!(back.default_effort, "high");
        assert_eq!(back.history_days, 90);
        // Older files without the new fields load with defaults.
        let old: Settings = serde_json::from_str("{\"theme\":\"dark\"}").unwrap();
        assert_eq!(old.detail_level, DetailLevel::Balanced);
        assert!(old.show_timestamps);
        // Default effort and approval defaults carry into a new chat and task.
        s.apply(Action::NewChat);
        assert_eq!(s.effort, Effort::High);
        s.apply(Action::SetSetting(SettingChange::ApproveWriteDefault(false)));
        s.apply(Action::NewAgentTask);
        assert!(!s.agent_approvals.write);
        assert!(s.agent_approvals.execute);
    }

    #[test]
    fn stream_off_shows_the_whole_reply_at_once() {
        let mut s = fresh();
        s.apply(Action::SetSetting(SettingChange::StreamReplies(false)));
        s.composer_text = "Explain the verification pipeline".into();
        s.apply(Action::SendComposer);
        assert!(s.stream.is_none());
        let msg = s.chat("c7").unwrap().messages.last().unwrap();
        assert!(!msg.streaming);
        let text = msg.blocks.iter().find_map(|b| match b { Block::Text(t) => Some(t.clone()), _ => None }).unwrap();
        assert!(text.contains("Demo reply"));
        assert!(text.len() > 80);
    }

    #[test]
    fn send_composer_streams_then_finishes() {
        let mut s = fresh();
        s.composer_text = "Explain the verification pipeline".into();
        s.apply(Action::SendComposer);
        assert_eq!(s.view, View::Chat("c7".into()));
        assert!(s.stream.is_some());
        assert_eq!(s.composer_text, "");
        let msg_id = s.stream.as_ref().unwrap().msg_id.clone();
        assert!(s.chat("c7").unwrap().messages.last().unwrap().streaming);
        // Advance through thinking and streaming.
        let mut t = s.now;
        for _ in 0..600 {
            t += 0.02;
            s.tick(t);
            if s.stream.is_none() {
                break;
            }
        }
        assert!(s.stream.is_none(), "stream should finish");
        let msg = s.chat("c7").unwrap().messages.iter().find(|m| m.id == msg_id).unwrap();
        assert!(!msg.streaming);
        let text = msg.text();
        assert!(text.contains("verified"));
        // Streaming progress was revealed in more than one step.
        assert!(msg.thinking_secs.is_some());
    }

    #[test]
    fn stop_streaming_keeps_partial_text_and_marks_stopped() {
        let mut s = fresh();
        s.composer_text = "Explain the verification pipeline".into();
        s.apply(Action::SendComposer);
        let mut t = s.now;
        for _ in 0..60 {
            t += 0.02;
            s.tick(t);
        }
        s.apply(Action::StopStreaming);
        assert!(s.stream.is_none());
        let chat = s.chat("c7").unwrap();
        let msg = chat.messages.last().unwrap();
        assert!(!msg.streaming);
        assert!(msg.blocks.iter().any(|b| matches!(b, Block::Error { .. })));
    }

    #[test]
    fn empty_composer_does_nothing() {
        let mut s = fresh();
        s.composer_text = "   ".into();
        s.apply(Action::SendComposer);
        assert_eq!(s.view, View::Home);
        assert!(s.stream.is_none());
    }

    #[test]
    fn agent_mode_creates_pending_task_instead_of_chat() {
        let mut s = fresh();
        s.composer_mode = ComposerMode::Agent;
        s.composer_text = "Update sandbox image digest".into();
        s.apply(Action::SendComposer);
        let View::Task(id) = s.view.clone() else { panic!("expected task view") };
        let task = s.task(&id).unwrap();
        assert_eq!(task.status, TaskStatus::Pending);
        assert!(task.required_checks.contains(&"unit".to_string()));
        assert!(s.stream.is_none());
        let n = s.tasks.len();
        assert!(n >= 6);
    }

    #[test]
    fn starting_a_task_runs_checks_and_ends_verified_when_checks_pass() {
        let mut s = fresh();
        s.apply(Action::StartTask("t3".into()));
        assert_eq!(s.task("t3").unwrap().status, TaskStatus::Running);
        let mut t = s.now;
        for _ in 0..900 {
            t += 0.02;
            s.tick(t);
            if s.task("t3").unwrap().status == TaskStatus::Completed {
                break;
            }
        }
        let task = s.task("t3").unwrap();
        assert_eq!(task.status, TaskStatus::Completed);
        assert_eq!(task.verdict, VerdictState::Verified);
        assert!(task.can_export());
        assert!(task.checks.iter().all(|c| c.status == CheckStatus::Passed));
        assert!(s.toasts.iter().any(|t| t.title == "Task verified"));
    }

    #[test]
    fn starting_a_task_without_checks_finishes_unverified_and_cannot_export() {
        let mut s = fresh();
        s.agent_unit = false;
        s.agent_typecheck = false;
        s.agent_lint = false;
        s.agent_draft = "Add a short comment to the config".into();
        s.apply(Action::StartAgentFromComposer);
        let View::Task(id) = s.view.clone() else { panic!() };
        s.apply(Action::StartTask(id.clone()));
        let mut t = s.now;
        for _ in 0..900 {
            t += 0.02;
            s.tick(t);
            if s.task(&id).unwrap().status == TaskStatus::Completed {
                break;
            }
        }
        let task = s.task(&id).unwrap();
        assert_eq!(task.status, TaskStatus::Completed);
        assert_eq!(task.verdict, VerdictState::Unverified);
        assert!(!task.can_export());
        s.apply(Action::ExportPatch(id));
        assert!(s.dialog.is_none(), "export dialog must not open without a verdict");
    }

    #[test]
    fn starting_without_execute_but_with_checks_is_refused() {
        let mut s = fresh();
        s.apply(Action::StartTask("t3".into()));
        // Make t3 require execute: cancel the sim and reset to pending manually.
        s.task_sims.clear();
        {
            let t = s.task_mut("t3").unwrap();
            t.status = TaskStatus::Pending;
            t.checks.clear();
            t.approvals.execute = false;
        }
        s.apply(Action::StartTask("t3".into()));
        assert_eq!(s.task("t3").unwrap().status, TaskStatus::Pending);
        assert!(s.toasts.iter().any(|t| t.title == "Execute approval needed"));
    }

    #[test]
    fn candidate_edit_makes_verdict_stale_and_blocks_export() {
        let mut s = fresh();
        assert!(s.task("t1").unwrap().can_export());
        s.apply(Action::SimulateCandidateEdit("t1".into()));
        let t = s.task("t1").unwrap();
        assert_eq!(t.verdict, VerdictState::Stale);
        assert_eq!(t.revision, 8);
        assert!(!t.can_export());
        s.apply(Action::ExportPatch("t1".into()));
        assert!(s.dialog.is_none());
    }

    #[test]
    fn export_requires_destination_outside_checkout() {
        let mut s = fresh();
        s.apply(Action::ExportPatch("t1".into()));
        assert!(s.dialog.is_some());
        // Default destination is valid.
        s.apply(Action::DialogConfirm);
        let d = s.dialog.clone().unwrap();
        assert!(matches!(d.purpose, DialogPurpose::ExportPatch(ref x) if x.starts_with("done:")));
        assert!(s.task("t1").unwrap().exported_path.is_some());
        let receipt = s.dialog.as_ref().unwrap();
        assert_eq!(receipt.title, "Verified patch saved");
        assert!(receipt.body.contains("did not apply"));
    }

    #[test]
    fn export_rejects_destination_inside_checkout() {
        let mut s = fresh();
        s.apply(Action::ExportPatch("t1".into()));
        s.dialog.as_mut().unwrap().field.as_mut().unwrap().value = "~/code/mars-workbench/out.patch".into();
        s.apply(Action::DialogConfirm);
        let d = s.dialog.as_ref().unwrap();
        assert!(matches!(d.purpose, DialogPurpose::ExportPatch(ref x) if x == "t1"));
        assert!(d.field.as_ref().unwrap().error.is_some());
    }

    #[test]
    fn delete_chat_then_undo_restores_it_in_place() {
        let mut s = fresh();
        let before = s.chats.len();
        s.apply(Action::AskDeleteChat("c2".into()));
        assert!(s.dialog.is_some());
        s.apply(Action::DialogConfirm);
        assert_eq!(s.chats.len(), before - 1);
        assert!(s.dialog.is_none());
        let toast = s.toasts.iter().find(|t| t.action.as_ref().map(|a| a.1 == Action::UndoDeleteLast).unwrap_or(false)).cloned().expect("undo toast");
        s.apply(Action::ToastAction(toast.id));
        assert_eq!(s.chats.len(), before);
        assert!(s.chat("c2").is_some());
        assert_eq!(s.view, View::Chat("c2".into()));
    }

    #[test]
    fn rename_chat_validates_empty_titles() {
        let mut s = fresh();
        s.apply(Action::AskRenameChat("c1".into()));
        s.dialog.as_mut().unwrap().field.as_mut().unwrap().value = "  ".into();
        s.apply(Action::DialogConfirm);
        assert!(s.dialog.is_some());
        assert!(s.dialog.as_ref().unwrap().field.as_ref().unwrap().error.is_some());
        s.dialog.as_mut().unwrap().field.as_mut().unwrap().value = "CSV parser fix".into();
        s.apply(Action::DialogConfirm);
        assert!(s.dialog.is_none());
        assert_eq!(s.chat("c1").unwrap().title, "CSV parser fix");
    }

    #[test]
    fn toasts_expire_and_stack_is_capped() {
        let mut s = fresh();
        for i in 0..5 {
            s.toast(ToastKind::Info, &format!("Note {i}"), "Body");
        }
        assert!(s.toasts.iter().filter(|t| t.leaving_since.is_none()).count() <= 3);
        let mut t = s.now;
        for _ in 0..400 {
            t += 0.05;
            s.tick(t);
        }
        assert!(s.toasts.is_empty(), "toasts should expire");
    }

    #[test]
    fn toast_action_runs_and_dismisses() {
        let mut s = fresh();
        s.apply(Action::StarChat("c2".into()));
        assert!(s.chat("c2").unwrap().starred);
        let undo = s.toasts.iter().find(|t| t.action.is_some()).cloned().unwrap();
        s.apply(Action::ToastAction(undo.id));
        assert!(!s.chat("c2").unwrap().starred);
        assert!(s.toasts.iter().find(|t| t.id == undo.id).unwrap().leaving_since.is_some());
    }

    #[test]
    fn api_key_validation_and_test_states() {
        let mut s = fresh();
        s.settings_api_input = "nope".into();
        s.apply(Action::TestApiKey);
        assert!(matches!(s.api_test, AsyncTest::Testing { .. }));
        s.tick(s.now + 2.0);
        assert!(matches!(s.api_test, AsyncTest::Err { .. }));
        s.settings_api_input = "sk-or-v1-1234567890abcdef".into();
        s.apply(Action::TestApiKey);
        s.tick(s.now + 2.0);
        assert!(matches!(s.api_test, AsyncTest::Ok { .. }));
        s.apply(Action::SaveApiKey);
        assert!(s.settings.api_key_saved);
        assert_eq!(s.settings.api_key_last4, "cdef");
        assert!(s.settings_api_input.is_empty());
    }

    #[test]
    fn update_modal_starts_check_and_reaches_available() {
        let mut s = fresh();
        s.apply(Action::OpenUpdate);
        assert_eq!(s.sheet, Sheet::Update);
        let mut t = s.now;
        for _ in 0..200 {
            t += 0.02;
            s.tick(t);
            if matches!(s.update.stage, UpdateStage::Available { .. }) {
                break;
            }
        }
        assert!(matches!(s.update.stage, UpdateStage::Available { .. }));
    }

    #[test]
    fn settings_reset_keeps_identity_and_chats() {
        let mut s = fresh();
        s.settings.theme = ThemePref::Dark;
        s.settings.allow_paid = true;
        s.apply(Action::ConfirmResetSettings);
        assert_eq!(s.settings.theme, ThemePref::Light);
        assert!(!s.settings.allow_paid);
        assert_eq!(s.settings.user_name, "Ronav");
        assert!(!s.chats.is_empty());
    }

    #[test]
    fn onboarding_flow_finishes_and_skips_connect_when_skipped() {
        let mut s = fresh();
        s.apply(Action::OpenOnboarding);
        assert_eq!(s.sheet, Sheet::Onboarding);
        assert_eq!(s.onboarding.step, 0);
        s.apply(Action::OnboardNext);
        assert_eq!(s.onboarding.step, 1);
        s.apply(Action::OnboardSkipConnect);
        assert_eq!(s.onboarding.step, 2);
        s.apply(Action::OnboardNext);
        assert_eq!(s.sheet, Sheet::None);
        assert!(s.settings.onboarding_done);
        assert!(!s.settings.api_key_saved);
    }

    #[test]
    fn onboarding_with_valid_key_marks_connected() {
        let mut s = fresh();
        s.apply(Action::OpenOnboarding);
        s.apply(Action::OnboardNext);
        s.onboarding.key_input = "sk-or-v1-abcdefghijklmnop".into();
        s.apply(Action::OnboardTestKey);
        s.tick(s.now + 2.0);
        assert!(matches!(s.onboarding.key_test, AsyncTest::Ok { .. }));
        s.apply(Action::OnboardNext);
        s.apply(Action::OnboardNext);
        assert!(s.settings.api_key_saved);
        assert_eq!(s.settings.api_key_last4, "demo");
    }

    #[test]
    fn extensions_install_remove_and_renew() {
        let mut s = fresh();
        s.apply(Action::ToggleExtension("mcp-diff".into()));
        assert!(s.extension("mcp-diff").unwrap().installed);
        s.apply(Action::AskRemoveExtension("mcp-diff".into()));
        s.apply(Action::DialogConfirm);
        assert!(!s.extension("mcp-diff").unwrap().installed);
        // Expired MCP asks to renew, not to install silently.
        s.apply(Action::ToggleExtension("mcp-clock".into()));
        assert_eq!(s.dialog.as_ref().unwrap().purpose, DialogPurpose::RenewExtension("mcp-clock".into()));
        s.apply(Action::DialogConfirm);
        let ext = s.extension("mcp-clock").unwrap();
        assert!(ext.installed && !ext.expired);
    }

    #[test]
    fn scroll_pin_policy_enforces_cooldown_and_tolerance() {
        assert!(!may_auto_scroll(10.0, 9.95));
        assert!(may_auto_scroll(10.2, 9.95));
        assert!(is_near_bottom(960.0, 1000.0));
        assert!(is_near_bottom(1000.0, 1000.0));
        assert!(!is_near_bottom(959.0, 1000.0));
    }

    #[test]
    fn escape_closes_topmost_overlay_first() {
        let mut s = fresh();
        s.apply(Action::OpenSettings(SettingsTab::Appearance));
        s.apply(Action::OpenCommandPalette); // palette replaces nothing but sits on top
        s.apply(Action::CloseOverlay);
        assert!(s.palette.is_none());
        assert!(s.settings_tab.is_some());
        s.apply(Action::CloseOverlay);
        assert!(s.settings_tab.is_none());
    }

    #[test]
    fn team_send_and_reaction_and_pin() {
        let mut s = fresh();
        s.apply(Action::GoTeam);
        s.team_draft = "Ship it".into();
        s.apply(Action::SendTeamMessage);
        let ch = s.channel("ch-general").unwrap();
        assert_eq!(ch.messages.last().unwrap().text, "Ship it");
        assert!(ch.messages.last().unwrap().is_mine);
        let n = ch.messages.len();
        let thumbs = |s: &AppState| s.channel("ch-general").unwrap().messages[0].reactions.iter().find(|r| r.emoji == "👍").map(|r| (r.count, r.mine));
        let before = thumbs(&s);
        s.apply(Action::ToggleReaction("ch-general".into(), 0));
        let after = thumbs(&s).expect("thumbs reaction exists after toggle");
        match before {
            Some((count, false)) => { assert_eq!(after, (count + 1, true)); }
            Some((count, true)) => { assert_eq!(after, (count - 1, false)); }
            None => assert_eq!(after, (1, true)),
        }
        s.apply(Action::TogglePinMessage("ch-general".into(), n - 1));
        assert!(s.channel("ch-general").unwrap().messages[n - 1].pinned);
    }

    // ---- Wave 1: Rovers, Outposts, Drones, view tools, Mission Map, Bases ----

    #[test]
    fn rover_picker_sets_defaults_for_a_new_outpost() {
        let mut s = fresh();
        assert_eq!(s.rover_for_chat(&s.chats[0]).id, "ember");
        s.apply(Action::SetNewOutpostRover("scribe".into()));
        assert_eq!(s.new_outpost_rover, "scribe");
        s.apply(Action::NewChat);
        assert_eq!(s.chat_model, "mars-comet");
        assert_eq!(s.effort, Effort::Standard);
        s.composer_text = "Turn the release notes into a short brief".into();
        s.apply(Action::SendComposer);
        let new_id = match &s.view {
            View::Chat(id) => id.clone(),
            _ => panic!("expected a new chat view"),
        };
        let chat = s.chat(&new_id).unwrap().clone();
        assert_eq!(chat.model, "mars-comet");
        assert_eq!(s.outpost_rovers.get(&new_id).map(String::as_str), Some("scribe"));
        assert_eq!(s.rover_for_chat(&chat).name, "Scribe");
        // Fixer asks for high effort on a new Outpost.
        s.apply(Action::OpenChat("c1".into()));
        s.apply(Action::SetNewOutpostRover("fixer".into()));
        s.apply(Action::NewChat);
        assert_eq!(s.new_outpost_rover, "fixer");
        assert_eq!(s.effort, Effort::High);
    }

    #[test]
    fn rover_fit_view_then_undo_and_switch_off() {
        let mut s = fresh();
        s.apply(Action::OpenChat("c1".into()));
        s.apply(Action::RoverFitView("c1".into()));
        let st = s.view_state("c1");
        assert_eq!(st.plan.preset, ViewPreset::Review);
        assert!(st.plan.cards.len() >= 4);
        assert_eq!(st.last_rover_change, Some(10.0));
        s.now = 11.0;
        s.apply(Action::UndoView("c1".into()));
        let st = s.view_state("c1");
        assert_eq!(st.plan.preset, ViewPreset::Chat);
        assert!(st.plan.cards.is_empty());
        // With the switch off the Rover cannot fit the view.
        s.apply(Action::SetViewAdapt("c1".into(), false));
        s.apply(Action::RoverFitView("c1".into()));
        assert_eq!(s.view_state("c1").plan.preset, ViewPreset::Chat);
        assert!(s.view_state("c1").plan.cards.is_empty());
        // The settings switch controls the default for Outposts without a saved plan.
        s.apply(Action::SetSetting(SettingChange::RoverAdaptView(false)));
        assert!(!s.view_state("c-new").switch_on);
        s.apply(Action::SetSetting(SettingChange::RoverAdaptView(true)));
        assert!(s.view_state("c-other").switch_on);
    }

    #[test]
    fn stop_all_drones_stops_active_drones_only() {
        let mut s = fresh();
        assert_eq!(s.drones_for("c1").len(), 2);
        s.apply(Action::StopAllDrones("c1".into()));
        let d = s.drones_for("c1");
        assert_eq!(d[0].status, DroneStatus::Done);
        assert_eq!(d[1].status, DroneStatus::Stopped);
        assert!(!d.iter().any(|d| d.status.active()));
        // Pressing again changes nothing.
        s.apply(Action::StopAllDrones("c1".into()));
        assert_eq!(s.drones_for("c1")[1].progress, "Stopped by you");
        assert!(s.drones_for("c6").is_empty());
    }

    #[test]
    fn mission_map_opens_steps_plays_and_closes() {
        let mut s = fresh();
        s.apply(Action::OpenMissionMap("c1".into()));
        assert_eq!(s.sheet, Sheet::MissionMap);
        let m = s.map.clone().expect("map open");
        assert_eq!(m.chat_id, "c1");
        let end = m.end;
        assert!(end >= 8, "c1 replay has a step per stage, got {end}");
        assert_eq!(m.step, end);
        assert!(m.live);
        s.apply(Action::MapStep(3));
        let m = s.map.clone().unwrap();
        assert_eq!(m.step, 3);
        assert!(!m.live && !m.playing);
        s.apply(Action::MapStepBy(-1));
        assert_eq!(s.map.as_ref().unwrap().step, 2);
        s.apply(Action::MapStepBy(-99));
        assert_eq!(s.map.as_ref().unwrap().step, 0);
        s.apply(Action::MapSetFilter(MapFilter::Drones));
        assert_eq!(s.map.as_ref().unwrap().filter, MapFilter::Drones);
        s.apply(Action::MapSelect(Some("drone-d1".into())));
        assert_eq!(s.map.as_ref().unwrap().selected.as_deref(), Some("drone-d1"));
        // Play from the end restarts at step 0 and advances on the tick clock.
        s.apply(Action::MapTogglePlay);
        let m = s.map.clone().unwrap();
        assert!(m.playing);
        assert_eq!(m.step, 0);
        s.tick(s.now + 0.4);
        assert_eq!(s.map.as_ref().unwrap().step, 0);
        s.tick(s.now + 0.5);
        assert_eq!(s.map.as_ref().unwrap().step, 1);
        s.apply(Action::MapStep(end));
        let m = s.map.clone().unwrap();
        assert!(m.live && !m.playing);
        s.apply(Action::CloseOverlay);
        assert_eq!(s.sheet, Sheet::None);
        assert!(s.map.is_none());
    }

    #[test]
    fn bases_sheet_flow_policy_join_and_revoke() {
        let mut s = fresh();
        assert_eq!(s.bases.len(), 3);
        s.apply(Action::OpenBases);
        assert_eq!(s.sheet, Sheet::Bases);
        assert_eq!(s.bases_selected, "local");
        s.apply(Action::BasesSelect("studio".into()));
        assert_eq!(s.bases_selected, "studio");
        s.apply(Action::BasesSetPolicy("studio".into(), BasePolicy::ReadOnly));
        assert_eq!(s.bases.iter().find(|b| b.id == "studio").unwrap().policy, BasePolicy::ReadOnly);
        s.apply(Action::BasesAddMode(Some(BasesAdd::Computer)));
        assert!(s.bases_join_at.is_some());
        s.apply(Action::BasesDemoJoin);
        let studio = s.bases.iter().find(|b| b.id == "studio").unwrap();
        assert_eq!(studio.status, BaseStatus::Online);
        assert!(s.bases_add.is_none());
        assert_eq!(s.bases_selected, "studio");
        s.apply(Action::BasesRevoke("local".into()));
        assert_eq!(s.bases.iter().find(|b| b.id == "local").unwrap().status, BaseStatus::Online);
        s.apply(Action::BasesRevoke("studio".into()));
        let studio = s.bases.iter().find(|b| b.id == "studio").unwrap();
        assert_eq!(studio.status, BaseStatus::NotConnected);
        s.apply(Action::CloseOverlay);
        assert_eq!(s.sheet, Sheet::None);
        assert!(s.bases_add.is_none());
    }

    #[test]
    fn duplicate_keeps_rover_and_view_plan_and_bases_key_resets() {
        let mut s = fresh();
        s.apply(Action::OpenChat("c1".into()));
        s.apply(Action::RoverFitView("c1".into()));
        s.apply(Action::DuplicateChat("c1".into()));
        let dup_id = match &s.view {
            View::Chat(id) => id.clone(),
            _ => panic!("expected the duplicate to open"),
        };
        assert_ne!(dup_id, "c1");
        let dup = s.chat(&dup_id).unwrap().clone();
        assert_eq!(s.rover_for_chat(&dup).id, "ember");
        assert_eq!(s.view_state(&dup_id).plan.preset, ViewPreset::Review);
        assert_eq!(s.view_state(&dup_id).plan.cards.len(), s.view_state("c1").plan.cards.len());

        // Bases: each visit to the computer step starts a fresh 15-minute key.
        s.apply(Action::OpenBases);
        s.apply(Action::BasesAddMode(Some(BasesAdd::Computer)));
        let t0 = s.bases_join_at.expect("join key starts");
        s.now = t0 + 400.0;
        s.apply(Action::BasesDemoJoin);
        assert!(s.bases_join_at.is_none(), "pairing clears the join key");
        s.apply(Action::BasesAddMode(Some(BasesAdd::Computer)));
        assert_eq!(s.bases_join_at, Some(t0 + 400.0), "re-entry makes a fresh key");
        s.apply(Action::CloseOverlay);
        assert!(s.bases_join_at.is_none(), "closing the sheet clears the key");
        s.apply(Action::OpenBases);
        s.apply(Action::BasesAddMode(Some(BasesAdd::Computer)));
        assert_eq!(s.bases_join_at, Some(s.now));
    }
}
