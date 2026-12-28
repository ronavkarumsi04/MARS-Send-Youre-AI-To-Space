use super::*;
use crate::{history::History, profile::TauriProfileConfig};
use rusty_leveldb::{Options, DB};
use serde_json::json;
use std::{collections::BTreeMap, time::SystemTime};

const PARENT: &str = "c834bd6a-6c3d-4ca8-9e8c-3bb1321390a1";
const FORK: &str = "4a86441b-b4d2-474b-a17d-9655ad0c1ac8";
const LOCAL: &str = "de63da35-b6e5-4130-b964-921ebe27a9e1";
const OPAQUE: &str = "sample-opaque-credential";
const MASKED: &str = "Value: [redacted]";

struct Fixture {
    temp: tempfile::TempDir,
    source: Source,
    profile: crate::profile::TauriProfilePaths,
    workspace: String,
    input: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::Builder::new()
            .prefix(if cfg!(windows) {
                "migration # "
            } else {
                "migration ?# "
            })
            .tempdir()
            .unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = Source {
            root: root.join("MARS"),
            shell: root.join(".mars").join("shell"),
        };
        fs::create_dir_all(source.root.join(HISTORY)).unwrap();
        fs::create_dir_all(&source.shell).unwrap();
        let profile = TauriProfileConfig::new(&root, None, Some(&source.root))
            .create()
            .unwrap();
        let workspace = format!("{:x}", Sha256::digest(b"/workspaces/A project"));
        let input = source
            .root
            .join(HISTORY)
            .join(format!("{workspace}.sqlite"));
        Self {
            temp,
            source,
            profile,
            workspace,
            input,
        }
    }

    fn run(&self) -> Result<ElectronImportResult> {
        migrate(&self.source, self.profile.root(), || false, |_| Ok(()))
    }

    fn db(&self) -> Connection {
        let db = Connection::open(&self.input).unwrap();
        db.execute_batch(history::SCHEMA).unwrap();
        db
    }

    fn populate(&self) {
        let db = self.db();
        put(&db, PARENT, "Imported", &format!("Value: {OPAQUE}"));
        put(&db, FORK, "Forked", "Keep it; Bearer sample-secret");
        db.execute("INSERT INTO chat_forks VALUES (?1, ?2)", [FORK, PARENT])
            .unwrap();
        let digest = format!("{:x}", Sha256::digest(format!("Value: {OPAQUE}")));
        db.execute("INSERT INTO chat_masks VALUES (?1, ?2)", [&digest, MASKED])
            .unwrap();
        let storage = self.source.root.join("Local Storage").join("leveldb");
        fs::create_dir_all(&storage).unwrap();
        let options = Options::default();
        let env = options.env.clone();
        let mut store = DB::open("fixture", options).unwrap();
        let data = json!({
            "version": 1,
            "appearance": "dark",
            "mods": ["focus", "compact", "focus"],
            "profile": { "cloudSignIn": OPAQUE },
            "sessions": [{ "draft": OPAQUE }],
        });
        let mut encoded = vec![1];
        encoded.extend_from_slice(data.to_string().as_bytes());
        store.put(chromium::KEY, &encoded).unwrap();
        store
            .put(b"_https://example.invalid\0\x01auth", OPAQUE.as_bytes())
            .unwrap();
        store.close().unwrap();
        for filename in env.children(Path::new("fixture")).unwrap() {
            let mut bytes = Vec::new();
            env.open_sequential_file(&Path::new("fixture").join(&filename))
                .unwrap()
                .read_to_end(&mut bytes)
                .unwrap();
            fs::write(storage.join(filename), bytes).unwrap();
        }
        let layout = json!({
            "schema_version": 1,
            "window": { "width": 1360, "height": 850, "token": OPAQUE },
            "account": OPAQUE,
        });
        fs::write(self.source.shell.join("layout.json"), layout.to_string()).unwrap();
        let model = self.source.root.join("local-workbench");
        fs::create_dir(&model).unwrap();
        fs::write(
            model.join("model-preferences.json"),
            json!({
                "version": 1, "activeChatProvider": "sample", "apiKey": OPAQUE,
                "sessionOnly": ["sample"],
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            model.join("custom-providers.json"),
            json!({
                "version": 1, "providers": [{
                    "id": "sample", "label": "Sample", "kind": "openai-compatible",
                    "baseUrl": "http://127.0.0.1:9090/v1", "defaultModel": "example/model",
                    "apiKey": OPAQUE, "apiKeyEnv": OPAQUE,
                }, {
                    "id": "secret-url", "label": "Other", "kind": "openai-compatible",
                    "baseUrl": format!("https://example.invalid/?token={OPAQUE}"),
                    "defaultModel": "example/model",
                }],
            })
            .to_string(),
        )
        .unwrap();
        for name in [
            "Cookies",
            "Login Data",
            "desktop-accounts.json",
            "cloud-session.json",
            "local-workbench/provider-keys.bin",
            "local-workbench/openrouter-key.bin",
        ] {
            fs::write(self.source.root.join(name), OPAQUE).unwrap();
        }
    }

    fn target_db(&self) -> PathBuf {
        self.profile
            .root()
            .join(HISTORY)
            .join(format!("{:x}.sqlite", Sha256::digest(&self.workspace)))
    }
}

fn put(db: &Connection, id: &str, title: &str, content: &str) {
    let data = json!({
        "id": id, "title": title,
        "messages": [{ "role": "user", "content": content, "interaction": {
            "version": 1, "value": {"keep": true, "api_key": OPAQUE, "accessToken": OPAQUE}
        }}]
    });
    db.execute(
        "INSERT INTO chats (id,data) VALUES (?1,?2)",
        params![id, data.to_string()],
    )
    .unwrap();
}

type Snapshot = BTreeMap<PathBuf, Option<(SystemTime, String)>>;

fn snapshot(root: &Path) -> Snapshot {
    fn collect(root: &Path, dir: &Path, entries: &mut Snapshot) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let rel = path.strip_prefix(root).unwrap().to_owned();
            let info = fs::symlink_metadata(&path).unwrap();
            if info.is_dir() {
                entries.insert(rel, None);
                collect(root, &path, entries);
            } else {
                let digest = format!("{:x}", Sha256::digest(fs::read(&path).unwrap()));
                entries.insert(rel, Some((info.modified().unwrap(), digest)));
            }
        }
    }
    let mut files = BTreeMap::new();
    collect(root, root, &mut files);
    files
}

#[test]
fn imports_history_and_allowlisted_preferences_without_touching_electron_or_carrying_credentials() {
    let fixture = Fixture::new();
    fixture.populate();
    let before = snapshot(&fixture.source.root);
    let layout_before = snapshot(&fixture.source.shell);
    let result = fixture.run().unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "chatsImported": 2, "forksImported": 1, "masksImported": 1,
            "layoutImported": true, "modelSettingsImported": true,
            "uiPreferences": {"appearance": "dark", "mods": ["focus", "compact"]},
        })
    );
    let root = fixture.profile.root();
    let entries = fs::read_dir(root)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        entries,
        [HISTORY, UI_PREFS, MODEL_PREFS, "layout.json"]
            .map(std::ffi::OsString::from)
            .into_iter()
            .collect()
    );
    assert_eq!(
        read_json::<Value>(&root.join("layout.json"))
            .unwrap()
            .unwrap(),
        json!({"schema_version":1,"window":{"width":1360,"height":850}})
    );
    assert_eq!(
        read_json::<Value>(&root.join(MODEL_PREFS))
            .unwrap()
            .unwrap(),
        json!({
            "activeChatProvider": "sample", "sessionOnly": [], "custom": [{
                "id": "sample", "label": "Sample", "kind": "openai-compatible",
                "baseUrl": "http://127.0.0.1:9090/v1", "defaultModel": "example/model",
                "envVar": "MARS_PROVIDER_SAMPLE_API_KEY",
            }],
        })
    );
    let history = History::new(&fixture.profile, &fixture.workspace)
        .unwrap()
        .list(&[])
        .unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].chat.id, FORK);
    assert_eq!(history[0].forked_from.as_deref(), Some(PARENT));
    assert_eq!(history[0].chat.messages[0].content, "Keep it; [redacted]");
    assert_eq!(history[1].chat.messages[0].content, MASKED);
    assert_eq!(
        history[1].chat.messages[0].interaction,
        Some(json!({
            "version": 1, "value": {"keep": true}
        }))
    );
    let db = Connection::open(fixture.target_db()).unwrap();
    assert_eq!(
        db.query_row("SELECT masked FROM chat_masks", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        MASKED
    );
    for (rel, meta) in snapshot(root) {
        if meta.is_some() {
            assert!(!fs::read(root.join(rel))
                .unwrap()
                .windows(OPAQUE.len())
                .any(|bytes| bytes == OPAQUE.as_bytes()));
        }
    }
    assert_eq!(snapshot(&fixture.source.root), before);
    assert_eq!(snapshot(&fixture.source.shell), layout_before);
    assert!(!before
        .keys()
        .any(|p| p.to_string_lossy().ends_with("-wal") || p.to_string_lossy().ends_with("-shm")));
}

#[test]
fn lock_or_running_process_refuses_before_opening_the_source_db() {
    let fixture = Fixture::new();
    fs::write(&fixture.input, b"not even a SQLite file").unwrap();
    assert_eq!(
        migrate(&fixture.source, fixture.profile.root(), || true, |_| Ok(())).unwrap_err(),
        MigrationError::ElectronRunning
    );
    let lock = fixture.source.root.join("SingletonLock");
    #[cfg(unix)]
    std::os::unix::fs::symlink("machine-12345", lock).unwrap();
    #[cfg(not(unix))]
    fs::write(lock, "").unwrap();
    assert_eq!(fixture.run().unwrap_err(), MigrationError::ElectronRunning);
    assert!(snapshot(fixture.profile.root()).is_empty());
}

#[test]
fn immutable_sqlite_refuses_writes_and_refuses_an_uncheckpointed_source() {
    let fixture = Fixture::new();
    drop(fixture.db());
    let db = immutable_db(&fixture.input).unwrap();
    assert!(db.is_readonly(rusqlite::DatabaseName::Main).unwrap());
    assert!(db.execute("DELETE FROM chats", []).is_err());
    drop(db);
    fs::write(
        fixture.input.with_extension("sqlite-wal"),
        b"uncheckpointed",
    )
    .unwrap();
    let before = snapshot(&fixture.source.root);
    assert_eq!(
        fixture.run().unwrap_err(),
        MigrationError::ElectronNeedsRecovery
    );
    assert_eq!(snapshot(&fixture.source.root), before);
    assert!(snapshot(fixture.profile.root()).is_empty());
}

#[test]
fn a_second_import_does_not_dup_or_rewrite_existing_data() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run().unwrap();
    let before = snapshot(fixture.profile.root());
    let again = fixture.run().unwrap();
    assert_eq!(
        (
            again.chats_imported,
            again.forks_imported,
            again.masks_imported
        ),
        (0, 0, 0)
    );
    assert!(!again.layout_imported && !again.model_settings_imported);
    assert_eq!(snapshot(fixture.profile.root()), before);
}

#[test]
fn publication_failure_restores_an_existing_db_and_removes_new_files() {
    let fixture = Fixture::new();
    fixture.populate();
    let root = fixture.profile.root();
    fixture.profile.private_subdir(Path::new(HISTORY)).unwrap();
    let target = Connection::open(fixture.target_db()).unwrap();
    target.execute_batch(history::SCHEMA).unwrap();
    put(&target, LOCAL, "Tauri-only", "Existing chat");
    put(&target, PARENT, "Tauri version", "Do not overwrite");
    drop(target);
    let before = snapshot(root);
    for after in 1..=4 {
        let error = migrate(
            &fixture.source,
            root,
            || false,
            |n| {
                if n == after {
                    Err(MigrationError::DestinationUnavailable)
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
        assert_eq!(error, MigrationError::DestinationUnavailable);
        assert_eq!(snapshot(root), before);
    }
    fixture.run().unwrap();
    let chat = History::new(&fixture.profile, &fixture.workspace)
        .unwrap()
        .list(&[])
        .unwrap();
    assert_eq!(chat.len(), 3);
    assert_eq!(
        chat.iter()
            .find(|s| s.chat.id == PARENT)
            .unwrap()
            .chat
            .title,
        "Tauri version"
    );
}

#[test]
fn invalid_settings_after_history_staging_leave_a_new_profile_empty() {
    let fixture = Fixture::new();
    fixture.populate();
    fs::write(fixture.source.shell.join("layout.json"), b"{]").unwrap();
    assert_eq!(
        fixture.run().unwrap_err(),
        MigrationError::InvalidElectronProfile
    );
    assert!(snapshot(fixture.profile.root()).is_empty());
}

#[test]
fn imports_demo_history_into_the_tauri_demo_workspace() {
    let fixture = Fixture::new();
    let db = fixture.db();
    put(&db, PARENT, "Demo chat", "Existing demo turn");
    drop(db);
    #[cfg(windows)]
    let electron_root = dunce::simplified(&fixture.source.root);
    #[cfg(not(windows))]
    let electron_root = &fixture.source.root;
    let hash = format!(
        "{:x}",
        Sha256::digest(
            electron_root
                .join("local-workbench")
                .join(DEMO)
                .to_str()
                .unwrap()
        )
    );
    fs::rename(
        &fixture.input,
        fixture.input.with_file_name(format!("{hash}.sqlite")),
    )
    .unwrap();
    assert_eq!(fixture.run().unwrap().chats_imported, 1);
    let demo = crate::project::Project::initial(&fixture.profile).unwrap();
    let chat = History::new(&fixture.profile, &demo.id())
        .unwrap()
        .list(&[])
        .unwrap();
    assert_eq!(chat[0].chat.title, "Demo chat");
}

#[test]
fn empty_source_is_a_no_op_and_discovery_has_no_need_for_account_metadata() {
    let fixture = Fixture::new();
    let base = fixture.temp.path().canonicalize().unwrap();
    assert!(Source::locate(&base.join("nonexistent"), &base)
        .unwrap()
        .is_none());
    let located = Source::locate(&base, &base).unwrap().unwrap();
    assert_eq!(located.root, fixture.source.root);
    let result = fixture.run().unwrap();
    assert_eq!(result.chats_imported, 0);
    assert!(result.ui_preferences.is_none());
    assert!(snapshot(fixture.profile.root()).is_empty());
}

#[test]
fn permissions_and_wire_format_keep_the_commands_primary_only() {
    for filename in ["primary", "settings", "login"] {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("capabilities")
            .join(format!("{filename}.json"));
        let value: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        let permissions = value["permissions"].as_array().unwrap();
        for command in [
            "allow-profile-electron-import-status",
            "allow-profile-import-electron",
        ] {
            assert_eq!(permissions.contains(&json!(command)), filename == "primary");
        }
    }
    assert!(serde_json::from_value::<ElectronImportRequest>(json!({})).is_ok());
    assert!(
        serde_json::from_value::<ElectronImportRequest>(json!({"source": "/arbitrary"})).is_err()
    );
    assert_eq!(
        serde_json::to_value(MigrationError::ElectronRunning).unwrap(),
        json!("electronRunning")
    );
}
