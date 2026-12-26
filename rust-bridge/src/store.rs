//! SQLite persistence for panes and messages.

use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, ErrorCode, OptionalExtension, Result, Row, params};
use serde::{Deserialize, Serialize};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS panes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle',
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pane_id TEXT NOT NULL,
    role TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_pane ON messages (pane_id, id);
";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Pane {
    pub id: String,
    pub workspace_id: String,
    pub title: String,
    pub cwd: String,
    pub status: String,
    pub updated_at: i64,
}

impl Pane {
    fn from_row(row: &Row<'_>) -> Result<Self> {
        Ok(Self {
            id: row.get("id")?,
            workspace_id: row.get("workspace_id")?,
            title: row.get("title")?,
            cwd: row.get("cwd")?,
            status: row.get("status")?,
            updated_at: row.get("updated_at")?,
        })
    }
}

#[derive(Debug, Deserialize)]
pub struct NewPane {
    pub id: String,
    pub workspace_id: String,
    pub title: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Agent,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Agent => "agent",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Message {
    pub id: i64,
    pub pane_id: String,
    pub role: String,
    pub body: String,
    pub created_at: i64,
}

impl Message {
    fn from_row(row: &Row<'_>) -> Result<Self> {
        Ok(Self {
            id: row.get("id")?,
            pane_id: row.get("pane_id")?,
            role: row.get("role")?,
            body: row.get("body")?,
            created_at: row.get("created_at")?,
        })
    }
}

pub struct Store {
    conn: Connection,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // Same durability settings as the Node bridge, so the comparison is fair.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        Self::init(conn)
    }

    #[cfg(test)]
    pub(crate) fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(SCHEMA)?;
        Ok(Self { conn })
    }

    /// All panes, most recently updated first.
    pub fn panes(&self) -> Result<Vec<Pane>> {
        self.conn
            .prepare_cached("SELECT * FROM panes ORDER BY updated_at DESC, rowid DESC")?
            .query_map([], Pane::from_row)?
            .collect()
    }

    pub fn pane_exists(&self, id: &str) -> Result<bool> {
        self.conn
            .prepare_cached("SELECT 1 FROM panes WHERE id = ?1")?
            .exists([id])
    }

    /// Inserts a pane, or returns `None` when the id is already taken.
    pub fn create_pane(&self, new: &NewPane) -> Result<Option<Pane>> {
        let inserted = self
            .conn
            .prepare_cached(
                "INSERT INTO panes (id, workspace_id, title, cwd, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5) RETURNING *",
            )?
            .query_row(
                params![new.id, new.workspace_id, new.title, new.cwd, now_ms()],
                Pane::from_row,
            );
        match inserted {
            Ok(pane) => Ok(Some(pane)),
            Err(err) if err.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// Renames a pane, or returns `None` when it does not exist.
    pub fn rename_pane(&self, id: &str, title: &str) -> Result<Option<Pane>> {
        self.conn
            .prepare_cached(
                "UPDATE panes SET title = ?2, updated_at = ?3 WHERE id = ?1 RETURNING *",
            )?
            .query_row(params![id, title, now_ms()], Pane::from_row)
            .optional()
    }

    /// Appends a message, or returns `None` when the pane does not exist.
    pub fn add_message(&self, pane_id: &str, role: Role, body: &str) -> Result<Option<Message>> {
        self.conn
            .prepare_cached(
                "INSERT INTO messages (pane_id, role, body, created_at)
                 SELECT id, ?2, ?3, ?4 FROM panes WHERE id = ?1 RETURNING *",
            )?
            .query_row(
                params![pane_id, role.as_str(), body, now_ms()],
                Message::from_row,
            )
            .optional()
    }

    /// The newest `limit` messages of a pane, oldest first.
    pub fn messages(&self, pane_id: &str, limit: u32) -> Result<Vec<Message>> {
        let mut messages = self
            .conn
            .prepare_cached("SELECT * FROM messages WHERE pane_id = ?1 ORDER BY id DESC LIMIT ?2")?
            .query_map(params![pane_id, limit], Message::from_row)?
            .collect::<Result<Vec<_>>>()?;
        messages.reverse();
        Ok(messages)
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_pane(id: &str) -> NewPane {
        NewPane {
            id: id.into(),
            workspace_id: "w1".into(),
            title: format!("title {id}"),
            cwd: "/tmp".into(),
        }
    }

    #[test]
    fn panes_come_back_newest_first() {
        let store = Store::open_in_memory().unwrap();
        for id in ["a", "b", "c"] {
            assert_eq!(
                store.create_pane(&new_pane(id)).unwrap().unwrap().status,
                "idle"
            );
        }
        // Force distinct times instead of sleeping.
        store
            .conn
            .execute("UPDATE panes SET updated_at = unicode(id)", [])
            .unwrap();
        store.rename_pane("a", "renamed").unwrap().unwrap();
        let ids: Vec<_> = store.panes().unwrap().into_iter().map(|p| p.id).collect();
        assert_eq!(ids, ["a", "c", "b"]);
    }

    #[test]
    fn duplicate_and_missing_panes_are_reported() {
        let store = Store::open_in_memory().unwrap();
        assert!(store.create_pane(&new_pane("a")).unwrap().is_some());
        assert!(store.create_pane(&new_pane("a")).unwrap().is_none());
        assert!(store.rename_pane("nope", "x").unwrap().is_none());
        assert!(
            store
                .add_message("nope", Role::User, "x")
                .unwrap()
                .is_none()
        );
        assert!(store.pane_exists("a").unwrap());
        assert!(!store.pane_exists("nope").unwrap());
    }

    #[test]
    fn messages_are_the_latest_n_oldest_first_and_per_pane() {
        let store = Store::open_in_memory().unwrap();
        store.create_pane(&new_pane("a")).unwrap();
        store.create_pane(&new_pane("b")).unwrap();
        for n in 0..5 {
            store.add_message("a", Role::Agent, &n.to_string()).unwrap();
            store.add_message("b", Role::User, "other").unwrap();
        }
        let bodies: Vec<_> = store
            .messages("a", 3)
            .unwrap()
            .into_iter()
            .map(|m| m.body)
            .collect();
        assert_eq!(bodies, ["2", "3", "4"]);
    }

    #[test]
    fn file_databases_use_wal_and_survive_reopening() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sqlite");
        let store = Store::open(&path).unwrap();
        let mode: String = store
            .conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        let pane = store.create_pane(&new_pane("a")).unwrap().unwrap();
        let message = store.add_message("a", Role::User, "hi").unwrap().unwrap();
        drop(store);

        let store = Store::open(&path).unwrap();
        assert_eq!(store.panes().unwrap(), [pane]);
        assert_eq!(store.messages("a", 50).unwrap(), [message]);
    }
}
