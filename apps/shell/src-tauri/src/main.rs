#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
use std::{env, path::Path};

#[cfg(target_os = "linux")]
fn default_to_non_dmabuf(drm: &Path, disable_set: bool, force_set: bool) -> bool {
    !disable_set && !force_set && matches!(drm.try_exists(), Ok(false))
}

fn main() {
    #[cfg(target_os = "linux")]
    if default_to_non_dmabuf(
        Path::new("/dev/dri"),
        env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some(),
        env::var_os("WEBKIT_FORCE_DMABUF_RENDERER").is_some(),
    ) {
        // Set WebKit's startup option before GTK or any worker threads start.
        env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    mars_shell_tauri::run();
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn non_dmabuf_default_only_without_drm_or_an_explicit_preference() {
    let drm = tempfile::tempdir().unwrap();
    let missing = drm.path().join("missing");
    assert!(default_to_non_dmabuf(&missing, false, false));
    assert!(!default_to_non_dmabuf(drm.path(), false, false));
    assert!(!default_to_non_dmabuf(&missing, true, false));
    assert!(!default_to_non_dmabuf(&missing, false, true));
}
