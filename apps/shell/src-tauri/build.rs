use std::{env, path::PathBuf, process::Command};

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "workbench_rpc",
            "assistant_request",
            "assistant_setup",
            "team_chat_call",
            "patch_handoff_save",
            "ide_call",
            "pilot_diagnostics_request",
            "welcome_claim",
            "welcome_present",
            "welcome_finish",
            "menu_act",
            "extensions_call",
            "account_call",
            "cloud_request",
            "model_settings_close",
            "model_settings_has_key",
            "model_settings_set_key",
            "model_settings_open_key_page",
            "model_settings_list_providers",
            "model_settings_set_active_chat_provider",
            "model_settings_add_custom_provider",
            "model_settings_remove_custom_provider",
            "login_submit",
            "profile_electron_import_status",
            "profile_import_electron",
        ]),
    ))
    .expect("could not build DesktopHost permissions");
    if env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some()
        || env::var("PROFILE").as_deref() == Ok("release")
    {
        for path in [
            "../scripts",
            "../src/runtime",
            "../src/main",
            "../src/shared",
            "../src/gen-ui",
            "service-bridge.ts",
            "verification-service.ts",
            "cloud-service.ts",
            "../../../bun.lock",
            "../../../packages",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        // Cargo puts build script output in <profile>/build/<crate and hash>/out.
        let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
        let target = out
            .ancestors()
            .find(|dir| dir.ends_with("build"))
            .and_then(|dir| dir.parent())
            .expect("missing Cargo build directory");
        let status = Command::new("bun")
            .args(["../scripts/package.ts", "--stage-tauri"])
            .arg(target)
            .status()
            .expect("could not run Bun to stage the workbench");
        assert!(status.success(), "could not stage the Tauri workbench");
        let status = Command::new("bun")
            .args(["build", "--target=bun", "service-bridge.ts", "--outfile"])
            .arg(target.join("workbench/desktop-service.js"))
            .status()
            .expect("could not run Bun to stage the desktop service");
        assert!(
            status.success(),
            "could not stage the Tauri desktop service"
        );
    }
}
