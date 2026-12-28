use crate::profile::TauriProfilePaths;
use regex::Regex;
use rusqlite::{params, Connection, OpenFlags, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};
use uuid::Uuid;

pub const LOCAL_LIMIT: usize = 100;
pub const MESSAGE_LIMIT: usize = 100;
pub const CLOUD_LIMIT: usize = 50;
pub const MESSAGE_TEXT_LIMIT: usize = 32_000;

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chats (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_forks (copy_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_masks (digest TEXT PRIMARY KEY, masked TEXT NOT NULL);";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Chat {
    pub id: String,
    pub title: String,
    pub messages: Vec<Message>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Message {
    pub role: Role,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction: Option<Value>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    #[serde(flatten)]
    pub chat: Chat,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HistoryError {
    Invalid,
    Unavailable,
    Stale,
}

impl From<rusqlite::Error> for HistoryError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Unavailable
    }
}

pub fn valid_workspace(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub fn valid_uuid(value: &str) -> bool {
    value.len() == 36 && Uuid::parse_str(value).is_ok()
}

fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

pub fn redact(value: &str, known: &[String]) -> String {
    static SECRETS: OnceLock<Regex> = OnceLock::new();
    let mut clean = value.to_owned();
    let mut known = known
        .iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    known.sort_unstable_by_key(|value| std::cmp::Reverse(value.len()));
    for secret in known {
        clean = clean.replace(secret, "[redacted]");
    }
    SECRETS
        .get_or_init(|| Regex::new(r"(?i)\bbearer\s+[a-z0-9._~+/=-]+|\b(?:sk-|xai-|gsk_|AIza|nvapi-|gh[pousr]_|github_pat_)[a-z0-9_-]{10,}").expect("secret pattern"))
        .replace_all(&clean, "[redacted]")
        .into_owned()
}

fn redact_value(value: &mut Value, known: &[String]) {
    match value {
        Value::String(text) => *text = redact(text, known),
        Value::Array(values) => values
            .iter_mut()
            .for_each(|value| redact_value(value, known)),
        Value::Object(fields) => {
            for (key, mut value) in std::mem::take(fields) {
                redact_value(&mut value, known);
                fields.insert(redact(&key, known), value);
            }
        }
        _ => {}
    }
}

impl Chat {
    pub(crate) fn validate(&self) -> Result<(), HistoryError> {
        if !valid_uuid(&self.id)
            || self.title.encode_utf16().count() > 100
            || self.messages.len() > MESSAGE_LIMIT
            || self
                .messages
                .iter()
                .any(|m| m.content.encode_utf16().count() > MESSAGE_TEXT_LIMIT)
        {
            return Err(HistoryError::Invalid);
        }
        Ok(())
    }

    pub(crate) fn scrub(mut self, known: &[String]) -> Self {
        fn bounded(value: &str, limit: usize, known: &[String]) -> String {
            let mut length = 0;
            redact(value, known)
                .chars()
                .take_while(|c| {
                    length += c.len_utf16();
                    length <= limit
                })
                .collect()
        }
        self.title = bounded(&self.title, 100, known);
        for message in &mut self.messages {
            message.content = bounded(&message.content, MESSAGE_TEXT_LIMIT, known);
            if let Some(interaction) = &mut message.interaction {
                redact_value(interaction, known);
            }
        }
        self
    }
}

pub struct History<'a> {
    profile: &'a TauriProfilePaths,
    workspace: &'a str,
}

impl<'a> History<'a> {
    pub fn new(profile: &'a TauriProfilePaths, workspace: &'a str) -> Result<Self, HistoryError> {
        if !valid_workspace(workspace) {
            return Err(HistoryError::Invalid);
        }
        Ok(Self { profile, workspace })
    }

    fn path(&self) -> Result<PathBuf, HistoryError> {
        let dir = self
            .profile
            .private_subdir(Path::new("assistant-history"))
            .map_err(|_| HistoryError::Unavailable)?;
        Ok(dir.join(format!("{}.sqlite", digest(self.workspace))))
    }

    fn open(&self, create: bool) -> Result<Option<Connection>, HistoryError> {
        let path = self.path()?;
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let candidate = path.with_file_name(format!(
                "{}{suffix}",
                path.file_name().unwrap().to_string_lossy()
            ));
            match fs::symlink_metadata(candidate) {
                Ok(metadata) => {
                    if !metadata.is_file() {
                        return Err(HistoryError::Unavailable);
                    }
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if metadata.nlink() != 1 {
                            return Err(HistoryError::Unavailable);
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    if suffix.is_empty() && !create {
                        return Ok(None);
                    }
                }
                Err(_) => return Err(HistoryError::Unavailable),
            }
        }
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        let db = Connection::open_with_flags(path, flags)?;
        db.busy_timeout(Duration::from_millis(2000))?;
        Ok(Some(db))
    }

    pub fn list(&self, known: &[String]) -> Result<Vec<Session>, HistoryError> {
        let _access = crate::migration::profile_access();
        let Some(mut db) = self.open(false)? else {
            return Ok(Vec::new());
        };
        let tx = db.transaction()?;
        let sessions = read(&tx, known)?;
        tx.commit()?;
        Ok(sessions)
    }

    pub fn commit_turn(
        &self,
        draft: Chat,
        seen: usize,
        known: &[String],
    ) -> Result<Vec<Session>, HistoryError> {
        draft.validate()?;
        if draft.messages.len() <= seen {
            return Err(HistoryError::Invalid);
        }
        let _access = crate::migration::profile_access();
        let mut db = self.open(true)?.ok_or(HistoryError::Unavailable)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA)?;
        let prior = read(&tx, known)?;
        let mut draft = draft.scrub(known);
        let current = prior.iter().find(|session| session.chat.id == draft.id);
        let prefix = current.map_or(&[][..], |session| &session.chat.messages);
        if prefix.len() != seen || !draft.messages.starts_with(prefix) {
            return Err(HistoryError::Stale);
        }
        if let Some(current) = current {
            draft.title.clone_from(&current.chat.title);
        }
        put(&tx, &draft)?;
        trim(&tx, LOCAL_LIMIT)?;
        let sessions = read(&tx, known)?;
        tx.commit()?;
        Ok(sessions)
    }

    pub fn merge_cloud(
        &self,
        incoming: Vec<Chat>,
        known: &[String],
    ) -> Result<Vec<Chat>, HistoryError> {
        self.merge_cloud_with_forks(incoming, known, &mut Vec::new())
    }

    pub fn merge_cloud_with_forks(
        &self,
        incoming: Vec<Chat>,
        known: &[String],
        forks: &mut Vec<Value>,
    ) -> Result<Vec<Chat>, HistoryError> {
        let mut moved = Vec::new();
        if incoming.len() > CLOUD_LIMIT {
            return Err(HistoryError::Invalid);
        }
        let mut ids = std::collections::HashSet::new();
        for chat in &incoming {
            chat.validate()?;
            if !ids.insert(&chat.id) {
                return Err(HistoryError::Invalid);
            }
        }
        let _access = crate::migration::profile_access();
        let mut db = self.open(true)?.ok_or(HistoryError::Unavailable)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA)?;
        let local = read(&tx, known)?;
        for chat in incoming.into_iter().rev() {
            let chat = chat.scrub(known);
            let encoded = serde_json::to_string(&chat).map_err(|_| HistoryError::Invalid)?;
            let mask_id = digest(&encoded);
            let prior = local.iter().find(|session| session.chat.id == chat.id);
            match prior {
                Some(prior) if prior.chat.messages.starts_with(&chat.messages) => {}
                Some(prior) if chat.messages.starts_with(&prior.chat.messages) => put(&tx, &chat)?,
                Some(prior) => {
                    // Keep the server's branch under its shared ID across devices.
                    put(&tx, &chat)?;
                    let mut copy = prior.chat.clone();
                    copy.id = Uuid::new_v4().to_string();
                    put(&tx, &copy)?;
                    moved.push(serde_json::json!({"from": prior.chat.id, "to": copy.id}));
                    tx.execute(
                        "INSERT INTO chat_forks VALUES (?1, ?2)",
                        params![copy.id, prior.chat.id],
                    )?;
                }
                None => put(&tx, &chat)?,
            }
            tx.execute(
                "INSERT OR REPLACE INTO chat_masks VALUES (?1, ?2)",
                params![mask_id, encoded],
            )?;
        }
        tx.execute("DELETE FROM chat_masks WHERE rowid NOT IN (SELECT rowid FROM chat_masks ORDER BY rowid DESC LIMIT ?1)", [CLOUD_LIMIT])?;
        let count: usize = tx.query_row("SELECT count(*) FROM chats", [], |row| row.get(0))?;
        if count > CLOUD_LIMIT {
            return Err(HistoryError::Invalid);
        }
        let merged = read(&tx, known)?
            .into_iter()
            .map(|session| session.chat)
            .collect();
        tx.commit()?;
        forks.extend(moved);
        Ok(merged)
    }
}

fn has_table(tx: &Transaction<'_>, table: &str) -> Result<bool, HistoryError> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |row| row.get(0),
    )?)
}

fn read(tx: &Transaction<'_>, known: &[String]) -> Result<Vec<Session>, HistoryError> {
    if !has_table(tx, "chats")? {
        return Ok(Vec::new());
    }
    let query = if has_table(tx, "chat_forks")? {
        "SELECT c.id, c.data, p.id FROM chats c LEFT JOIN chat_forks f ON c.id=f.copy_id LEFT JOIN chats p ON f.parent_id=p.id AND p.id<>c.id ORDER BY c.seq DESC LIMIT ?1"
    } else {
        "SELECT id, data, NULL FROM chats ORDER BY seq DESC LIMIT ?1"
    };
    let mut statement = tx.prepare(query)?;
    let mut rows = statement.query([LOCAL_LIMIT])?;
    let mut sessions = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let data: String = row.get(1)?;
        let chat: Chat = serde_json::from_str(&data).map_err(|_| HistoryError::Unavailable)?;
        chat.validate().map_err(|_| HistoryError::Unavailable)?;
        if chat.id != id {
            return Err(HistoryError::Unavailable);
        }
        sessions.push(Session {
            chat: chat.scrub(known),
            forked_from: row.get(2)?,
        });
    }
    Ok(sessions)
}

fn put(tx: &Transaction<'_>, chat: &Chat) -> Result<(), HistoryError> {
    let data = serde_json::to_string(chat).map_err(|_| HistoryError::Invalid)?;
    tx.execute(
        "INSERT OR REPLACE INTO chats (id, data) VALUES (?1, ?2)",
        params![chat.id, data],
    )?;
    Ok(())
}

fn trim(tx: &Transaction<'_>, limit: usize) -> Result<(), HistoryError> {
    tx.execute(
        "DELETE FROM chats WHERE seq NOT IN (SELECT seq FROM chats ORDER BY seq DESC LIMIT ?1)",
        [limit],
    )?;
    tx.execute("DELETE FROM chat_forks WHERE copy_id NOT IN (SELECT id FROM chats) OR parent_id NOT IN (SELECT id FROM chats)", [])?;
    Ok(())
}
