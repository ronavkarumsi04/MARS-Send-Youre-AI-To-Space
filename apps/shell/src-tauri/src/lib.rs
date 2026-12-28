mod account;
mod assistant;
pub mod authority;
mod cloud;
mod commands;
mod diagnostics;
pub mod errors;
pub mod events;
mod extensions;
pub mod history;
mod ide;
pub mod keychain;
pub mod profile;
mod project;
mod settings;
mod verification;
mod windows;
pub mod workbench;

use profile::TauriProfileConfig;
use std::{
    io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{webview::NewWindowResponse, Manager, RunEvent, WebviewWindowBuilder, WindowEvent};
use workbench::{WorkbenchSpec, WorkbenchSupervisor};

type ManagedWorkbench = Mutex<Option<WorkbenchSupervisor>>;

pub fn run() {
    let mut builder = tauri::Builder::default();
    if windows::has_native_menu(std::env::consts::OS) {
        builder = builder.menu(windows::desktop_menu);
    }
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .manage(ManagedWorkbench::default())
        .invoke_handler(tauri::generate_handler![
            commands::workbench_rpc,
            commands::team_chat_call,
            commands::patch_handoff_save,
            assistant::assistant_request,
            assistant::assistant_setup,
            ide::ide_call,
            diagnostics::pilot_diagnostics_request,
            account::account_call,
            cloud::cloud_request,
            account::login_submit,
            extensions::extensions_call,
            windows::welcome_claim,
            windows::welcome_present,
            windows::welcome_finish,
            windows::menu_act,
            settings::model_settings_close,
            settings::model_settings_has_key,
            settings::model_settings_set_key,
            settings::model_settings_open_key_page,
            settings::model_settings_list_providers,
            settings::model_settings_set_active_chat_provider,
            settings::model_settings_add_custom_provider,
            settings::model_settings_remove_custom_provider,
        ])
        .setup(|app| {
            #[cfg(not(target_os = "macos"))]
            initialize_host(app)?;
            let webview_data = app.state::<WebviewData>().0.clone();
            let main = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, "Main window is not configured")
                })?;
            let needs_login = !app
                .state::<commands::DesktopHost>()
                .account
                .permits_primary();
            let welcome = (!needs_login)
                .then(|| windows::begin_startup(app.handle()))
                .flatten();
            let dev_url = app.config().build.dev_url.clone();
            let window = WebviewWindowBuilder::from_config(app, main)?;
            #[cfg(not(target_os = "macos"))]
            let window = window.data_directory(webview_data);
            #[cfg(target_os = "macos")]
            let window = if objc2::available!(macos = 14.0) {
                use sha2::{Digest, Sha256};
                let hash = Sha256::digest(webview_data.as_os_str().as_encoded_bytes());
                window.profile_identifier(hash[..16].try_into().unwrap())
            } else {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "The Tauri pilot requires macOS 14 or later for isolated persistent profiles",
                )
                .into());
            };
            let primary = window
                .visible(windows::primary_visible_at_start(
                    needs_login,
                    welcome.is_some(),
                    std::env::consts::OS,
                ))
                .initialization_script(windows::ADAPTER)
                .devtools(false)
                .on_navigation(move |url| {
                    authority::WindowKind::Primary.allows_url(url)
                        || (url.host_str().is_some_and(|host| {
                            matches!(host, "localhost" | "127.0.0.1" | "[::1]")
                        }) && matches!(url.scheme(), "http" | "https")
                            && allowed_navigation(url, dev_url.as_ref()))
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            if needs_login {
                let _ = account::open_login(&primary, false)?;
            } else if let Some(ticket) = welcome {
                windows::startup_watchdog(&primary, ticket);
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            if let Some(main) = app.get_webview_window(authority::WindowKind::Primary.label()) {
                windows::native_action(&main, event.id().as_ref());
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && matches!(
                    event,
                    WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                )
            {
                shutdown(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("could not build the MARS Tauri shell");
    // Overlap workbench startup with AppKit launch, but create windows only in setup.
    #[cfg(target_os = "macos")]
    initialize_host(&app).expect("could not initialize the MARS desktop host");
    app.run(|app, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            shutdown(app);
        }
    });
}

struct WebviewData(PathBuf);

fn initialize_host(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config_dir = app.path().config_dir()?;
    let profile = TauriProfileConfig::from_env(&config_dir, None).create()?;
    windows::prepare_intro(profile.root());
    let webview_data = profile.private_subdir(Path::new("webview"))?;
    let project = project::Project::initial(&profile)?;
    let resources = workbench_resources()?;
    app.manage(commands::DesktopHost::new(
        profile,
        resources,
        project.clone(),
    ));
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let handle = app.handle().clone();
        let startup =
            tauri::async_runtime::spawn_blocking(move || start_workbench(&handle, &project));
        let handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            let result = startup.await.unwrap_or(Err(()));
            let host = handle.state::<commands::DesktopHost>();
            let _ = host.initial_workbench.set(result);
            if result.is_err() && !host.closing.load(std::sync::atomic::Ordering::Acquire) {
                eprintln!("Could not start the MARS Workbench");
                handle.exit(1);
            }
        });
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        start_workbench(app.handle(), &project)
            .map_err(|_| io::Error::other("Could not start the MARS Workbench"))?;
        let _ = app
            .state::<commands::DesktopHost>()
            .initial_workbench
            .set(Ok(()));
    }

    app.manage(WebviewData(webview_data));
    Ok(())
}

fn start_workbench(app: &tauri::AppHandle, project: &project::Project) -> Result<(), ()> {
    // Keychain prompts must not hold the lock needed by shutdown.
    let spec = project::prepare(app, project)?;
    let slot = app.state::<ManagedWorkbench>();
    let mut slot = slot.lock().map_err(|_| ())?;
    *slot = Some(project::start_prepared(app, project, spec)?);
    Ok(())
}

fn shutdown(app: &tauri::AppHandle) {
    let host = app.state::<commands::DesktopHost>();
    if !host.closing.swap(true, std::sync::atomic::Ordering::AcqRel) {
        host.model_generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    }
    ide::stop_running(&host);
    let workbench = app
        .state::<ManagedWorkbench>()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    if let Some(mut workbench) = workbench {
        if let Err(error) = workbench.stop() {
            eprintln!("Could not stop the MARS workbench: {error}");
        }
    }
}

fn allowed_navigation(url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
    ) && url.port().is_none()
    {
        return true;
    }
    cfg!(all(debug_assertions, not(feature = "custom-protocol")))
        && matches!(url.scheme(), "http" | "https")
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        && dev_url.is_some_and(|dev| dev.origin() == url.origin())
}

#[test]
fn only_the_configured_loopback_origin_is_allowed_in_development() {
    let dev = tauri::Url::parse("http://127.0.0.1:1430").unwrap();
    let allowed = |url| allowed_navigation(&tauri::Url::parse(url).unwrap(), Some(&dev));
    assert!(allowed("tauri://localhost/"));
    assert_eq!(
        allowed("http://127.0.0.1:1430/index.html"),
        cfg!(all(debug_assertions, not(feature = "custom-protocol")))
    );
    assert!(!allowed("http://127.0.0.1:1431"));
    assert!(!allowed("https://example.org"));
    assert!(!allowed_navigation(&dev, None));
}

fn workbench_resources() -> io::Result<PathBuf> {
    if cfg!(all(debug_assertions, not(feature = "custom-protocol"))) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .canonicalize();
    }
    let executable = std::env::current_exe()?;
    #[cfg(target_os = "macos")]
    if let Some(dir) = executable
        .parent()
        .filter(|dir| dir.ends_with("Contents/MacOS"))
    {
        return Ok(dir.with_file_name("Resources").join("workbench"));
    }
    Ok(executable.with_file_name("workbench"))
}
