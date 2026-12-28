use crate::{
    authority::WindowKind,
    commands::{run_project_service, Busy, DesktopHost},
    events,
    profile::TauriProfilePaths,
    verification, ManagedWorkbench, WorkbenchSpec, WorkbenchSupervisor,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::Duration,
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const DEMO: &str = "demo-project";
const EXAMPLE: &str = "verification-example";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Project {
    pub source: PathBuf,
    pub state: PathBuf,
    pub demo: bool,
    pub example: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProjectAction {
    Open,
    Demo,
    Example,
    Verify,
}

impl ProjectAction {
    pub(crate) fn parse(action: &str) -> Option<Self> {
        Some(match action {
            "open-project" => Self::Open,
            "open-demo" => Self::Demo,
            "open-verification-example" => Self::Example,
            "setup-verification" => Self::Verify,
            _ => return None,
        })
    }

    pub(crate) fn dispatch(self, window: WebviewWindow) {
        tauri::async_runtime::spawn_blocking(move || {
            let host = window.state::<DesktopHost>();
            let Some(_busy) = Busy::claim(&host.project_busy) else {
                return;
            };
            if self == Self::Verify {
                verification::setup(&window);
                return;
            }
            if switch(self, &window).is_err() && !host.closing.load(Ordering::Acquire) {
                verification::message(&window, "Project unchanged", "Could not switch projects.");
            }
        });
    }
}

fn workspace_id(source: &Path) -> String {
    format!(
        "{:x}",
        Sha256::digest(source.as_os_str().as_encoded_bytes())
    )
}

fn selection(profile: &TauriProfilePaths) -> PathBuf {
    profile.root().join("project.json")
}

fn demo_source(profile: &TauriProfilePaths) -> io::Result<PathBuf> {
    let demo = profile.private_subdir(Path::new(DEMO))?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(demo.join("README.md")) {
        Ok(mut file) => file.write_all(b"# MARS demo project\n\nThis is a sample project you can give to the MARS agent. Try: summarize the README and suggest a next step.\n")?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    Ok(demo)
}

impl Project {
    pub(crate) fn initial(profile: &TauriProfilePaths) -> io::Result<Self> {
        let demo = demo_source(profile)?;
        if let Ok(metadata) = fs::symlink_metadata(selection(profile)) {
            if metadata.is_file() && metadata.len() <= 64 * 1024 {
                if let Ok(bytes) = fs::read(selection(profile)) {
                    if let Ok(source) = serde_json::from_slice::<PathBuf>(&bytes) {
                        if let Ok(project) = Self::open(profile, &source) {
                            return Ok(project);
                        }
                    }
                }
            }
        }
        Self::open(profile, &demo)
    }

    fn open(profile: &TauriProfilePaths, source: &Path) -> io::Result<Self> {
        #[cfg(windows)]
        let source = dunce::canonicalize(source)?;
        #[cfg(not(windows))]
        let source = source.canonicalize()?;
        #[cfg(windows)]
        let root = dunce::simplified(profile.root());
        #[cfg(not(windows))]
        let root = profile.root();
        let demo = source == root.join(DEMO);
        let example = source == root.join(EXAMPLE);
        if !source.is_dir()
            || source.to_str().is_none()
            || (root.starts_with(&source))
            || (source.starts_with(root) && !demo && !example)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid project folder",
            ));
        }
        let state = if demo {
            profile.workbench_dir()?
        } else {
            profile.private_subdir(&Path::new("projects").join(workspace_id(&source)))?
        };
        Ok(Self {
            source,
            state,
            demo,
            example,
        })
    }

    pub(crate) fn id(&self) -> String {
        workspace_id(&self.source)
    }

    fn persist(&self, profile: &TauriProfilePaths) -> io::Result<()> {
        let path = selection(profile);
        let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| {
            let mut file = options.open(&temp)?;
            file.write_all(&serde_json::to_vec(&self.source)?)?;
            file.sync_all()?;
            fs::rename(&temp, path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
}

fn switch(action: ProjectAction, window: &WebviewWindow) -> Result<(), ()> {
    let app = window.app_handle();
    let host = window.state::<DesktopHost>();
    let candidate = match action {
        ProjectAction::Open => {
            let picker = app.dialog().file().set_title("Open a MARS project folder");
            #[cfg(not(target_os = "linux"))]
            let picker = picker.set_parent(window);
            let Some(path) = picker.blocking_pick_folder() else {
                return Ok(());
            };
            path.into_path().map_err(|_| ())?
        }
        ProjectAction::Demo => demo_source(&host.profile).map_err(|_| ())?,
        ProjectAction::Example => {
            host.profile
                .private_subdir(Path::new(EXAMPLE))
                .map_err(|_| ())?;
            host.profile
                .private_subdir(Path::new("verification-host"))
                .map_err(|_| ())?;
            run_project_service(
                "verification-seed",
                Value::Null,
                app,
                &host.current_project(),
                Duration::from_secs(15),
                || host.closing.load(Ordering::Acquire),
            )
            .map_err(|_| ())?;
            host.profile.root().join(EXAMPLE)
        }
        ProjectAction::Verify => return Err(()),
    };
    let next = Project::open(&host.profile, &candidate).map_err(|_| ())?;
    let _change = host.workbench_change.lock().map_err(|_| ())?;
    let _launch = host.task_launch.write().map_err(|_| ())?;
    if next == host.current_project() {
        return Ok(());
    }
    let _cloud = host.cloud.begin_project_switch().ok_or(())?;
    let running = start(app, &next)?;
    let slot = app.state::<ManagedWorkbench>();
    let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
    if host.closing.load(Ordering::Acquire) {
        return Err(());
    }
    next.persist(&host.profile).map_err(|_| ())?;
    host.cloud.unlink_project();
    let previous = slot.replace(running);
    {
        let mut project = host.project.write().unwrap_or_else(|e| e.into_inner());
        crate::ide::stop_running(&host);
        *project = next;
        host.model_generation.fetch_add(1, Ordering::AcqRel);
    }
    drop(slot);
    drop(previous);
    if !host.closing.load(Ordering::Acquire) {
        let _ = window.eval("location.reload()");
    }
    Ok(())
}

pub(crate) fn start(app: &AppHandle, project: &Project) -> Result<WorkbenchSupervisor, ()> {
    let host = app.state::<DesktopHost>();
    if host.closing.load(Ordering::Acquire) {
        return Err(());
    }
    let mut spec = WorkbenchSpec::bun(host.resources.clone());
    let runtime = run_project_service(
        "verification-runtime",
        json!({"state": project.state, "demo": project.demo, "example": project.example}),
        app,
        project,
        Duration::from_secs(20),
        || host.closing.load(Ordering::Acquire),
    )
    .map_err(|_| ())?;
    let mut init = runtime.as_object().cloned().ok_or(())?;
    init.insert("source".into(), json!(project.source));
    init.insert("state".into(), json!(project.state));
    let providers = host.settings.providers();
    let provider_keys: serde_json::Map<_, _> = providers
        .iter()
        .filter_map(|provider| {
            host.credentials
                .get(&provider.id)
                .map(|key| (provider.env_var.clone(), json!(key)))
        })
        .collect();
    init.insert("providerKeys".into(), json!(provider_keys));
    init.insert("customProviders".into(), json!(providers.iter().filter(|p| p.env_var.starts_with("MARS_PROVIDER_")).map(|p| {
        let serialized = json!(p);
        json!({"id":p.id,"kind":serialized["kind"],"baseUrl":p.base_url,"apiKeyEnv":p.env_var,"defaultModel":p.default_model})
    }).collect::<Vec<_>>()));
    spec.init = Some(Value::Object(init));
    let running = WorkbenchSupervisor::start(spec).map_err(|_| ())?;
    let handle = app.clone();
    let watched = project.clone();
    running.on_extension_expired(move || {
        let app = handle.clone();
        let watched = watched.clone();
        let _ = handle.run_on_main_thread(move || {
            if app.state::<DesktopHost>().current_project() == watched {
                if let Some(main) = app.get_webview_window(WindowKind::Primary.label()) {
                    let _ = events::emit(&main, events::EXTENSIONS_CHANGED, ());
                }
            }
        });
    });
    Ok(running)
}

pub(crate) fn reconnect(
    window: &WebviewWindow,
    sandbox: Option<&Project>,
    update: impl FnOnce() -> Result<(), ()>,
) -> Result<(), ()> {
    let app = window.app_handle();
    let host = app.state::<DesktopHost>();
    let _change = host.workbench_change.lock().map_err(|_| ())?;
    let _launch = if sandbox.is_some() {
        host.task_launch.try_write().map_err(|_| ())?
    } else {
        host.task_launch.write().map_err(|_| ())?
    };
    let project = host.current_project();
    if sandbox.is_some_and(|expected| expected != &project || !verification::idle(window, expected))
    {
        return Err(());
    }
    let slot = app.state::<ManagedWorkbench>();
    let mut slot = slot.lock().map_err(|_| ())?;
    if host.closing.load(Ordering::Acquire) {
        return Err(());
    }
    let updated = restart(&mut slot, update, || start(app, &project));
    drop(slot);
    updated?;
    if !host.closing.load(Ordering::Acquire) {
        events::emit(window, events::WORKBENCH_CHANGED, ()).map_err(|_| ())?;
    }
    Ok(())
}

fn restart<T>(
    slot: &mut Option<T>,
    update: impl FnOnce() -> Result<(), ()>,
    start: impl FnOnce() -> Result<T, ()>,
) -> Result<(), ()> {
    drop(slot.take());
    let updated = update();
    *slot = Some(start()?);
    updated
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::TauriProfileConfig;

    #[test]
    fn demo_seeds_missing_readme_and_preserves_existing_contents() {
        let temp = tempfile::tempdir().unwrap();
        let profile = TauriProfileConfig::new(temp.path(), None, None)
            .create()
            .unwrap();
        let readme = Project::initial(&profile).unwrap().source.join("README.md");
        assert_eq!(
            fs::read_to_string(&readme).unwrap(),
            "# MARS demo project\n\nThis is a sample project you can give to the MARS agent. Try: summarize the README and suggest a next step.\n"
        );
        fs::write(&readme, "Custom instructions").unwrap();
        demo_source(&profile).unwrap();
        assert_eq!(fs::read_to_string(&readme).unwrap(), "Custom instructions");
    }

    #[test]
    fn project_selection_is_persistent_and_workbench_state_is_isolated() {
        let temp = tempfile::tempdir().unwrap();
        let profile = TauriProfileConfig::new(temp.path(), None, None)
            .create()
            .unwrap();
        let demo = Project::initial(&profile).unwrap();
        assert!(demo.demo);
        let folder = temp.path().join("test project");
        fs::create_dir(&folder).unwrap();
        let opened = Project::open(&profile, &folder).unwrap();
        assert!(!opened.demo);
        assert_ne!(opened.id(), demo.id());
        assert_ne!(opened.state, demo.state);
        opened.persist(&profile).unwrap();
        assert_eq!(Project::initial(&profile).unwrap(), opened);
        demo.persist(&profile).unwrap();
        assert_eq!(Project::initial(&profile).unwrap(), demo);
        assert!(Project::open(&profile, profile.root()).is_err());
        assert!(Project::open(&profile, temp.path()).is_err());
    }

    #[test]
    fn project_menu_routes_all_four_actions_and_rejects_unknown_actions() {
        for (action, expected) in [
            ("open-project", ProjectAction::Open),
            ("open-demo", ProjectAction::Demo),
            ("open-verification-example", ProjectAction::Example),
            ("setup-verification", ProjectAction::Verify),
        ] {
            assert_eq!(ProjectAction::parse(action), Some(expected));
        }
        assert_eq!(ProjectAction::parse("setup-verification --force"), None);
    }

    #[test]
    fn reconnect_only_succeeds_after_replacing_the_running_bridge() {
        let mut bridge = Some("old");
        assert!(restart(&mut bridge, || Ok(()), || Ok("replacement")).is_ok());
        assert_eq!(bridge, Some("replacement"));
        assert!(restart(&mut bridge, || Ok(()), || Err(())).is_err());
        assert_eq!(bridge, None);
        assert!(restart(&mut bridge, || Err(()), || Ok("restored")).is_err());
        assert_eq!(bridge, Some("restored"));
    }
}
