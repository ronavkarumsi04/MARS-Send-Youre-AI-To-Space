use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    path::{Component, Path, PathBuf},
};

pub(crate) const ELECTRON_PROFILE_NAMES: &[&str] =
    &["MARS", "mars", "Electron", "electron", "@mars/shell"];

pub struct TauriProfileConfig {
    root: PathBuf,
    electron_profiles: Vec<PathBuf>,
}

pub struct TauriProfilePaths {
    root: PathBuf,
}

impl TauriProfileConfig {
    pub fn from_env(config_dir: &Path, electron_profile_dir: Option<&Path>) -> Self {
        let mut config = Self::new(
            config_dir,
            env::var_os("MARS_TAURI_PROFILE_DIR").map(PathBuf::from),
            electron_profile_dir,
        );
        if let Some(home) = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
            let mars = PathBuf::from(home).join(".mars");
            config.electron_profiles.extend(
                ["shell", "accounts", "desktop-workbench"]
                    .iter()
                    .map(|relative| mars.join(relative)),
            );
        }
        config
    }

    pub fn new(
        config_dir: &Path,
        override_dir: Option<PathBuf>,
        electron_profile_dir: Option<&Path>,
    ) -> Self {
        let electron_profiles = ELECTRON_PROFILE_NAMES
            .iter()
            .map(|name| config_dir.join(name))
            .chain(electron_profile_dir.map(Path::to_path_buf))
            .collect();
        Self {
            root: override_dir.unwrap_or_else(|| config_dir.join("mars-tauri-profile")),
            electron_profiles,
        }
    }

    pub fn ensure_isolated_from_electron(&self) -> io::Result<PathBuf> {
        let root = normalize(&self.root)?;
        for electron in &self.electron_profiles {
            let electron = normalize(electron)?;
            if contains(&root, &electron) || contains(&electron, &root) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Tauri and Electron profile paths must not overlap",
                ));
            }
        }
        Ok(root)
    }

    pub fn create(&self) -> io::Result<TauriProfilePaths> {
        let root = self.ensure_isolated_from_electron()?;
        create_private_dir(&root)?;
        Ok(TauriProfilePaths { root })
    }
}

impl TauriProfilePaths {
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn attached_dir(&self, connection: &Path) -> io::Result<PathBuf> {
        let connection = normalize(connection)?;
        let id = format!(
            "{:x}",
            Sha256::digest(connection.as_os_str().as_encoded_bytes())
        );
        self.private_subdir(&Path::new("attached").join(id))
    }

    pub fn workbench_dir(&self) -> io::Result<PathBuf> {
        self.private_subdir(Path::new("workbench"))
    }

    pub(crate) fn private_subdir(&self, path: &Path) -> io::Result<PathBuf> {
        let mut directory = self.root.clone();
        for component in path.components() {
            let Component::Normal(part) = component else {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Invalid profile subdirectory",
                ));
            };
            directory.push(part);
            create_private_dir(&directory)?;
        }
        Ok(directory)
    }
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(not(windows))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(not(windows))]
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    #[cfg(not(windows))]
    builder.create(path)?;
    #[cfg(windows)]
    {
        use std::{os::windows::process::CommandExt, process::Command};
        let spec = crate::workbench::WorkbenchSpec::bun(crate::workbench_resources()?);
        let status = Command::new(spec.program)
            .current_dir(spec.cwd)
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .args(["--no-env-file", "-e", r#"
                import { ensurePrivateStateDirectory } from "./packages/contracts/src/private-state.ts";
                if (!await ensurePrivateStateDirectory(process.argv.at(-1))) process.exit(1);
            "#, "--"])
            .arg(dunce::simplified(path))
            .status()?;
        if !status.success() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Cannot secure Windows profile directory",
            ));
        }
    }
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || fs::canonicalize(path)? != path {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Profile subdirectory must not be redirected",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o777 != 0o700 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Tauri profile directories must have mode 0700",
            ));
        }
    }
    Ok(())
}

fn normalize(path: &Path) -> io::Result<PathBuf> {
    if path.as_os_str().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Empty profile path",
        ));
    }
    let absolute = std::path::absolute(path)?;
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => {}
            _ => normalized.push(component),
        }
        if !normalized.has_root() {
            continue;
        }
        match fs::canonicalize(&normalized) {
            Ok(canonical) => normalized = canonical,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                match fs::symlink_metadata(&normalized) {
                    Err(missing) if missing.kind() == io::ErrorKind::NotFound => {}
                    _ => return Err(error),
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(normalized)
}

pub(crate) fn contains(ancestor: &Path, descendant: &Path) -> bool {
    #[cfg(not(any(windows, target_os = "macos")))]
    return descendant.starts_with(ancestor);

    #[cfg(any(windows, target_os = "macos"))]
    {
        let mut descendant = descendant.components();
        ancestor.components().all(|part| {
            descendant.next().is_some_and(|other| {
                part == other
                    || part.as_os_str().to_string_lossy().to_uppercase()
                        == other.as_os_str().to_string_lossy().to_uppercase()
            })
        })
    }
}
