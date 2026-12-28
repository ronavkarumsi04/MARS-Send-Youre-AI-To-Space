use crate::{
    authority::WindowKind,
    commands::{payload, permits, DesktopHost},
    errors::{DesktopHostTransportError, TransportCode},
    events, extensions,
    project::ProjectAction,
};
use serde_json::Value;
use std::{
    fs::{self, OpenOptions},
    path::Path,
    sync::atomic::Ordering,
    time::Duration,
};
use tauri::{
    ipc::Request,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    webview::NewWindowResponse,
    Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};

pub(crate) const ADAPTER: &str = include_str!("../desktop-adapter.js");

pub(crate) fn secondary_window<'a>(
    app: &'a tauri::AppHandle,
    kind: WindowKind,
    directory: std::path::PathBuf,
) -> WebviewWindowBuilder<'a, Wry, tauri::AppHandle> {
    let builder = WebviewWindowBuilder::new(app, kind.label(), WebviewUrl::App(kind.page().into()))
        .devtools(false)
        .on_navigation(move |url| kind.allows_url(url))
        .on_new_window(|_, _| NewWindowResponse::Deny);
    #[cfg(not(target_os = "macos"))]
    return builder.data_directory(directory);
    #[cfg(target_os = "macos")]
    {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(directory.as_os_str().as_encoded_bytes());
        builder.profile_identifier(hash[..16].try_into().unwrap())
    }
}

pub(crate) fn prepare_intro(root: &Path) {
    let is_new = fs::read_dir(root).is_ok_and(|mut entries| entries.next().is_none());
    if is_new {
        let _ = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(root.join("welcome-intro.pending"));
    }
}

pub(crate) fn has_native_menu(os: &str) -> bool {
    os == "macos"
}

pub(crate) fn desktop_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<Wry>> {
    let open = MenuItem::with_id(
        app,
        "open-project",
        "Open Project Folder…",
        true,
        Some("CmdOrCtrl+O"),
    )?;
    let demo = MenuItem::with_id(app, "open-demo", "Open Demo Project", true, None::<&str>)?;
    let example = MenuItem::with_id(
        app,
        "open-verification-example",
        "Open Verification Example",
        true,
        None::<&str>,
    )?;
    let setup = MenuItem::with_id(
        app,
        "setup-verification",
        "Set Up Verification Sandbox…",
        true,
        None::<&str>,
    )?;
    let project = Submenu::with_items(app, "Project", true, &[&open, &demo, &example, &setup])?;
    let replay = MenuItem::with_id(app, "mars-replay", "Replay Welcome", true, None::<&str>)?;
    let sample = MenuItem::with_id(app, "mars-sample", "Recorded Sample", true, None::<&str>)?;
    let add = MenuItem::with_id(
        app,
        extensions::ADD_MENU,
        "Add Verified Extension…",
        true,
        None::<&str>,
    )?;
    let remove = MenuItem::with_id(
        app,
        extensions::REMOVE_MENU,
        "Remove Project Extension…",
        true,
        None::<&str>,
    )?;
    let help = Submenu::with_items(app, "Help", true, &[&replay, &sample, &add, &remove])?;
    let [undo, redo] = NATIVE_EDIT
        .map(|(id, label, shortcut)| MenuItem::with_id(app, id, label, true, Some(shortcut)));
    let [cut, copy, paste, select_all] =
        NATIVE_CLIPBOARD.map(|(label, item)| item(app, Some(label)));
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[&undo?, &redo?, &cut?, &copy?, &paste?, &select_all?],
    )?;
    // macOS reserves the first submenu for the application itself.
    let application = Submenu::with_items(
        app,
        &app.package_info().name,
        true,
        &[
            &PredefinedMenuItem::about(
                app,
                Some("About MARS"),
                Some(tauri::menu::AboutMetadata {
                    name: Some(app.package_info().name.clone()),
                    version: Some(app.package_info().version.to_string()),
                    ..Default::default()
                }),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("Hide MARS"))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("Quit MARS"))?,
        ],
    )?;
    Menu::with_items(app, &[&application, &project, &edit, &help])
}

const NATIVE_EDIT: [(&str, &str, &str); 2] = [
    ("undo", "Undo", "CmdOrCtrl+Z"),
    ("redo", "Redo", "CmdOrCtrl+Shift+Z"),
];

type NativeEditRole = fn(&tauri::AppHandle, Option<&str>) -> tauri::Result<PredefinedMenuItem<Wry>>;

const NATIVE_CLIPBOARD: [(&str, NativeEditRole); 4] = [
    ("Cut", PredefinedMenuItem::cut),
    ("Copy", PredefinedMenuItem::copy),
    ("Paste", PredefinedMenuItem::paste),
    ("Select All", PredefinedMenuItem::select_all),
];

fn edit_event(action: &str) -> Option<&'static str> {
    match action {
        "undo" => Some("undo"),
        "redo" => Some("redo"),
        _ => None,
    }
}

pub(crate) fn native_action(window: &WebviewWindow, action: &str) {
    if let Some(edit) = edit_event(action) {
        #[cfg(target_os = "macos")]
        for kind in [WindowKind::Settings, WindowKind::Login] {
            if let Some(focused) = window.app_handle().get_webview_window(kind.label()) {
                if focused.is_focused().unwrap_or(false)
                    && focused.url().is_ok_and(|url| kind.allows_url(&url))
                {
                    let _ = focused.eval(match edit {
                        "undo" => "document.execCommand('undo')",
                        _ => "document.execCommand('redo')",
                    });
                    return;
                }
            }
        }
        if window.is_focused().unwrap_or(false) && permits(window, WindowKind::Primary, true, false)
        {
            let _ = events::emit(window, events::IDE_EDIT, edit);
        }
        return;
    }
    if permits(window, WindowKind::Primary, true, false) {
        match action {
            "mars-replay" => {
                let _ = replay(window);
            }
            "mars-sample" => {
                let _ = events::emit(window, events::HELP_RECORDED_SAMPLE, ());
            }
            _ => {
                if let Some(project) = ProjectAction::parse(action) {
                    project.dispatch(window.clone());
                } else {
                    extensions::native_action(window, action);
                }
            }
        }
    }
}

fn replay(window: &WebviewWindow) -> tauri::Result<()> {
    let host = window.state::<DesktopHost>();
    let ticket = host
        .welcome
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .start(true);
    if let Some(ticket) = ticket {
        watchdog(window, ticket, false);
        events::emit(window, events::HELP_REPLAY_INTRO, ())
    } else {
        Ok(())
    }
}

const INTRO_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(crate) struct Welcome {
    ticket: u64,
    active: bool,
    claimed: bool,
    presented: bool,
}

impl Welcome {
    fn start(&mut self, replay: bool) -> Option<u64> {
        if self.active {
            return None;
        }
        self.ticket = self.ticket.wrapping_add(1);
        self.active = true;
        self.claimed = replay;
        self.presented = false;
        Some(self.ticket)
    }

    fn claim(&mut self) -> bool {
        if !self.active || self.claimed {
            return false;
        }
        self.claimed = true;
        true
    }

    fn present(&mut self) -> Option<u64> {
        if !self.active || !self.claimed || self.presented {
            return None;
        }
        self.ticket = self.ticket.wrapping_add(1);
        self.presented = true;
        Some(self.ticket)
    }

    fn expire(&mut self, ticket: u64) -> bool {
        if !self.active || self.ticket != ticket {
            return false;
        }
        self.active = false;
        true
    }

    fn finish(&mut self) -> bool {
        if !self.claimed {
            return false;
        }
        self.active = false;
        std::mem::take(&mut self.claimed)
    }
}

fn intro_pending(app: &tauri::AppHandle) -> bool {
    app.state::<DesktopHost>()
        .profile
        .root()
        .join("welcome-intro.pending")
        .is_file()
}

pub(crate) fn begin_startup(app: &tauri::AppHandle) -> Option<u64> {
    if !intro_pending(app) {
        return None;
    }
    app.state::<DesktopHost>()
        .welcome
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .start(false)
}

pub(crate) fn primary_visible_at_start(needs_login: bool, intro_pending: bool, os: &str) -> bool {
    // A hidden WebKitGTK view cannot tick the welcome renderer's animation frames.
    !needs_login && (!intro_pending || os == "linux")
}

pub(crate) fn show_primary_when_ready(window: &WebviewWindow) {
    if window.is_visible().unwrap_or(false) {
        return;
    }
    let welcome = begin_startup(window.app_handle());
    if primary_visible_at_start(false, welcome.is_some(), std::env::consts::OS) {
        let _ = window.show();
    }
    if let Some(ticket) = welcome {
        startup_watchdog(window, ticket);
    }
}

pub(crate) fn startup_watchdog(window: &WebviewWindow, ticket: u64) {
    watchdog(window, ticket, true);
}

fn watchdog(window: &WebviewWindow, ticket: u64, show: bool) {
    let window = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(INTRO_TIMEOUT);
        let main = window.clone();
        let _ = window.run_on_main_thread(move || {
            let host = main.state::<DesktopHost>();
            if host
                .welcome
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .expire(ticket)
                && show
                && !host.closing.load(Ordering::Acquire)
                && host.account.permits_primary()
                && !main.is_visible().unwrap_or(false)
            {
                let _ = main.show();
                let _ = main.set_focus();
            }
        });
    });
}

pub(crate) fn open_settings(primary: &WebviewWindow) -> tauri::Result<()> {
    let kind = WindowKind::Settings;
    let app = primary.app_handle();
    if let Some(window) = app.get_webview_window(kind.label()) {
        return window.set_focus();
    }
    let directory = app
        .state::<DesktopHost>()
        .profile
        .private_subdir(Path::new("settings-webview"))?;
    secondary_window(app, kind, directory)
        .title("MARS Model Settings")
        .inner_size(760.0, 640.0)
        .parent(primary)?
        .initialization_script(ADAPTER)
        .build()?;
    Ok(())
}

#[tauri::command]
pub(crate) fn welcome_claim(window: WebviewWindow) -> bool {
    if !permits(&window, WindowKind::Primary, true, false) {
        return false;
    }
    let host = window.state::<DesktopHost>();
    intro_pending(window.app_handle())
        && host
            .welcome
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .claim()
}

#[tauri::command]
pub(crate) fn welcome_present(window: WebviewWindow) {
    if permits(&window, WindowKind::Primary, true, false) {
        let host = window.state::<DesktopHost>();
        let ticket = host
            .welcome
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .present();
        if let Some(ticket) = ticket {
            let _ = window.show();
            let _ = window.set_focus();
            watchdog(&window, ticket, true);
        }
    }
}

#[tauri::command]
pub(crate) fn welcome_finish(window: WebviewWindow) {
    if !permits(&window, WindowKind::Primary, true, false) {
        return;
    }
    let host = window.state::<DesktopHost>();
    if host
        .welcome
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .finish()
    {
        let _ = window.show();
        let root = host.profile.root();
        let _ = std::fs::rename(
            root.join("welcome-intro.pending"),
            root.join("welcome-intro.seen"),
        );
    }
}

const MENU_ACTIONS: &[&str] = &[
    "open-project",
    "open-demo",
    "open-verification-example",
    "setup-verification",
    "model-settings",
    "close-window",
    "undo",
    "redo",
    "cut",
    "copy",
    "paste",
    "select-all",
    "replay-intro",
];

#[tauri::command]
pub(crate) fn menu_act(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<(), DesktopHostTransportError> {
    if !permits(&window, WindowKind::Primary, true, false) {
        return Err(TransportCode::Refused.into());
    }
    let Some(action) = payload(&request)
        .and_then(Value::as_str)
        .filter(|action| MENU_ACTIONS.contains(action))
    else {
        return Err(TransportCode::Refused.into());
    };
    let run = window.clone();
    if let Some(project) = ProjectAction::parse(action) {
        project.dispatch(run);
        return Ok(());
    }
    let work = match action {
        "model-settings" => window.run_on_main_thread(move || {
            let _ = open_settings(&run);
        }),
        "close-window" => window.run_on_main_thread(move || {
            let _ = run.close();
        }),
        action @ ("undo" | "redo") => events::emit(&window, events::IDE_EDIT, edit_event(action)),
        "cut" => window.eval("document.execCommand('cut')"),
        "copy" => window.eval("document.execCommand('copy')"),
        "paste" => window.eval("document.execCommand('paste')"),
        "select-all" => window.eval("document.execCommand('selectAll')"),
        "replay-intro" => replay(&window),
        _ => return Err(TransportCode::Refused.into()),
    };
    work.map_err(|_| TransportCode::Internal.into())
}

#[cfg(test)]
mod tests {
    use super::{
        edit_event, has_native_menu, primary_visible_at_start, Welcome, NATIVE_CLIPBOARD,
        NATIVE_EDIT,
    };

    #[test]
    fn native_menu_is_only_installed_on_macos() {
        assert!(has_native_menu("macos"));
        assert!(!has_native_menu("linux"));
        assert!(!has_native_menu("windows"));
    }

    #[test]
    fn mac_edit_menu_routes_undo_and_redo_to_the_ide() {
        assert_eq!(
            NATIVE_EDIT,
            [
                ("undo", "Undo", "CmdOrCtrl+Z"),
                ("redo", "Redo", "CmdOrCtrl+Shift+Z"),
            ]
        );
        for (id, _, _) in NATIVE_EDIT {
            assert_eq!(edit_event(id), Some(id));
        }
        assert_eq!(edit_event("redo-all"), None);
    }

    #[test]
    fn mac_edit_menu_includes_native_clipboard_items() {
        assert_eq!(
            NATIVE_CLIPBOARD.map(|(label, _)| label),
            ["Cut", "Copy", "Paste", "Select All"]
        );
    }

    #[test]
    fn linux_shows_the_pending_intro_without_bypassing_login() {
        for os in ["linux", "macos", "windows"] {
            assert!(primary_visible_at_start(false, false, os));
            assert!(!primary_visible_at_start(true, false, os));
            assert!(!primary_visible_at_start(true, true, os));
            assert_eq!(primary_visible_at_start(false, true, os), os == "linux");
        }
    }

    #[test]
    fn startup_watchdog_releases_a_welcome_without_a_renderer_claim() {
        let mut welcome = Welcome::default();
        let startup = welcome.start(false).unwrap();
        assert!(!welcome.finish());
        assert!(welcome.expire(startup));
        assert!(!welcome.claim());
        assert!(welcome.start(true).is_some());
    }

    #[test]
    fn presentation_and_replay_invalidate_stale_watchdogs() {
        let mut welcome = Welcome::default();
        let startup = welcome.start(false).unwrap();
        assert!(welcome.claim());
        let playback = welcome.present().unwrap();
        assert!(!welcome.expire(startup));
        assert!(welcome.finish());
        let replay = welcome.start(true).unwrap();
        assert!(!welcome.expire(playback));
        assert!(welcome.expire(replay));
    }
}
