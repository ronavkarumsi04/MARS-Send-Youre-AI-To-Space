use super::{
    checked_dir, checked_file, invalid_path, Appearance, MigrationError, Result, UiMod,
    UiPreferences,
};
use rusty_leveldb::{
    env::{Env, FileLock, Logger, RandomAccess},
    MemEnv, Options, Result as DbResult, DB,
};
use serde::Deserialize;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    rc::Rc,
};

pub(super) const KEY: &[u8] = b"_mars-shell://app\0\x01mars.desktop.v1";
const VIRTUAL_DIR: &str = "chromium";

#[derive(Deserialize)]
struct StoredDesktopData {
    version: u32,
    appearance: Option<Appearance>,
    #[serde(default)]
    mods: Vec<UiMod>,
}

pub(super) fn read_preferences(root: &Path) -> Result<Option<UiPreferences>> {
    let storage = root.join("Local Storage");
    let path = storage.join("leveldb");
    let bad_profile = |_| MigrationError::InvalidElectronProfile;
    if !checked_dir(&storage).map_err(bad_profile)?
        || !checked_dir(&path).map_err(bad_profile)?
        || checked_file(&path.join("CURRENT"))
            .map_err(bad_profile)?
            .is_none()
    {
        return Ok(None);
    }
    let env = ReadOnlyOverlay {
        disk: path,
        mem: MemEnv::new(),
    };
    let opts = Options {
        env: Rc::new(Box::new(env)),
        create_if_missing: false,
        reuse_manifest: false,
        paranoid_checks: true,
        ..Options::default()
    };
    let raw = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut db = DB::open(VIRTUAL_DIR, opts)?;
        let snapshot = db.get_snapshot();
        db.get_at(&snapshot, KEY)
    }))
    .map_err(|_| MigrationError::InvalidElectronProfile)?
    .map_err(|_| MigrationError::InvalidElectronProfile)?;
    let Some(raw) = raw else { return Ok(None) };
    if raw.len() > 8_000_001 {
        return Err(MigrationError::InvalidElectronProfile);
    }
    let data = match raw.split_first() {
        Some((1, bytes)) => bytes.iter().map(|byte| char::from(*byte)).collect(),
        Some((0, bytes)) if bytes.len() % 2 == 0 => String::from_utf16(
            &bytes
                .chunks_exact(2)
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect::<Vec<_>>(),
        )
        .map_err(|_| MigrationError::InvalidElectronProfile)?,
        _ => return Err(MigrationError::InvalidElectronProfile),
    };
    let parsed: StoredDesktopData =
        serde_json::from_str(&data).map_err(|_| MigrationError::InvalidElectronProfile)?;
    Ok((parsed.version == 1).then(|| {
        let mut mods = Vec::new();
        for item in parsed.mods {
            if !mods.contains(&item) {
                mods.push(item);
            }
        }
        UiPreferences {
            appearance: parsed.appearance.unwrap_or(Appearance::Light),
            mods,
        }
    }))
}

// LevelDB recovery can update its manifest or compact log records. The disk
// side of this environment has only read operations; all recovery writes and
// locks are in memory. Only the MARS renderer's desktop preferences are queried.
struct ReadOnlyOverlay {
    disk: PathBuf,
    mem: MemEnv,
}

fn is_storage_file(name: &str) -> bool {
    let numbered = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    name == "CURRENT"
        || name.strip_prefix("MANIFEST-").is_some_and(numbered)
        || [".ldb", ".log"]
            .iter()
            .any(|suffix| name.strip_suffix(suffix).is_some_and(numbered))
}

impl ReadOnlyOverlay {
    fn disk_file(&self, path: &Path) -> io::Result<Option<PathBuf>> {
        if path.parent() != Some(Path::new(VIRTUAL_DIR)) {
            return Err(invalid_path());
        }
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(invalid_path)?;
        if !is_storage_file(name) {
            return Ok(None);
        }
        let path = self.disk.join(name);
        Ok(checked_file(&path)?.map(|_| path))
    }

    fn open_disk(&self, path: &Path) -> DbResult<File> {
        let path = self
            .disk_file(path)?
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        File::open(path).map_err(Into::into)
    }
}

impl Env for ReadOnlyOverlay {
    fn open_sequential_file(&self, path: &Path) -> DbResult<Box<dyn Read>> {
        if self.mem.exists(path)? {
            self.mem.open_sequential_file(path)
        } else {
            Ok(Box::new(self.open_disk(path)?))
        }
    }

    fn open_random_access_file(&self, path: &Path) -> DbResult<Box<dyn RandomAccess>> {
        if self.mem.exists(path)? {
            self.mem.open_random_access_file(path)
        } else {
            Ok(Box::new(self.open_disk(path)?))
        }
    }

    fn open_writable_file(&self, path: &Path) -> DbResult<Box<dyn Write>> {
        self.mem.open_writable_file(path)
    }

    fn open_appendable_file(&self, path: &Path) -> DbResult<Box<dyn Write>> {
        self.mem.open_appendable_file(path)
    }

    fn exists(&self, path: &Path) -> DbResult<bool> {
        Ok(self.mem.exists(path)? || self.disk_file(path)?.is_some())
    }

    fn children(&self, path: &Path) -> DbResult<Vec<PathBuf>> {
        if path != Path::new(VIRTUAL_DIR) {
            return Err(invalid_path().into());
        }
        let mut files = self.mem.children(path)?;
        for item in fs::read_dir(&self.disk)? {
            let filename = item?.file_name();
            if filename.to_str().is_some_and(is_storage_file) {
                let filename = PathBuf::from(filename);
                if !files.contains(&filename) {
                    files.push(filename);
                }
            }
        }
        Ok(files)
    }

    fn size_of(&self, path: &Path) -> DbResult<usize> {
        if self.mem.exists(path)? {
            self.mem.size_of(path)
        } else {
            Ok(self
                .open_disk(path)?
                .metadata()?
                .len()
                .try_into()
                .map_err(|_| invalid_path())?)
        }
    }

    fn delete(&self, path: &Path) -> DbResult<()> {
        if self.mem.exists(path)? {
            self.mem.delete(path)?;
        }
        Ok(())
    }

    fn mkdir(&self, path: &Path) -> DbResult<()> {
        self.mem.mkdir(path)
    }
    fn rmdir(&self, path: &Path) -> DbResult<()> {
        self.mem.rmdir(path)
    }
    fn rename(&self, from: &Path, to: &Path) -> DbResult<()> {
        self.mem.rename(from, to)
    }
    fn lock(&self, path: &Path) -> DbResult<FileLock> {
        self.mem.lock(path)
    }
    fn unlock(&self, lock: FileLock) -> DbResult<()> {
        self.mem.unlock(lock)
    }
    fn new_logger(&self, _: &Path) -> DbResult<Logger> {
        Ok(Logger::new(Box::new(io::sink())))
    }
    fn micros(&self) -> u64 {
        self.mem.micros()
    }
    fn sleep_for(&self, micros: u32) {
        self.mem.sleep_for(micros);
    }
}
