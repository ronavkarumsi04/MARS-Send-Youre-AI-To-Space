mod chromium;
#[cfg(test)]
mod tests;

use crate::{
    authority::WindowKind,
    commands::{permits, DesktopHost},
    history::{self, Chat},
    profile::{contains, ELECTRON_PROFILE_NAMES},
    project::{workspace_id, DEMO},
    settings::{self, Preferences},
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{Manager, WebviewWindow};

const HISTORY: &str = "assistant-history";
const UI_PREFS: &str = "electron-ui-preferences.json";
const MODEL_PREFS: &str = "model-settings.json";
const MAX_SETTINGS_BYTES: u64 = 64 * 1024;
static PROFILE_ACCESS: Mutex<()> = Mutex::new(());

pub(crate) fn profile_access() -> MutexGuard<'static, ()> {
    PROFILE_ACCESS.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MigrationError {
    Forbidden,
    ElectronNotFound,
    ElectronRunning,
    ElectronNeedsRecovery,
    InvalidElectronProfile,
    DestinationUnavailable,
    RollbackFailed,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ElectronImportRequest {}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectronImportStatus {
    state: SourceState,
    ui_preferences: Option<UiPreferences>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum SourceState {
    NotFound,
    ElectronRunning,
    Ready,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectronImportResult {
    chats_imported: usize,
    forks_imported: usize,
    masks_imported: usize,
    layout_imported: bool,
    model_settings_imported: bool,
    ui_preferences: Option<UiPreferences>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Appearance {
    Light,
    Dark,
    Mars,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum UiMod {
    Compact,
    Focus,
    Midnight,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct UiPreferences {
    appearance: Appearance,
    #[serde(default)]
    mods: Vec<UiMod>,
}

#[derive(Deserialize, Serialize)]
struct Layout {
    schema_version: u32,
    window: WindowSize,
}

#[derive(Deserialize, Serialize)]
struct WindowSize {
    width: u32,
    height: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelSelection {
    version: u32,
    active_chat_provider: Option<String>,
}

#[derive(Deserialize)]
struct CustomProviders {
    version: u32,
    providers: Vec<ElectronProvider>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElectronProvider {
    id: String,
    label: String,
    kind: String,
    base_url: String,
    default_model: String,
}

type Result<T> = std::result::Result<T, MigrationError>;

struct Source {
    root: PathBuf,
    shell: PathBuf,
}

impl Source {
    fn locate(config: &Path, home: &Path) -> Result<Option<Self>> {
        let shell = home.join(".mars").join("shell");
        for name in ELECTRON_PROFILE_NAMES {
            let root = config.join(name);
            if checked_dir(&root).map_err(|_| MigrationError::InvalidElectronProfile)?
                && [
                    "SingletonLock",
                    "SingletonSocket",
                    "SingletonCookie",
                    "LOCK",
                    HISTORY,
                    "Local Storage",
                    "local-workbench",
                ]
                .iter()
                .any(|name| entry_exists(&root.join(name)).unwrap_or(true))
            {
                return Ok(Some(Self { root, shell }));
            }
        }
        Ok(None)
    }

    fn ensure_stopped(&self, running: &impl Fn() -> bool) -> Result<()> {
        for name in [
            "SingletonLock",
            "SingletonSocket",
            "SingletonCookie",
            "LOCK",
        ] {
            if entry_exists(&self.root.join(name))
                .map_err(|_| MigrationError::InvalidElectronProfile)?
            {
                return Err(MigrationError::ElectronRunning);
            }
        }
        if running() {
            return Err(MigrationError::ElectronRunning);
        }
        Ok(())
    }
}

fn electron_running() -> bool {
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_exe(UpdateKind::OnlyIfNotSet),
    );
    system.processes().values().any(|process| {
        if process.pid().as_u32() == std::process::id() {
            return false;
        }
        let is_electron = |name: &std::ffi::OsStr| {
            let name = name.to_string_lossy().to_ascii_lowercase();
            matches!(
                name.strip_suffix(".exe").unwrap_or(&name),
                "electron" | "mars" | "mars shell" | "mars-shell"
            ) || (name.starts_with("mars-") && name.ends_with(".appimage"))
        };
        is_electron(process.name())
            || process
                .exe()
                .and_then(Path::file_name)
                .is_some_and(is_electron)
    })
}

fn metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn entry_exists(path: &Path) -> io::Result<bool> {
    metadata(path).map(|entry| entry.is_some())
}

fn invalid_path() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Unexpected profile entry type or link",
    )
}

fn checked_dir(path: &Path) -> io::Result<bool> {
    match metadata(path)? {
        None => Ok(false),
        Some(entry) if entry.is_dir() => Ok(true),
        _ => Err(invalid_path()),
    }
}

fn checked_file(path: &Path) -> io::Result<Option<fs::Metadata>> {
    let Some(entry) = metadata(path)? else {
        return Ok(None);
    };
    if !entry.is_file() {
        return Err(invalid_path());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if entry.nlink() != 1 {
            return Err(invalid_path());
        }
    }
    Ok(Some(entry))
}

fn read_json<T: DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    let Some(entry) = checked_file(path)? else {
        return Ok(None);
    };
    if entry.len() > MAX_SETTINGS_BYTES {
        return Err(invalid_path());
    }
    let mut data = Vec::new();
    fs::File::open(path)?
        .take(MAX_SETTINGS_BYTES + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > MAX_SETTINGS_BYTES {
        return Err(invalid_path());
    }
    serde_json::from_slice(&data).map(Some).map_err(Into::into)
}

fn source_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    read_json(path).map_err(|_| MigrationError::InvalidElectronProfile)
}

fn sidecars_clean(path: &Path) -> io::Result<bool> {
    for suffix in ["-wal", "-journal", "-shm"] {
        let candidate = path.with_file_name(format!(
            "{}{suffix}",
            path.file_name().ok_or_else(invalid_path)?.to_string_lossy()
        ));
        if checked_file(&candidate)?.is_some_and(|entry| suffix != "-shm" && entry.len() != 0) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn immutable_db(path: &Path) -> Result<Connection> {
    if !sidecars_clean(path).map_err(|_| MigrationError::InvalidElectronProfile)? {
        return Err(MigrationError::ElectronNeedsRecovery);
    }
    #[cfg(windows)]
    let path = dunce::simplified(path);
    let mut uri =
        tauri::Url::from_file_path(path).map_err(|_| MigrationError::InvalidElectronProfile)?;
    uri.set_query(Some("mode=ro&immutable=1"));
    let db = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| MigrationError::InvalidElectronProfile)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")
        .map_err(|_| MigrationError::InvalidElectronProfile)?;
    Ok(db)
}

fn has_table(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT 1 FROM sqlite_schema WHERE name=?1 AND type='table'",
        [table],
        |_| Ok(()),
    )
    .optional()
    .map(|found| found.is_some())
}

fn sensitive_field(name: &str) -> bool {
    let name: String = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    [
        "apikey",
        "token",
        "secret",
        "password",
        "credential",
        "keychain",
        "authorization",
        "cookie",
        "signin",
    ]
    .iter()
    .any(|part| name.contains(part))
}

fn strip_fields(value: &mut Value, clean: &impl Fn(&str) -> Result<String>) -> Result<()> {
    match value {
        Value::String(text) => *text = clean(text)?,
        Value::Array(values) => {
            for value in values {
                strip_fields(value, clean)?;
            }
        }
        Value::Object(fields) => {
            for (key, mut value) in std::mem::take(fields) {
                if !sensitive_field(&key) && history::redact(&key, &[]) == key {
                    strip_fields(&mut value, clean)?;
                    fields.insert(key, value);
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn copy_history(
    db: &Connection,
    tx: &Transaction<'_>,
    out: &mut ElectronImportResult,
) -> Result<()> {
    let source_error = |_| MigrationError::InvalidElectronProfile;
    let target_error = |_| MigrationError::DestinationUnavailable;
    let has_masks = has_table(db, "chat_masks").map_err(source_error)?;
    let mut masks = has_masks
        .then(|| db.prepare("SELECT masked FROM chat_masks WHERE digest=?1"))
        .transpose()
        .map_err(source_error)?;
    let masks_ref = std::cell::RefCell::new(masks.as_mut());
    let clean = |text: &str| -> Result<String> {
        let digest = format!("{:x}", Sha256::digest(text.as_bytes()));
        let projected = match masks_ref.borrow_mut().as_mut() {
            Some(stmt) => stmt
                .query_row([digest], |row| row.get::<_, String>(0))
                .optional()
                .map_err(source_error)?,
            None => None,
        };
        Ok(history::redact(projected.as_deref().unwrap_or(text), &[]))
    };
    if has_table(db, "chats").map_err(source_error)? {
        let mut read = db
            .prepare("SELECT id,data FROM chats ORDER BY seq")
            .map_err(source_error)?;
        let mut rows = read.query([]).map_err(source_error)?;
        let mut insert = tx
            .prepare("INSERT INTO chats(id,data) VALUES (?1,?2) ON CONFLICT(id) DO NOTHING")
            .map_err(target_error)?;
        while let Some(row) = rows.next().map_err(source_error)? {
            let id: String = row.get(0).map_err(source_error)?;
            let data: String = row.get(1).map_err(source_error)?;
            let mut chat: Chat =
                serde_json::from_str(&data).map_err(|_| MigrationError::InvalidElectronProfile)?;
            chat.validate()
                .map_err(|_| MigrationError::InvalidElectronProfile)?;
            if chat.id != id {
                return Err(MigrationError::InvalidElectronProfile);
            }
            chat.title = clean(&chat.title)?;
            for message in &mut chat.messages {
                message.content = clean(&message.content)?;
                if let Some(value) = &mut message.interaction {
                    strip_fields(value, &clean)?;
                }
            }
            let safe = serde_json::to_string(&chat.scrub(&[]))
                .map_err(|_| MigrationError::InvalidElectronProfile)?;
            out.chats_imported += insert.execute(params![id, safe]).map_err(target_error)?;
        }
    }
    if has_table(db, "chat_forks").map_err(source_error)? {
        let mut read = db
            .prepare("SELECT copy_id,parent_id FROM chat_forks")
            .map_err(source_error)?;
        let mut rows = read.query([]).map_err(source_error)?;
        let mut insert = tx.prepare(
            "INSERT INTO chat_forks(copy_id,parent_id) VALUES (?1,?2) ON CONFLICT(copy_id) DO NOTHING",
        ).map_err(target_error)?;
        while let Some(row) = rows.next().map_err(source_error)? {
            let copy: String = row.get(0).map_err(source_error)?;
            let parent: String = row.get(1).map_err(source_error)?;
            if !history::valid_uuid(&copy) || !history::valid_uuid(&parent) {
                return Err(MigrationError::InvalidElectronProfile);
            }
            out.forks_imported += insert
                .execute(params![copy, parent])
                .map_err(target_error)?;
        }
    }
    if has_masks {
        let mut read = db
            .prepare("SELECT digest,masked FROM chat_masks")
            .map_err(source_error)?;
        let mut rows = read.query([]).map_err(source_error)?;
        let mut insert = tx.prepare(
            "INSERT INTO chat_masks(digest,masked) VALUES (?1,?2) ON CONFLICT(digest) DO NOTHING",
        ).map_err(target_error)?;
        while let Some(row) = rows.next().map_err(source_error)? {
            let digest: String = row.get(0).map_err(source_error)?;
            let masked: String = row.get(1).map_err(source_error)?;
            if !history::valid_workspace(&digest) {
                return Err(MigrationError::InvalidElectronProfile);
            }
            out.masks_imported += insert
                .execute(params![digest, history::redact(&masked, &[])])
                .map_err(target_error)?;
        }
    }
    Ok(())
}

fn write_staged(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut file = private_file(path).map_err(|_| MigrationError::DestinationUnavailable)?;
    serde_json::to_writer(&mut file, value).map_err(|_| MigrationError::DestinationUnavailable)?;
    file.sync_all()
        .map_err(|_| MigrationError::DestinationUnavailable)
}

fn private_file(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

struct Replacement {
    staged: PathBuf,
    target: PathBuf,
    backup: Option<PathBuf>,
    directory: bool,
}

struct Publication {
    next: Vec<Replacement>,
    stage: tempfile::TempDir,
}

impl Publication {
    fn new(root: &Path) -> Result<Self> {
        #[cfg(windows)]
        let parent = root;
        #[cfg(not(windows))]
        let parent = root
            .parent()
            .ok_or(MigrationError::DestinationUnavailable)?;
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let stage = builder
            .prefix(".mars-profile-import-")
            .tempdir_in(parent)
            .map_err(|_| MigrationError::DestinationUnavailable)?;
        Ok(Self {
            next: Vec::new(),
            stage,
        })
    }

    fn register(&mut self, staged: PathBuf, target: PathBuf, directory: bool) -> Result<()> {
        let mut backup = None;
        if !directory
            && checked_file(&target)
                .map_err(|_| MigrationError::DestinationUnavailable)?
                .is_some()
        {
            let path = self
                .stage
                .path()
                .join(format!("backup-{}", self.next.len()));
            fs::hard_link(&target, &path).map_err(|_| MigrationError::DestinationUnavailable)?;
            backup = Some(path);
        }
        self.next.push(Replacement {
            staged,
            target,
            backup,
            directory,
        });
        Ok(())
    }

    fn publish(self, checkpoint: impl Fn(usize) -> Result<()>) -> Result<()> {
        let mut count = 0;
        let result = (|| {
            for replacement in &self.next {
                fs::rename(&replacement.staged, &replacement.target)
                    .map_err(|_| MigrationError::DestinationUnavailable)?;
                count += 1;
                checkpoint(count)?;
            }
            Ok(())
        })();
        if result.is_err() {
            let mut restored = true;
            for replacement in self.next[..count].iter().rev() {
                let result = if let Some(backup) = &replacement.backup {
                    fs::rename(backup, &replacement.target)
                } else if replacement.directory {
                    fs::remove_dir_all(&replacement.target)
                } else {
                    fs::remove_file(&replacement.target)
                };
                restored &= result.is_ok();
            }
            if !restored {
                let _ = self.stage.keep();
                return Err(MigrationError::RollbackFailed);
            }
        }
        result
    }
}

fn stage_history(
    source: &Source,
    root: &Path,
    pending: &mut Publication,
    out: &mut ElectronImportResult,
    running: &impl Fn() -> bool,
) -> Result<()> {
    let input = source.root.join(HISTORY);
    if !checked_dir(&input).map_err(|_| MigrationError::InvalidElectronProfile)? {
        return Ok(());
    }
    let target = root.join(HISTORY);
    let staged = pending.stage.path().join(HISTORY);
    let has_target = checked_dir(&target).map_err(|_| MigrationError::DestinationUnavailable)?;
    let mut directory = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory
        .create(&staged)
        .map_err(|_| MigrationError::DestinationUnavailable)?;
    let mut changed = false;
    #[cfg(windows)]
    let filesystem_root = dunce::simplified(root);
    #[cfg(not(windows))]
    let filesystem_root = root;
    #[cfg(windows)]
    let electron_root = dunce::simplified(&source.root);
    #[cfg(not(windows))]
    let electron_root = &source.root;
    let electron_demo = format!(
        "{:x}",
        Sha256::digest(
            electron_root
                .join("local-workbench")
                .join(DEMO)
                .to_string_lossy()
                .as_bytes()
        )
    );
    let tauri_demo = workspace_id(&filesystem_root.join(DEMO));
    for item in fs::read_dir(input).map_err(|_| MigrationError::InvalidElectronProfile)? {
        let item = item.map_err(|_| MigrationError::InvalidElectronProfile)?;
        let filename = item.file_name();
        let Some(hash) = filename
            .to_str()
            .and_then(|name| name.strip_suffix(".sqlite"))
            .filter(|hash| history::valid_workspace(hash))
        else {
            continue;
        };
        let input_db = item.path();
        if checked_file(&input_db)
            .map_err(|_| MigrationError::InvalidElectronProfile)?
            .is_none()
        {
            return Err(MigrationError::InvalidElectronProfile);
        }
        source.ensure_stopped(running)?;
        let input_db = immutable_db(&input_db)?;
        // The two shells use separate demo paths. For other projects, Electron
        // hashes the path once and Tauri hashes that workspace ID again.
        let workspace = if hash == electron_demo {
            &tauri_demo
        } else {
            hash
        };
        let filename = format!("{:x}.sqlite", Sha256::digest(workspace.as_bytes()));
        let target_db = target.join(&filename);
        let staged_db = staged.join(filename);
        if !sidecars_clean(&target_db).map_err(|_| MigrationError::DestinationUnavailable)? {
            return Err(MigrationError::DestinationUnavailable);
        }
        let mut output =
            private_file(&staged_db).map_err(|_| MigrationError::DestinationUnavailable)?;
        if checked_file(&target_db)
            .map_err(|_| MigrationError::DestinationUnavailable)?
            .is_some()
        {
            let mut existing =
                fs::File::open(&target_db).map_err(|_| MigrationError::DestinationUnavailable)?;
            io::copy(&mut existing, &mut output)
                .map_err(|_| MigrationError::DestinationUnavailable)?;
        }
        output
            .flush()
            .map_err(|_| MigrationError::DestinationUnavailable)?;
        drop(output);
        let mut db = Connection::open_with_flags(
            &staged_db,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| MigrationError::DestinationUnavailable)?;
        db.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA trusted_schema=OFF;")
            .map_err(|_| MigrationError::DestinationUnavailable)?;
        let tx = db
            .transaction()
            .map_err(|_| MigrationError::DestinationUnavailable)?;
        tx.execute_batch(history::SCHEMA)
            .map_err(|_| MigrationError::DestinationUnavailable)?;
        let before = (out.chats_imported, out.forks_imported, out.masks_imported);
        copy_history(&input_db, &tx, out)?;
        tx.commit()
            .map_err(|_| MigrationError::DestinationUnavailable)?;
        db.close()
            .map_err(|_| MigrationError::DestinationUnavailable)?;
        if before == (out.chats_imported, out.forks_imported, out.masks_imported) {
            fs::remove_file(staged_db).map_err(|_| MigrationError::DestinationUnavailable)?;
        } else {
            changed = true;
            if has_target {
                pending.register(staged_db, target_db, false)?;
            }
        }
    }
    if changed && !has_target {
        pending.register(staged, target, true)?;
    }
    Ok(())
}

fn stage_settings(
    source: &Source,
    root: &Path,
    pending: &mut Publication,
    out: &mut ElectronImportResult,
    running: &impl Fn() -> bool,
) -> Result<()> {
    let layout = root.join("layout.json");
    if checked_file(&layout)
        .map_err(|_| MigrationError::DestinationUnavailable)?
        .is_none()
        && checked_dir(&source.shell).map_err(|_| MigrationError::InvalidElectronProfile)?
    {
        if let Some(value) = source_json::<Layout>(&source.shell.join("layout.json"))? {
            if value.schema_version != 1
                || !(60..=8192).contains(&value.window.width)
                || !(60..=8192).contains(&value.window.height)
            {
                return Err(MigrationError::InvalidElectronProfile);
            }
            let staged = pending.stage.path().join("layout.json");
            write_staged(&staged, &value)?;
            pending.register(staged, layout, false)?;
            out.layout_imported = true;
        }
    }

    let ui = root.join(UI_PREFS);
    out.ui_preferences = read_json(&ui).map_err(|_| MigrationError::DestinationUnavailable)?;
    if out.ui_preferences.is_none() {
        source.ensure_stopped(running)?;
        if let Some(prefs) = chromium::read_preferences(&source.root)? {
            let staged = pending.stage.path().join(UI_PREFS);
            write_staged(&staged, &prefs)?;
            pending.register(staged, ui, false)?;
            out.ui_preferences = Some(prefs);
        }
    }

    let workbench = source.root.join("local-workbench");
    if !checked_dir(&workbench).map_err(|_| MigrationError::InvalidElectronProfile)? {
        return Ok(());
    }
    let active = source_json::<ModelSelection>(&workbench.join("model-preferences.json"))?
        .filter(|p| p.version == 1)
        .and_then(|p| p.active_chat_provider);
    let custom = source_json::<CustomProviders>(&workbench.join("custom-providers.json"))?
        .filter(|p| p.version == 1)
        .into_iter()
        .flat_map(|p| p.providers)
        .filter_map(|p| {
            settings::import_provider(p.id, p.label, &p.kind, p.base_url, p.default_model)
        })
        .collect::<Vec<_>>();
    if active.is_some() || !custom.is_empty() {
        let model = root.join(MODEL_PREFS);
        let current =
            read_json::<Preferences>(&model).map_err(|_| MigrationError::DestinationUnavailable)?;
        let fresh = current.is_none();
        let mut prefs = current.unwrap_or_default();
        if prefs.merge_electron(active, custom, fresh) {
            let staged = pending.stage.path().join(MODEL_PREFS);
            write_staged(&staged, &prefs)?;
            pending.register(staged, model, false)?;
            out.model_settings_imported = true;
        }
    }
    Ok(())
}

fn migrate(
    source: &Source,
    root: &Path,
    running: impl Fn() -> bool,
    checkpoint: impl Fn(usize) -> Result<()>,
) -> Result<ElectronImportResult> {
    source.ensure_stopped(&running)?;
    let src = fs::canonicalize(&source.root).map_err(|_| MigrationError::InvalidElectronProfile)?;
    let root = fs::canonicalize(root).map_err(|_| MigrationError::DestinationUnavailable)?;
    let conflicts = |other: &Path| contains(&root, other) || contains(other, &root);
    if conflicts(&src) || fs::canonicalize(&source.shell).is_ok_and(|shell| conflicts(&shell)) {
        return Err(MigrationError::InvalidElectronProfile);
    }
    let source = Source {
        root: src,
        shell: source.shell.clone(),
    };
    let mut pending = Publication::new(&root)?;
    let mut result = ElectronImportResult::default();
    stage_history(&source, &root, &mut pending, &mut result, &running)?;
    stage_settings(&source, &root, &mut pending, &mut result, &running)?;
    source.ensure_stopped(&running)?;
    pending.publish(checkpoint)?;
    Ok(result)
}

fn locate(window: &WebviewWindow) -> Result<Option<Source>> {
    let path = window.app_handle().path();
    let config = path
        .config_dir()
        .map_err(|_| MigrationError::InvalidElectronProfile)?;
    let home = path
        .home_dir()
        .map_err(|_| MigrationError::InvalidElectronProfile)?;
    Source::locate(&config, &home)
}

#[tauri::command]
pub(crate) async fn profile_electron_import_status(
    window: WebviewWindow,
    request: ElectronImportRequest,
) -> Result<ElectronImportStatus> {
    let _ = request;
    if !permits(&window, WindowKind::Primary, false, false) {
        return Err(MigrationError::Forbidden);
    }
    let host = window.state::<DesktopHost>();
    let _access = profile_access();
    let state = match locate(&window)? {
        Some(source) => match source.ensure_stopped(&electron_running) {
            Ok(()) => SourceState::Ready,
            Err(MigrationError::ElectronRunning) => SourceState::ElectronRunning,
            Err(error) => return Err(error),
        },
        None if electron_running() => SourceState::ElectronRunning,
        None => SourceState::NotFound,
    };
    let ui_preferences = read_json(&host.profile.root().join(UI_PREFS))
        .map_err(|_| MigrationError::DestinationUnavailable)?;
    Ok(ElectronImportStatus {
        state,
        ui_preferences,
    })
}

#[tauri::command]
pub(crate) async fn profile_import_electron(
    window: WebviewWindow,
    request: ElectronImportRequest,
) -> Result<ElectronImportResult> {
    let _ = request;
    if !permits(&window, WindowKind::Primary, false, false) {
        return Err(MigrationError::Forbidden);
    }
    let host = window.state::<DesktopHost>();
    let _settings = host.settings.gate.lock().unwrap_or_else(|e| e.into_inner());
    let _access = profile_access();
    let source = match locate(&window)? {
        Some(source) => source,
        None if electron_running() => return Err(MigrationError::ElectronRunning),
        None => return Err(MigrationError::ElectronNotFound),
    };
    migrate(&source, host.profile.root(), electron_running, |_| Ok(()))
}
