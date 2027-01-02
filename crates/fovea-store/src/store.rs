use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::bundle::{BundlePayload, decode_bundle, encode_bundle, validate_payload};
use crate::error::StoreError;
use crate::execution::{read_all_agents, read_all_projects, read_all_runs, read_all_scopes};
use crate::model::{
    ConversationScope, Home, Line, MergeRecord, Message, MessageRole, MessageSearchHit,
    new_home_id, new_line_id, new_merge_id, new_message_id, now_rfc3339, validate_home_id,
    validate_home_name, validate_line_title, validate_merge_summary, validate_message_content,
    validate_selected_context, validate_timestamp, validate_unique_message_ids,
};

const CATALOG_FILE: &str = "catalog.json";
const CATALOG_VERSION: u32 = 1;
const HOMES_DIR: &str = "homes";
const HOME_DB_FILE: &str = "home.db";
const HOME_SCHEMA_VERSION: i64 = 10;
const DEFAULT_HOME_NAME: &str = "Home";
/// Reserved file inside a Home directory for local credentials.
///
/// It is owned by whichever subsystem manages credentials; the store never creates or
/// reads it, and offline export/import never copies it.
pub const CREDENTIALS_FILE_NAME: &str = "credentials.json";

const EVIDENCE_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS run_evidence (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    patch TEXT NOT NULL
);";

const BASE_SCHEMA_SQL: &str = "
CREATE TABLE home_meta (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE lines (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    parent_line_id TEXT REFERENCES lines(id),
    selected_message_ids TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    line_id TEXT NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (line_id, seq)
);
CREATE INDEX idx_messages_line_seq ON messages(line_id, seq);
";

/// Schema objects for manual merge records, installed with a fresh Home schema.
const MERGES_SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS merges (
    id TEXT PRIMARY KEY,
    source_line_id TEXT NOT NULL REFERENCES lines(id),
    target_line_id TEXT NOT NULL REFERENCES lines(id),
    summary TEXT NOT NULL,
    message_ids TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CHECK (source_line_id <> target_line_id)
);
CREATE INDEX IF NOT EXISTS idx_merges_source ON merges(source_line_id);
CREATE INDEX IF NOT EXISTS idx_merges_target ON merges(target_line_id);
";

/// Schema objects introduced by Home schema version 3: projects, agent profiles,
/// per-conversation execution scope, persisted ACP session ids, and run history.
const EXECUTION_SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    executable TEXT NOT NULL,
    args TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    model TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id);
CREATE TABLE IF NOT EXISTS conversation_scopes (
    line_id TEXT PRIMARY KEY REFERENCES lines(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id),
    worktree_path TEXT,
    worktree_branch TEXT,
    agent_id TEXT,
    model TEXT,
    workspace_generation INTEGER NOT NULL DEFAULT 0 CHECK (workspace_generation BETWEEN 0 AND 4294967295),
    reference_projects TEXT NOT NULL DEFAULT '[]',
    worktree_isolated INTEGER NOT NULL DEFAULT 0 CHECK (worktree_isolated IN (0, 1))
);
CREATE TABLE IF NOT EXISTS agent_sessions (
    conversation_id TEXT NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    session_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (conversation_id, agent_id, cwd)
);
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    line_id TEXT NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
    user_message_id TEXT NOT NULL,
    assistant_message_id TEXT,
    agent_id TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
    error TEXT,
    text TEXT NOT NULL DEFAULT '',
    tools TEXT NOT NULL DEFAULT '[]',
    plan TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_line_created ON runs(line_id, created_at);
";

/// Result of a successful offline Home export.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExportSummary {
    pub home: Home,
    pub path: PathBuf,
    pub lines: usize,
    pub messages: usize,
    pub merges: usize,
    pub bytes: u64,
}

/// Result of a successful offline Home import.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportSummary {
    pub home: Home,
    /// Default Home of the target data root after the import.
    pub default_home_id: String,
    /// True when the imported Home became the default (target had no Homes yet).
    pub became_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CatalogFile {
    version: u32,
    default_home_id: String,
    homes: Vec<Home>,
}

#[derive(Debug, Clone)]
struct Catalog {
    homes: Vec<Home>,
    /// `None` only for the transient catalog used while importing into an empty data root.
    default_home_id: Option<String>,
}

impl Catalog {
    fn new_empty() -> Self {
        Self {
            homes: Vec::new(),
            default_home_id: None,
        }
    }

    fn find(&self, workspace_id: &str) -> Option<&Home> {
        self.homes.iter().find(|home| home.id == workspace_id)
    }
}

/// Local Fovea store: a catalog of Homes plus one SQLite database per Home.
///
/// Opening a store for the first time initializes the data root with one default Home.
/// Every line and message operation takes an explicit `workspace_id`, and each Home lives in
/// its own database so data cannot leak across Homes.
/// One chronological window of a conversation's visible message history.
///
/// Visible history starts with a forked line's selected parent context (in
/// selection order) and continues with the line's own messages in `seq` order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageHistoryPage {
    pub items: Vec<Message>,
    /// Total number of visible history items (selected context plus own messages).
    pub total: usize,
    /// Logical index of the first returned item.
    pub start: usize,
}

#[derive(Debug, Clone)]
pub struct Store {
    data_root: PathBuf,
    catalog: Catalog,
    connections: Arc<Mutex<HashMap<String, Connection>>>,
}

impl Store {
    /// Opens the store at `path`, creating the data root and a default Home on first start.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let data_root = path.as_ref().to_path_buf();
        let catalog = match load_catalog(&data_root)? {
            Some(mut catalog) => {
                upgrade_legacy_schema(&data_root, &catalog)?;
                if catalog.homes.len() > 1 {
                    consolidate_homes(&data_root, &mut catalog)?;
                }
                catalog
            }
            None => initialize_first_home(&data_root)?,
        };
        let store = Self {
            data_root,
            catalog,
            connections: Arc::new(Mutex::new(HashMap::new())),
        };
        // Opening validates each Home database at the current schema version
        // place, and marks runs left active by a previous daemon as interrupted.
        for home in &store.catalog.homes {
            let conn = store.open_home_conn(&home.id)?;
            Store::interrupt_running_runs(&conn)?;
        }
        Ok(store)
    }

    /// The data root this store operates on.
    pub fn data_root(&self) -> &Path {
        &self.data_root
    }

    /// Lists all Homes registered in this data root, in creation order.
    pub fn list_homes(&self) -> Vec<Home> {
        self.catalog.homes.clone()
    }

    /// Returns the current default Home.
    pub fn default_home(&self) -> Result<Home, StoreError> {
        let workspace_id =
            self.catalog
                .default_home_id
                .as_deref()
                .ok_or_else(|| StoreError::InvalidCatalog {
                    path: catalog_path(&self.data_root),
                    reason: "catalog has no default home".to_string(),
                })?;
        self.get_home(workspace_id)
    }

    /// Returns one Home by its stable ID.
    pub fn get_home(&self, workspace_id: &str) -> Result<Home, StoreError> {
        self.catalog
            .find(workspace_id)
            .cloned()
            .ok_or_else(|| StoreError::HomeNotFound(workspace_id.to_string()))
    }

    /// Creates a new, empty Home and registers it. The current default is unchanged.
    pub fn create_home(&mut self, name: &str) -> Result<Home, StoreError> {
        validate_home_name(name).map_err(StoreError::InvalidInput)?;
        let home = Home {
            id: new_home_id(),
            name: name.to_string(),
            created_at: now_rfc3339(),
        };
        let payload = empty_payload(home.clone());
        let final_dir = publish_new_home(&self.data_root, &payload)?;
        let mut next = self.catalog.clone();
        next.homes.push(home.clone());
        if let Err(error) = save_catalog(&self.data_root, &next) {
            let _ = fs::remove_dir_all(&final_dir);
            return Err(error);
        }
        self.catalog = next;
        Ok(home)
    }

    /// Switches the default Home. Persisted immediately; survives restart.
    pub fn set_default_home(&mut self, workspace_id: &str) -> Result<Home, StoreError> {
        let home = self.get_home(workspace_id)?;
        if self.catalog.default_home_id.as_deref() == Some(home.id.as_str()) {
            return Ok(home);
        }
        let mut next = self.catalog.clone();
        next.default_home_id = Some(home.id.clone());
        save_catalog(&self.data_root, &next)?;
        self.catalog = next;
        Ok(home)
    }

    /// Creates a root, project-less creative line inside `workspace_id`.
    ///
    /// The line has no parent and an empty selected context, and can receive messages
    /// immediately through [`Store::add_message`].
    pub fn create_line(&self, workspace_id: &str, title: &str) -> Result<Line, StoreError> {
        validate_line_title(title).map_err(StoreError::InvalidInput)?;
        let conn = self.open_home_conn(workspace_id)?;
        let line = Line {
            id: new_line_id(),
            title: title.to_string(),
            parent_line_id: None,
            selected_message_ids: Vec::new(),
            created_at: now_rfc3339(),
        };
        let selected_json = encode_message_ids(&line.selected_message_ids)?;
        conn.execute(
            "INSERT INTO lines (id, title, parent_line_id, selected_message_ids, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                line.id,
                line.title,
                line.parent_line_id,
                selected_json,
                line.created_at
            ],
        )?;
        Ok(line)
    }

    /// Finds messages in `workspace_id` whose content contains `query` (ASCII
    /// case-insensitive, or exact for scripts without case).
    pub fn search_messages(
        &self,
        workspace_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<MessageSearchHit>, StoreError> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.open_home_conn(workspace_id)?;
        let limit = limit.clamp(1, 50) as i64;
        let mut stmt = conn.prepare(
            "SELECT m.id, m.line_id, l.title, m.role, m.content, m.created_at \
             FROM messages m JOIN lines l ON l.id = m.line_id \
             WHERE instr(lower(m.content), lower(?1)) > 0 \
             ORDER BY m.created_at DESC, m.seq DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![query, limit], |row| {
            let role: String = row.get(3)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                role,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?;
        let mut hits = Vec::new();
        for row in rows {
            let (message_id, conversation_id, line_title, role, content, created_at) = row?;
            let role = if role == "user" {
                MessageRole::User
            } else {
                MessageRole::Assistant
            };
            hits.push(MessageSearchHit {
                conversation_id,
                message_id,
                line_title,
                role,
                content,
                created_at,
            });
        }
        Ok(hits)
    }

    /// Renames one existing line inside `workspace_id`, validating the title and
    /// returning the updated line.
    pub fn rename_line(
        &self,
        workspace_id: &str,
        line_id: &str,
        title: &str,
    ) -> Result<Line, StoreError> {
        validate_line_title(title).map_err(StoreError::InvalidInput)?;
        let conn = self.open_home_conn(workspace_id)?;
        let changed = conn.execute(
            "UPDATE lines SET title = ?1 WHERE id = ?2",
            params![title, line_id],
        )?;
        if changed == 0 {
            return Err(StoreError::LineNotFound(line_id.to_string()));
        }
        self.get_line(workspace_id, line_id)
    }

    /// Transactionally forks `parent_line_id` into a new line that can receive its own messages.
    ///
    /// The new line records `parent_line_id` as its source and carries the ordered,
    /// duplicate-free `selected_message_ids` as context; every selected message must belong
    /// to the parent line in the same Home. Either the fork line together with its source
    /// and context snapshot is created, or nothing is written.
    pub fn fork_line(
        &self,
        workspace_id: &str,
        parent_line_id: &str,
        title: &str,
        selected_message_ids: &[String],
    ) -> Result<Line, StoreError> {
        validate_line_title(title).map_err(StoreError::InvalidInput)?;
        validate_selected_context(selected_message_ids).map_err(StoreError::InvalidInput)?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !line_exists(&tx, parent_line_id)? {
            return Err(StoreError::LineNotFound(parent_line_id.to_string()));
        }
        ensure_messages_belong_to_line(
            &tx,
            parent_line_id,
            selected_message_ids,
            "selected context",
            "parent",
        )?;
        let line = Line {
            id: new_line_id(),
            title: title.to_string(),
            parent_line_id: Some(parent_line_id.to_string()),
            selected_message_ids: selected_message_ids.to_vec(),
            created_at: now_rfc3339(),
        };
        let selected_json = encode_message_ids(&line.selected_message_ids)?;
        tx.execute(
            "INSERT INTO lines (id, title, parent_line_id, selected_message_ids, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                line.id,
                line.title,
                line.parent_line_id,
                selected_json,
                line.created_at
            ],
        )?;
        tx.commit()?;
        Ok(line)
    }

    /// Records a manual merge of `source_line_id` into `target_line_id` inside one Home.
    ///
    /// The record is appended in a single SQLite transaction after validating that both
    /// lines exist in this Home, are distinct, `summary` is non-empty and bounded, and the
    /// selected message IDs are unique and all belong to the source line. An empty message
    /// selection is allowed for a summary-only merge. The source line, target line, and all
    /// messages are left unchanged; merging the same source repeatedly creates independent
    /// records. Merge direction is unrestricted apart from rejecting self-merges.
    pub fn merge_line(
        &self,
        workspace_id: &str,
        source_line_id: &str,
        target_line_id: &str,
        summary: &str,
        selected_message_ids: &[String],
    ) -> Result<MergeRecord, StoreError> {
        validate_merge_summary(summary).map_err(StoreError::InvalidInput)?;
        validate_unique_message_ids("merge message ids", selected_message_ids)
            .map_err(StoreError::InvalidInput)?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !line_exists(&tx, source_line_id)? {
            return Err(StoreError::LineNotFound(source_line_id.to_string()));
        }
        if !line_exists(&tx, target_line_id)? {
            return Err(StoreError::LineNotFound(target_line_id.to_string()));
        }
        if source_line_id == target_line_id {
            return Err(StoreError::InvalidInput(
                "source and target line must differ".to_string(),
            ));
        }
        ensure_messages_belong_to_line(
            &tx,
            source_line_id,
            selected_message_ids,
            "merge",
            "source",
        )?;
        let merge = MergeRecord {
            id: new_merge_id(),
            source_line_id: source_line_id.to_string(),
            target_line_id: target_line_id.to_string(),
            summary: summary.to_string(),
            message_ids: selected_message_ids.to_vec(),
            created_at: now_rfc3339(),
        };
        let message_ids_json = encode_message_ids(&merge.message_ids)?;
        tx.execute(
            "INSERT INTO merges (id, source_line_id, target_line_id, summary, message_ids, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                merge.id,
                merge.source_line_id,
                merge.target_line_id,
                merge.summary,
                message_ids_json,
                merge.created_at
            ],
        )?;
        tx.commit()?;
        Ok(merge)
    }

    /// Lists manual merge records of one Home in creation order.
    ///
    /// With `conversation_id: None`, every merge record in the Home is returned. With
    /// `Some(line_id)`, only records where the line participates as source or target are
    /// returned; an unknown ID yields an empty list.
    pub fn list_merges(
        &self,
        workspace_id: &str,
        conversation_id: Option<&str>,
    ) -> Result<Vec<MergeRecord>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        read_merges(&conn, workspace_id, conversation_id)
    }

    /// Lists the lines of one Home in creation order.
    pub fn list_lines(&self, workspace_id: &str) -> Result<Vec<Line>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        read_lines(&conn, workspace_id)
    }

    /// Lists the lines of one Home together with their execution scopes using a
    /// single connection and two batched queries instead of one scope query per line.
    pub fn list_lines_with_scopes(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<(Line, Option<ConversationScope>)>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        let lines = read_lines(&conn, workspace_id)?;
        let scopes = read_all_scopes(&conn)?;
        let mut by_line: HashMap<String, ConversationScope> = scopes
            .into_iter()
            .map(|scope| (scope.line_id.clone(), scope))
            .collect();
        Ok(lines
            .into_iter()
            .map(|line| {
                let scope = by_line.remove(&line.id);
                (line, scope)
            })
            .collect())
    }

    /// Returns one line of one Home.
    pub fn get_line(&self, workspace_id: &str, line_id: &str) -> Result<Line, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        fetch_line(&conn, workspace_id, line_id)?
            .ok_or_else(|| StoreError::LineNotFound(line_id.to_string()))
    }

    /// Appends a message to a line. `seq` is assigned as the next consecutive number.
    pub fn add_message(
        &self,
        workspace_id: &str,
        line_id: &str,
        role: MessageRole,
        content: &str,
    ) -> Result<Message, StoreError> {
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let message = insert_message(&tx, workspace_id, line_id, role, content)?;
        tx.commit()?;
        Ok(message)
    }

    /// Lists the messages of one line in `seq` order.
    pub fn list_messages(
        &self,
        workspace_id: &str,
        line_id: &str,
    ) -> Result<Vec<Message>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        if fetch_line(&conn, workspace_id, line_id)?.is_none() {
            return Err(StoreError::LineNotFound(line_id.to_string()));
        }
        read_messages_for_line(&conn, workspace_id, line_id)
    }

    /// Returns one chronological window of a conversation's visible history.
    ///
    /// A forked line's visible history is its selected parent context in
    /// selection order followed by the line's own messages in `seq` order.
    /// `before` is the exclusive end offset in that logical list; `None` selects
    /// the newest window. Returned items are ascending within the window and
    /// `start` is the logical index of the first item.
    pub fn message_history_page(
        &self,
        workspace_id: &str,
        line_id: &str,
        before: Option<usize>,
        limit: usize,
    ) -> Result<MessageHistoryPage, StoreError> {
        let limit = limit.max(1);
        let conn = self.open_home_conn(workspace_id)?;
        let line = fetch_line(&conn, workspace_id, line_id)?
            .ok_or_else(|| StoreError::LineNotFound(line_id.to_string()))?;
        let context_count = if line.parent_line_id.is_some() {
            line.selected_message_ids.len()
        } else {
            0
        };
        let own_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE line_id = ?1",
            params![line.id],
            |row| row.get(0),
        )?;
        let own_count = usize::try_from(own_count).map_err(|_| StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason: format!("message count overflow on line {}", line.id),
        })?;
        let total = context_count + own_count;
        let end = before.unwrap_or(total).min(total);
        let start = end.saturating_sub(limit);
        let mut items = Vec::with_capacity(end - start);
        let context_end = end.min(context_count);
        if start < context_end {
            let parent_id =
                line.parent_line_id
                    .as_deref()
                    .ok_or_else(|| StoreError::CorruptHome {
                        workspace_id: workspace_id.to_string(),
                        reason: format!("line {} has selected context without a parent", line.id),
                    })?;
            items.extend(fetch_messages_in_id_order(
                &conn,
                workspace_id,
                parent_id,
                &line.selected_message_ids[start..context_end],
            )?);
        }
        let own_start = start.saturating_sub(context_count);
        let own_end = end.saturating_sub(context_count);
        if own_end > own_start {
            let from_seq = u64::try_from(own_start + 1).map_err(|_| StoreError::CorruptHome {
                workspace_id: workspace_id.to_string(),
                reason: format!("message sequence overflow on line {}", line.id),
            })?;
            let to_seq = u64::try_from(own_end).map_err(|_| StoreError::CorruptHome {
                workspace_id: workspace_id.to_string(),
                reason: format!("message sequence overflow on line {}", line.id),
            })?;
            items.extend(read_message_seq_range(
                &conn,
                workspace_id,
                &line.id,
                from_seq,
                to_seq,
            )?);
        }
        Ok(MessageHistoryPage {
            items,
            total,
            start,
        })
    }

    /// Resolves one message visible in a conversation: either one of its own
    /// messages or one of its selected parent-context messages.
    pub fn message_history_message(
        &self,
        workspace_id: &str,
        line_id: &str,
        message_id: &str,
    ) -> Result<Message, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        let line = fetch_line(&conn, workspace_id, line_id)?
            .ok_or_else(|| StoreError::LineNotFound(line_id.to_string()))?;
        if let Some(message) = fetch_message(&conn, workspace_id, &line.id, message_id)? {
            return Ok(message);
        }
        if let Some(parent_id) = line.parent_line_id.as_deref()
            && line.selected_message_ids.iter().any(|id| id == message_id)
            && let Some(message) = fetch_message(&conn, workspace_id, parent_id, message_id)?
        {
            return Ok(message);
        }
        Err(StoreError::MessageNotFound(message_id.to_string()))
    }

    /// Exports one Home as a single self-checking JSON bundle file (offline migration).
    ///
    /// Only logical database content is exported, including lines' fork source relation,
    /// selected context, and manual merge records. Local credentials
    /// (`homes/<workspace_id>/credentials.json`) and any other files in the Home directory are
    /// never copied. Refuses to overwrite an existing `out_path`.
    pub fn export_home(
        &self,
        workspace_id: &str,
        out_path: impl AsRef<Path>,
    ) -> Result<ExportSummary, StoreError> {
        let out_path = out_path.as_ref();
        let home = self.get_home(workspace_id)?;
        let conn = self.open_home_conn(workspace_id)?;
        let lines = read_lines(&conn, workspace_id)?;
        let messages = read_all_messages(&conn, workspace_id)?;
        let merges = read_all_merges(&conn, workspace_id)?;
        let payload = BundlePayload {
            home: home.clone(),
            lines,
            messages,
            merges,
            projects: read_all_projects(&conn)?,
            agents: read_all_agents(&conn)?,
            scopes: read_all_scopes(&conn)?,
            runs: read_all_runs(&conn)?,
            horizon: crate::horizon::read_horizon(&conn, workspace_id)?,
        };
        validate_payload(&payload).map_err(|reason| StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason,
        })?;
        let line_count = payload.lines.len();
        let message_count = payload.messages.len();
        let merge_count = payload.merges.len();
        let bytes = encode_bundle(&payload)?;
        write_export_file(out_path, &bytes)?;
        Ok(ExportSummary {
            home,
            path: out_path.to_path_buf(),
            lines: line_count,
            messages: message_count,
            merges: merge_count,
            bytes: bytes.len() as u64,
        })
    }

    /// Imports one Home bundle into `data_root` (offline migration).
    ///
    /// The bundle is fully parsed and validated before the target is touched. A Home with
    /// the same ID or an existing target directory is a conflict and is never overwritten.
    /// The source bundle and source data root are never modified. Importing into an empty
    /// data root makes the imported Home the default; an initialized target keeps its
    /// current default. Any failure leaves no imported Home or staging files behind.
    pub fn import_home(
        data_root: impl AsRef<Path>,
        bundle_path: impl AsRef<Path>,
    ) -> Result<ImportSummary, StoreError> {
        let data_root = data_root.as_ref();
        let payload = read_bundle_file(bundle_path.as_ref())?;
        import_payload_with_hook(data_root, payload, || Ok(()))
    }

    /// Imports one Home bundle into this open Store and refreshes its catalog view.
    pub fn import_home_into(
        &mut self,
        bundle_path: impl AsRef<Path>,
    ) -> Result<ImportSummary, StoreError> {
        let mut summary = Self::import_home(&self.data_root, bundle_path)?;
        let mut catalog =
            load_catalog(&self.data_root)?.ok_or_else(|| StoreError::InvalidCatalog {
                path: catalog_path(&self.data_root),
                reason: "catalog missing after import".to_string(),
            })?;
        if catalog.homes.len() > 1 {
            consolidate_homes(&self.data_root, &mut catalog)?;
        }
        let canonical =
            self.catalog
                .homes
                .first()
                .cloned()
                .ok_or_else(|| StoreError::InvalidCatalog {
                    path: catalog_path(&self.data_root),
                    reason: "single workspace missing".to_string(),
                })?;
        self.catalog = catalog;
        summary.home = self.default_home()?;
        summary.default_home_id = canonical.id;
        summary.became_default = false;
        Ok(summary)
    }

    /// Directory of one Home inside this data root.
    pub fn home_dir(&self, workspace_id: &str) -> Result<PathBuf, StoreError> {
        self.get_home(workspace_id)?;
        Ok(home_dir(&self.data_root, workspace_id))
    }

    /// Reserved path of the local credentials file for one Home. Never exported or imported.
    pub fn credentials_path(&self, workspace_id: &str) -> Result<PathBuf, StoreError> {
        Ok(self.home_dir(workspace_id)?.join(CREDENTIALS_FILE_NAME))
    }

    pub(crate) fn open_home_conn(&self, workspace_id: &str) -> Result<HomeConnection, StoreError> {
        let home = self.get_home(workspace_id)?;
        if let Ok(mut cache) = self.connections.lock()
            && let Some(conn) = cache.remove(workspace_id)
        {
            return Ok(HomeConnection::new(conn, &self.connections, workspace_id));
        }
        let conn = self.open_validated_conn(workspace_id, &home)?;
        Ok(HomeConnection::new(conn, &self.connections, workspace_id))
    }

    /// Opens and validates one Home database. The returned connection is kept
    /// in the per-Home cache after its first lease is released.
    fn open_validated_conn(
        &self,
        workspace_id: &str,
        home: &Home,
    ) -> Result<Connection, StoreError> {
        let db_path = home_db_path(&self.data_root, workspace_id);
        if !db_path.is_file() {
            return Err(StoreError::CorruptHome {
                workspace_id: workspace_id.to_string(),
                reason: format!("database file is missing: {}", db_path.display()),
            });
        }
        let conn = Connection::open(&db_path)?;
        configure_conn(&conn)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version != HOME_SCHEMA_VERSION {
            return Err(StoreError::CorruptHome {
                workspace_id: workspace_id.to_string(),
                reason: format!(
                    "unsupported database schema version {version} (this build requires {HOME_SCHEMA_VERSION})"
                ),
            });
        }
        let meta = conn
            .query_row("SELECT id, name, created_at FROM home_meta", [], |row| {
                Ok(Home {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: row.get(2)?,
                })
            })
            .optional()?;
        match meta {
            Some(meta) if &meta == home => Ok(conn),
            Some(meta) => Err(StoreError::CorruptHome {
                workspace_id: workspace_id.to_string(),
                reason: format!(
                    "database metadata (id {}, name {:?}) does not match the catalog",
                    meta.id, meta.name
                ),
            }),
            None => Err(StoreError::CorruptHome {
                workspace_id: workspace_id.to_string(),
                reason: "home_meta row is missing".to_string(),
            }),
        }
    }
}

/// Leased Home connection; returns the connection to the store cache on drop.
pub(crate) struct HomeConnection {
    conn: Option<Connection>,
    cache: Arc<Mutex<HashMap<String, Connection>>>,
    workspace_id: String,
}

impl HomeConnection {
    fn new(
        conn: Connection,
        cache: &Arc<Mutex<HashMap<String, Connection>>>,
        workspace_id: &str,
    ) -> Self {
        Self {
            conn: Some(conn),
            cache: Arc::clone(cache),
            workspace_id: workspace_id.to_string(),
        }
    }
}

impl Deref for HomeConnection {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.conn
            .as_ref()
            .expect("leased home connection is present")
    }
}

impl DerefMut for HomeConnection {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.conn
            .as_mut()
            .expect("leased home connection is present")
    }
}

impl Drop for HomeConnection {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take()
            && let Ok(mut cache) = self.cache.lock()
        {
            cache.entry(self.workspace_id.clone()).or_insert(conn);
        }
    }
}

/// Imports an already validated payload. `before_catalog_commit` exists so tests can
/// exercise rollback after the Home directory has been published.
fn import_payload_with_hook(
    data_root: &Path,
    payload: BundlePayload,
    before_catalog_commit: impl FnOnce() -> Result<(), StoreError>,
) -> Result<ImportSummary, StoreError> {
    // Validate the target catalog before creating anything in the data root.
    let existing = load_catalog(data_root)?;
    let home = payload.home.clone();
    if let Some(catalog) = &existing
        && catalog.find(&home.id).is_some()
    {
        return Err(StoreError::HomeConflict(format!(
            "home {} already exists in {}",
            home.id,
            data_root.display()
        )));
    }
    let existing_dir = home_dir(data_root, &home.id);
    if existing_dir.exists() {
        return Err(StoreError::HomeConflict(format!(
            "target home directory already exists: {}",
            existing_dir.display()
        )));
    }

    let root_existed = data_root.exists();
    fs::create_dir_all(data_root).map_err(|e| StoreError::io(data_root, e))?;
    let final_dir = match publish_new_home(data_root, &payload) {
        Ok(dir) => dir,
        Err(error) => {
            cleanup_empty_dirs(data_root, root_existed);
            return Err(error);
        }
    };

    let mut next = existing.unwrap_or_else(Catalog::new_empty);
    let became_default = next.default_home_id.is_none();
    next.homes.push(home.clone());
    if became_default {
        next.default_home_id = Some(home.id.clone());
    }
    let commit_result = before_catalog_commit().and_then(|()| save_catalog(data_root, &next));
    if let Err(error) = commit_result {
        // Roll back the published Home so a failed import leaves no half-imported data.
        let _ = fs::remove_dir_all(&final_dir);
        cleanup_empty_dirs(data_root, root_existed);
        return Err(error);
    }
    Ok(ImportSummary {
        home,
        default_home_id: next.default_home_id.unwrap_or_default(),
        became_default,
    })
}

/// Consolidates every legacy Home database into the single workspace database.
///
/// The canonical database is the legacy default Home; other Homes are attached and
/// copied in one transaction for the whole catalog. Duplicate project paths reuse the canonical
/// project, colliding project IDs receive a new ID, and every other entity ID must be
/// globally unique (otherwise the migration stops before changing the catalog).
/// Legacy directories remain untouched as recovery backups.
fn consolidate_homes(data_root: &Path, catalog: &mut Catalog) -> Result<(), StoreError> {
    let canonical = catalog
        .default_home_id
        .clone()
        .or_else(|| catalog.homes.first().map(|home| home.id.clone()))
        .ok_or_else(|| StoreError::InvalidCatalog {
            path: catalog_path(data_root),
            reason: "cannot consolidate a catalog without a default home".to_string(),
        })?;
    let canonical_path = home_db_path(data_root, &canonical);
    let mut conn = Connection::open(&canonical_path)?;
    configure_conn(&conn)?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != HOME_SCHEMA_VERSION {
        return Err(StoreError::CorruptHome {
            workspace_id: canonical.clone(),
            reason: format!(
                "unsupported database schema version {version} (this build requires {HOME_SCHEMA_VERSION})"
            ),
        });
    }
    let sources: Vec<_> = catalog
        .homes
        .iter()
        .filter(|home| home.id != canonical)
        .collect();
    // Attach before BEGIN. SQLite rejects an oversized set before the first write.
    for (index, home) in sources.iter().enumerate() {
        let path = home_db_path(data_root, &home.id);
        if !path.is_file() {
            return Err(StoreError::InvalidInput(format!(
                "Missing migration source {}",
                path.display()
            )));
        }
        conn.execute(
            &format!("ATTACH DATABASE ?1 AS legacy_{index}"),
            [path.to_string_lossy().as_ref()],
        )?;
        let version: i64 =
            conn.query_row(&format!("PRAGMA legacy_{index}.user_version"), [], |row| {
                row.get(0)
            })?;
        let valid: bool = conn.query_row(&format!("SELECT EXISTS(SELECT 1 FROM legacy_{index}.home_meta WHERE id=?1 AND name=?2 AND created_at=?3)"),params![home.id,home.name,home.created_at],|row|row.get(0))?;
        if version != HOME_SCHEMA_VERSION || !valid {
            return Err(StoreError::CorruptHome {
                workspace_id: home.id.clone(),
                reason: "Migration source metadata or schema mismatch".into(),
            });
        }
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch("PRAGMA defer_foreign_keys = ON; CREATE TABLE IF NOT EXISTS migrated_sources (id TEXT PRIMARY KEY);")?;
    for (index, home) in sources.iter().enumerate() {
        // The catalog is a separate file. A crash after COMMIT must be retryable.
        if tx.execute(
            "INSERT OR IGNORE INTO migrated_sources VALUES (?1)",
            [&home.id],
        )? == 0
        {
            continue;
        }
        for (table, key, label) in [
            ("lines", "id", "conversation"),
            ("messages", "id", "message"),
            ("merges", "id", "merge"),
            ("agents", "id", "agent"),
            ("conversation_scopes", "line_id", "conversation scope"),
            ("agent_sessions", "conversation_id", "agent session"),
            ("runs", "id", "run"),
            ("queued_prompts", "id", "queued prompt"),
        ] {
            let sql = format!(
                "SELECT {key} FROM main.{table} WHERE {key} IN (SELECT {key} FROM legacy_{index}.{table}) LIMIT 1"
            );
            if let Some(id) = tx
                .query_row(&sql, [], |row| row.get::<_, String>(0))
                .optional()?
            {
                return Err(StoreError::CorruptHome {
                    workspace_id: home.id.clone(),
                    reason: format!("migration conflict: {label} ID '{id}' exists in both homes"),
                });
            }
        }
        tx.execute_batch("CREATE TEMP TABLE IF NOT EXISTS project_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL); DELETE FROM project_map;")?;
        {
            let mut read = tx.prepare(
                    &format!("SELECT id, name, path, created_at FROM legacy_{index}.projects ORDER BY created_at, id"),
                )?;
            let rows: Vec<(String, String, String, String)> = read
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })?
                .collect::<Result<_, _>>()?;
            drop(read);
            for (id, name, path, created_at) in rows {
                let by_path: Option<String> = tx
                    .query_row(
                        "SELECT id FROM main.projects WHERE path = ?1",
                        params![path],
                        |row| row.get(0),
                    )
                    .optional()?;
                if let Some(existing) = by_path {
                    tx.execute(
                        "INSERT INTO temp.project_map (old_id, new_id) VALUES (?1, ?2)",
                        params![id, existing],
                    )?;
                    continue;
                }
                let target_id = if tx
                    .query_row(
                        "SELECT 1 FROM main.projects WHERE id = ?1",
                        params![id],
                        |_| Ok(()),
                    )
                    .optional()?
                    .is_some()
                {
                    format!("project_{}", Uuid::new_v4())
                } else {
                    id.clone()
                };
                tx.execute(
                        "INSERT INTO main.projects (id, name, path, created_at) VALUES (?1, ?2, ?3, ?4)",
                        params![target_id, name, path, created_at],
                    )?;
                tx.execute(
                    "INSERT INTO temp.project_map (old_id, new_id) VALUES (?1, ?2)",
                    params![id, target_id],
                )?;
            }
        }
        tx.execute_batch(
                &format!("INSERT INTO main.lines (id, title, parent_line_id, selected_message_ids, created_at)
                 SELECT id, title, parent_line_id, selected_message_ids, created_at FROM legacy_{index}.lines;
                 INSERT INTO main.messages (id, line_id, seq, role, content, created_at)
                 SELECT id, line_id, seq, role, content, created_at FROM legacy_{index}.messages;
                 INSERT INTO main.merges (id, source_line_id, target_line_id, summary, message_ids, created_at)
                 SELECT id, source_line_id, target_line_id, summary, message_ids, created_at FROM legacy_{index}.merges;
                 INSERT INTO main.agents (id, name, executable, args, project_id, model, created_at)
                 SELECT a.id, a.name, a.executable, a.args,
                        COALESCE((SELECT m.new_id FROM temp.project_map m WHERE m.old_id = a.project_id), a.project_id),
                        a.model, a.created_at
                 FROM legacy_{index}.agents a;
                 INSERT INTO main.conversation_scopes (line_id, project_id, worktree_path, worktree_branch, agent_id, model, workspace_generation, reference_projects, worktree_isolated)
                 SELECT s.line_id,
                        COALESCE((SELECT m.new_id FROM temp.project_map m WHERE m.old_id = s.project_id), s.project_id),
                        s.worktree_path, s.worktree_branch, s.agent_id, s.model, s.workspace_generation,
                        (SELECT json_group_array(json_set(j.value, '$.projectId', m.new_id)) FROM json_each(s.reference_projects) j
                         LEFT JOIN temp.project_map m ON m.old_id = json_extract(j.value, '$.projectId')),
                        s.worktree_isolated
                 FROM legacy_{index}.conversation_scopes s;
                 INSERT INTO main.agent_sessions (conversation_id, agent_id, cwd, session_id, updated_at)
                 SELECT conversation_id, agent_id, cwd, session_id, updated_at FROM legacy_{index}.agent_sessions;
                 INSERT INTO main.runs (id, line_id, user_message_id, assistant_message_id, agent_id, model, status, error, text, tools, plan, created_at, updated_at)
                 SELECT id, line_id, user_message_id, assistant_message_id, agent_id, model, status, error, text, tools, plan, created_at, updated_at FROM legacy_{index}.runs;
                 INSERT INTO main.run_chunks (run_id, seq, kind, payload, created_at)
                 SELECT run_id, seq, kind, payload, created_at FROM legacy_{index}.run_chunks;
                 INSERT INTO main.run_evidence SELECT run_id, patch FROM legacy_{index}.run_evidence;"),
            )?;
        {
            let mut read = tx.prepare(
                    &format!("SELECT id, line_id, request_json, status, reason, created_at FROM legacy_{index}.queued_prompts ORDER BY created_at, id"),
                )?;
            let rows: Vec<(String, String, String, String, Option<String>, String)> = read
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                })?
                .collect::<Result<_, _>>()?;
            drop(read);
            for (id, line_id, request_json, status, reason, created_at) in rows {
                let mut request: serde_json::Value =
                    serde_json::from_str(&request_json).map_err(|error| {
                        StoreError::CorruptHome {
                            workspace_id: home.id.clone(),
                            reason: format!("queued prompt {id} has invalid JSON: {error}"),
                        }
                    })?;
                if let Some(object) = request.as_object_mut() {
                    object.remove("homeId");
                    object.insert(
                        "workspaceId".into(),
                        serde_json::Value::String(canonical.clone()),
                    );
                    if let Some(project_id) = object
                        .get("projectId")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned)
                    {
                        let mapped: Option<String> = tx
                            .query_row(
                                "SELECT new_id FROM temp.project_map WHERE old_id = ?1",
                                params![project_id],
                                |row| row.get(0),
                            )
                            .optional()?;
                        if let Some(mapped) = mapped {
                            object.insert("projectId".into(), serde_json::Value::String(mapped));
                        }
                    }
                }
                tx.execute(
                        "INSERT INTO main.queued_prompts (id, line_id, request_json, status, reason, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![id, line_id, serde_json::to_string(&request).map_err(|error| StoreError::InvalidInput(error.to_string()))?, "paused", reason.unwrap_or_else(|| format!("Review migrated {status} prompt before resuming")), created_at],
                    )?;
            }
        }
    }
    for scope in read_all_scopes(&tx)? {
        if scope
            .reference_projects
            .iter()
            .any(|r| Some(&r.project_id) == scope.project_id.as_ref())
        {
            return Err(StoreError::InvalidInput(
                "Migration would alias primary and reference projects".into(),
            ));
        }
    }
    tx.commit()?;
    let canonical_home = catalog
        .homes
        .iter()
        .find(|home| home.id == canonical)
        .cloned()
        .ok_or_else(|| StoreError::InvalidCatalog {
            path: catalog_path(data_root),
            reason: "canonical home missing from catalog".to_string(),
        })?;
    let mut next = catalog.clone();
    next.homes = vec![canonical_home];
    next.default_home_id = Some(canonical);
    save_catalog(data_root, &next)?;
    *catalog = next;
    Ok(())
}

/// Schema v8 removes the Fovea-owned permission policy from agents, scopes, and runs.
/// Existing v7 data is preserved by rebuilding the three tables without those columns.
fn migrate_schema_v7_to_v8(conn: &Connection) -> Result<(), StoreError> {
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE agents_v8 (
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             executable TEXT NOT NULL,
             args TEXT NOT NULL,
             project_id TEXT REFERENCES projects(id),
             model TEXT,
             created_at TEXT NOT NULL
         );
         INSERT INTO agents_v8 (id, name, executable, args, project_id, model, created_at)
             SELECT id, name, executable, args, project_id, model, created_at FROM agents;
         DROP TABLE agents;
         ALTER TABLE agents_v8 RENAME TO agents;
         CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id);
         CREATE TABLE conversation_scopes_v8 (
             line_id TEXT PRIMARY KEY REFERENCES lines(id) ON DELETE CASCADE,
             project_id TEXT REFERENCES projects(id),
             worktree_path TEXT,
             worktree_branch TEXT,
             agent_id TEXT,
             model TEXT,
             workspace_generation INTEGER NOT NULL DEFAULT 0 CHECK (workspace_generation BETWEEN 0 AND 4294967295),
             reference_projects TEXT NOT NULL DEFAULT '[]'
         );
         INSERT INTO conversation_scopes_v8
             (line_id, project_id, worktree_path, worktree_branch, agent_id, model, workspace_generation, reference_projects)
             SELECT line_id, project_id, worktree_path, worktree_branch, agent_id, model, workspace_generation, reference_projects
             FROM conversation_scopes;
         DROP TABLE conversation_scopes;
         ALTER TABLE conversation_scopes_v8 RENAME TO conversation_scopes;
         CREATE TABLE runs_v8 (
             id TEXT PRIMARY KEY,
             line_id TEXT NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
             user_message_id TEXT NOT NULL,
             assistant_message_id TEXT,
             agent_id TEXT NOT NULL,
             model TEXT,
             status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
             error TEXT,
             text TEXT NOT NULL DEFAULT '',
             tools TEXT NOT NULL DEFAULT '[]',
             plan TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL
         );
         INSERT INTO runs_v8
             (id, line_id, user_message_id, assistant_message_id, agent_id, model, status, error, text, tools, plan, created_at, updated_at)
             SELECT id, line_id, user_message_id, assistant_message_id, agent_id, model, status, error, text, tools, plan, created_at, updated_at
             FROM runs;
         DROP TABLE runs;
         ALTER TABLE runs_v8 RENAME TO runs;
         CREATE INDEX IF NOT EXISTS idx_runs_line_created ON runs(line_id, created_at);
         PRAGMA user_version = 8;",
    )?;
    tx.commit()?;
    Ok(())
}

/// Schema v9 records whether a scope's worktree was created by Fovea's
/// isolation flow rather than selected explicitly.
fn migrate_schema_v8_to_v9(conn: &Connection) -> Result<(), StoreError> {
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "ALTER TABLE conversation_scopes ADD COLUMN worktree_isolated INTEGER NOT NULL DEFAULT 0 CHECK (worktree_isolated IN (0, 1));
         PRAGMA user_version = 9;",
    )?;
    tx.commit()?;
    Ok(())
}

/// Schema v10 adds the single-row workspace attention horizon.
fn migrate_schema_v9_to_v10(conn: &Connection) -> Result<(), StoreError> {
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(include_str!("horizon_schema.sql"))?;
    tx.execute_batch("PRAGMA user_version = 10;")?;
    tx.commit()?;
    Ok(())
}

/// Upgrades version 5, 7, 8, and 9 databases in place. Unknown versions remain
/// rejected by the normal schema validator.
fn upgrade_legacy_schema(data_root: &Path, catalog: &Catalog) -> Result<(), StoreError> {
    for home in &catalog.homes {
        let path = home_db_path(data_root, &home.id);
        if !path.is_file() {
            continue;
        }
        let conn = Connection::open(&path)?;
        configure_conn(&conn)?;
        let mut version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version == 5 {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(
                "ALTER TABLE conversation_scopes ADD COLUMN reference_projects TEXT NOT NULL DEFAULT '[]';
                 PRAGMA user_version = 7;",
            )?;
            tx.commit()?;
            version = 7;
        }
        if version == 7 {
            migrate_schema_v7_to_v8(&conn)?;
            version = 8;
        }
        if version == 8 {
            migrate_schema_v8_to_v9(&conn)?;
            version = 9;
        }
        if version == 9 {
            migrate_schema_v9_to_v10(&conn)?;
            version = HOME_SCHEMA_VERSION;
        }
        if matches!(version, 5 | 7 | 8 | 9 | HOME_SCHEMA_VERSION) {
            conn.execute_batch(EVIDENCE_SCHEMA)?;
            conn.execute("UPDATE queued_prompts SET request_json = json_remove(json_set(request_json, '$.workspaceId', ?1), '$.homeId') WHERE json_type(request_json, '$.homeId') IS NOT NULL", [&home.id])?;
        }
    }
    Ok(())
}

fn initialize_first_home(data_root: &Path) -> Result<Catalog, StoreError> {
    fs::create_dir_all(data_root).map_err(|e| StoreError::io(data_root, e))?;
    let home = Home {
        id: new_home_id(),
        name: DEFAULT_HOME_NAME.to_string(),
        created_at: now_rfc3339(),
    };
    let payload = empty_payload(home.clone());
    let final_dir = publish_new_home(data_root, &payload)?;
    let catalog = Catalog {
        homes: vec![home.clone()],
        default_home_id: Some(home.id),
    };
    if let Err(error) = save_catalog(data_root, &catalog) {
        let _ = fs::remove_dir_all(&final_dir);
        return Err(error);
    }
    Ok(catalog)
}

fn empty_payload(home: Home) -> BundlePayload {
    BundlePayload {
        home,
        lines: Vec::new(),
        messages: Vec::new(),
        merges: Vec::new(),
        projects: Vec::new(),
        agents: Vec::new(),
        scopes: Vec::new(),
        runs: Vec::new(),
        horizon: None,
    }
}

fn load_catalog(data_root: &Path) -> Result<Option<Catalog>, StoreError> {
    let path = catalog_path(data_root);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::io(&path, error)),
    };
    let invalid = |reason: String| StoreError::InvalidCatalog {
        path: path.clone(),
        reason,
    };
    let file: CatalogFile = serde_json::from_slice(&bytes)
        .map_err(|e| invalid(format!("malformed catalog JSON: {e}")))?;
    if file.version != CATALOG_VERSION {
        return Err(invalid(format!(
            "unsupported catalog version {} (this build supports {CATALOG_VERSION})",
            file.version
        )));
    }
    if file.homes.is_empty() {
        return Err(invalid("catalog contains no homes".to_string()));
    }
    let mut seen: HashSet<&str> = HashSet::new();
    for home in &file.homes {
        validate_home_id(&home.id).map_err(|e| invalid(format!("home.id: {e}")))?;
        validate_home_name(&home.name).map_err(|e| invalid(format!("home {}: {e}", home.id)))?;
        validate_timestamp(&home.created_at)
            .map_err(|e| invalid(format!("home {}: {e}", home.id)))?;
        if !seen.insert(home.id.as_str()) {
            return Err(invalid(format!(
                "duplicate home id in catalog: {}",
                home.id
            )));
        }
        let db_path = home_db_path(data_root, &home.id);
        if !db_path.is_file() {
            return Err(invalid(format!(
                "home {} is missing its database at {}",
                home.id,
                db_path.display()
            )));
        }
    }
    if !seen.contains(file.default_home_id.as_str()) {
        return Err(invalid(format!(
            "default_home_id {} is not listed in homes",
            file.default_home_id
        )));
    }
    Ok(Some(Catalog {
        homes: file.homes,
        default_home_id: Some(file.default_home_id),
    }))
}

fn save_catalog(data_root: &Path, catalog: &Catalog) -> Result<(), StoreError> {
    let path = catalog_path(data_root);
    let Some(default_home_id) = catalog.default_home_id.clone() else {
        return Err(StoreError::InvalidCatalog {
            path,
            reason: "cannot save a catalog without a default home".to_string(),
        });
    };
    let file = CatalogFile {
        version: CATALOG_VERSION,
        default_home_id,
        homes: catalog.homes.clone(),
    };
    let mut bytes = serde_json::to_vec_pretty(&file).map_err(|e| StoreError::InvalidCatalog {
        path: path.clone(),
        reason: format!("cannot encode catalog: {e}"),
    })?;
    bytes.push(b'\n');
    let tmp_path = data_root.join(format!(".catalog-{}.tmp", Uuid::new_v4()));
    let mut guard = TempFileGuard::new(tmp_path.clone());
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| StoreError::io(&tmp_path, e))?;
        file.write_all(&bytes)
            .map_err(|e| StoreError::io(&tmp_path, e))?;
        file.sync_all().map_err(|e| StoreError::io(&tmp_path, e))?;
    }
    fs::rename(&tmp_path, &path).map_err(|e| StoreError::io(&path, e))?;
    guard.disarm();
    Ok(())
}

/// Builds a new Home database in a staging directory, then atomically renames it into
/// `homes/<workspace_id>`. On failure the staging directory is removed.
fn publish_new_home(data_root: &Path, payload: &BundlePayload) -> Result<PathBuf, StoreError> {
    let homes_dir = homes_dir(data_root);
    fs::create_dir_all(&homes_dir).map_err(|e| StoreError::io(&homes_dir, e))?;
    let final_dir = homes_dir.join(&payload.home.id);
    if final_dir.exists() {
        return Err(StoreError::HomeConflict(format!(
            "home directory already exists: {}",
            final_dir.display()
        )));
    }
    let staging_dir = data_root.join(format!(".home-{}.tmp", Uuid::new_v4()));
    let mut guard = TempDirGuard::new(staging_dir.clone());
    write_home_db(&staging_dir, payload)?;
    fs::rename(&staging_dir, &final_dir).map_err(|e| StoreError::io(&final_dir, e))?;
    guard.disarm();
    Ok(final_dir)
}

fn write_home_db(dir: &Path, payload: &BundlePayload) -> Result<(), StoreError> {
    fs::create_dir_all(dir).map_err(|e| StoreError::io(dir, e))?;
    let db_path = dir.join(HOME_DB_FILE);
    let mut conn = Connection::open(&db_path)?;
    configure_conn(&conn)?;
    install_latest_schema(&conn)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Lines may reference parent lines listed later in the bundle; check FKs at commit.
    tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;
    tx.execute(
        "INSERT INTO home_meta (id, name, created_at) VALUES (?1, ?2, ?3)",
        params![payload.home.id, payload.home.name, payload.home.created_at],
    )?;
    {
        let mut insert_line = tx.prepare(
            "INSERT INTO lines (id, title, parent_line_id, selected_message_ids, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        for line in &payload.lines {
            let selected_json = encode_message_ids(&line.selected_message_ids)?;
            insert_line.execute(params![
                line.id,
                line.title,
                line.parent_line_id,
                selected_json,
                line.created_at
            ])?;
        }
        let mut insert_message = tx.prepare(
            "INSERT INTO messages (id, line_id, seq, role, content, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for message in &payload.messages {
            let seq = i64::try_from(message.seq).map_err(|_| StoreError::CorruptHome {
                workspace_id: payload.home.id.clone(),
                reason: format!("message {} seq {} is out of range", message.id, message.seq),
            })?;
            insert_message.execute(params![
                message.id,
                message.line_id,
                seq,
                message.role.as_str(),
                message.content,
                message.created_at
            ])?;
        }
        let mut insert_merge = tx.prepare(
            "INSERT INTO merges (id, source_line_id, target_line_id, summary, message_ids, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for merge in &payload.merges {
            let message_ids_json = encode_message_ids(&merge.message_ids)?;
            insert_merge.execute(params![
                merge.id,
                merge.source_line_id,
                merge.target_line_id,
                merge.summary,
                message_ids_json,
                merge.created_at
            ])?;
        }
        let mut insert_project = tx
            .prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?1, ?2, ?3, ?4)")?;
        for project in &payload.projects {
            insert_project.execute(params![
                project.id,
                project.name,
                project.path,
                project.created_at
            ])?;
        }
        let mut insert_agent = tx.prepare(
            "INSERT INTO agents (id, name, executable, args, project_id, model, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        for agent in &payload.agents {
            let args_json = serde_json::to_string(&agent.args)
                .map_err(|e| StoreError::InvalidInput(format!("agent args: {e}")))?;
            insert_agent.execute(params![
                agent.id,
                agent.name,
                agent.executable,
                args_json,
                agent.project_id,
                agent.model,
                agent.created_at
            ])?;
        }
        let mut insert_scope = tx.prepare(
            "INSERT INTO conversation_scopes
             (line_id, project_id, worktree_path, worktree_branch, agent_id, model, workspace_generation, reference_projects, worktree_isolated)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?;
        for scope in &payload.scopes {
            let references = serde_json::to_string(&scope.reference_projects)
                .map_err(|error| StoreError::InvalidInput(error.to_string()))?;
            insert_scope.execute(params![
                scope.line_id,
                scope.project_id,
                scope.worktree_path,
                scope.worktree_branch,
                scope.agent_id,
                scope.model,
                scope.workspace_generation,
                references,
                scope.worktree_isolated
            ])?;
        }
        let mut insert_run = tx.prepare(
            "INSERT INTO runs (id, line_id, user_message_id, assistant_message_id, agent_id, model, status, error, text, tools, plan, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        )?;
        for run in &payload.runs {
            insert_run.execute(params![
                run.id,
                run.line_id,
                run.user_message_id,
                run.assistant_message_id,
                run.agent_id,
                run.model,
                run.status.as_str(),
                run.error,
                run.text,
                run.tools,
                run.plan,
                run.created_at,
                run.updated_at
            ])?;
        }
        if let Some(horizon) = &payload.horizon {
            tx.execute(
                "INSERT INTO attention_horizon (workspace_id, return_at, reserve_seconds, intent, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    horizon.workspace_id,
                    horizon.return_at,
                    horizon.reserve_seconds,
                    horizon.intent,
                    horizon.created_at
                ],
            )?;
        }
    }
    tx.commit()?;
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(StoreError::CorruptHome {
            workspace_id: payload.home.id.clone(),
            reason: format!("SQLite integrity_check failed: {integrity}"),
        });
    }
    conn.close()
        .map_err(|(_, error)| StoreError::Database(error))?;
    Ok(())
}

fn read_bundle_file(path: &Path) -> Result<BundlePayload, StoreError> {
    let metadata = fs::metadata(path).map_err(|e| StoreError::io(path, e))?;
    if metadata.len() > crate::bundle::MAX_BUNDLE_BYTES {
        return Err(StoreError::BundleTooLarge {
            actual: metadata.len(),
            limit: crate::bundle::MAX_BUNDLE_BYTES,
        });
    }
    let bytes = fs::read(path).map_err(|e| StoreError::io(path, e))?;
    decode_bundle(&bytes)
}

fn write_export_file(out_path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    if out_path.exists() {
        return Err(StoreError::ExportTargetExists(out_path.to_path_buf()));
    }
    if let Some(parent) = out_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(|e| StoreError::io(parent, e))?;
    }
    let file_name = out_path.file_name().ok_or_else(|| {
        StoreError::InvalidInput(format!(
            "export path has no file name: {}",
            out_path.display()
        ))
    })?;
    let tmp_path = out_path.with_file_name(format!(
        ".{}.tmp-{}",
        file_name.to_string_lossy(),
        Uuid::new_v4()
    ));
    let mut guard = TempFileGuard::new(tmp_path.clone());
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| StoreError::io(&tmp_path, e))?;
        file.write_all(bytes)
            .map_err(|e| StoreError::io(&tmp_path, e))?;
        file.sync_all().map_err(|e| StoreError::io(&tmp_path, e))?;
    }
    if out_path.exists() {
        return Err(StoreError::ExportTargetExists(out_path.to_path_buf()));
    }
    fs::rename(&tmp_path, out_path).map_err(|e| StoreError::io(out_path, e))?;
    guard.disarm();
    Ok(())
}

fn configure_conn(conn: &Connection) -> Result<(), StoreError> {
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    // Connections are cached per Home and leased for one store operation at a
    // time, so WAL's extra -wal/-shm files would not amortize writes.
    Ok(())
}

/// Creates a brand-new Home database at the current schema version.
fn install_latest_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(BASE_SCHEMA_SQL)?;
    conn.execute_batch(MERGES_SCHEMA_SQL)?;
    conn.execute_batch(EXECUTION_SCHEMA_SQL)?;
    conn.execute_batch(EVIDENCE_SCHEMA)?;
    conn.execute_batch(include_str!("run_schema.sql"))?;
    conn.execute_batch(include_str!("queue_schema.sql"))?;
    conn.execute_batch(include_str!("horizon_schema.sql"))?;
    mark_schema_current(conn)
}

fn mark_schema_current(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(&format!("PRAGMA user_version = {HOME_SCHEMA_VERSION};"))?;
    Ok(())
}

type LineRow = (String, String, Option<String>, String, String);

fn line_from_row(workspace_id: &str, row: LineRow) -> Result<Line, StoreError> {
    let (id, title, parent_line_id, selected_json, created_at) = row;
    let selected_message_ids: Vec<String> =
        serde_json::from_str(&selected_json).map_err(|e| StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason: format!("line {id} has invalid selected context JSON: {e}"),
        })?;
    Ok(Line {
        id,
        title,
        parent_line_id,
        selected_message_ids,
        created_at,
    })
}

fn read_lines(conn: &Connection, workspace_id: &str) -> Result<Vec<Line>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, title, parent_line_id, selected_message_ids, created_at FROM lines ORDER BY rowid ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    let mut lines = Vec::new();
    for row in rows {
        lines.push(line_from_row(workspace_id, row?)?);
    }
    Ok(lines)
}

fn fetch_line(
    conn: &Connection,
    workspace_id: &str,
    line_id: &str,
) -> Result<Option<Line>, StoreError> {
    let row = conn
        .query_row(
            "SELECT id, title, parent_line_id, selected_message_ids, created_at FROM lines WHERE id = ?1",
            params![line_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?;
    match row {
        Some(row) => Ok(Some(line_from_row(workspace_id, row)?)),
        None => Ok(None),
    }
}

fn line_exists(conn: &Connection, line_id: &str) -> Result<bool, StoreError> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM lines WHERE id = ?1)",
        params![line_id],
        |row| row.get(0),
    )?;
    Ok(exists != 0)
}

/// Inserts one message inside an existing transaction, assigning the next
/// consecutive sequence number on its line.
pub(crate) fn insert_message(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    line_id: &str,
    role: MessageRole,
    content: &str,
) -> Result<Message, StoreError> {
    validate_message_content(content).map_err(StoreError::InvalidInput)?;
    if !line_exists(tx, line_id)? {
        return Err(StoreError::LineNotFound(line_id.to_string()));
    }
    let next_seq: i64 = tx.query_row(
        "SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE line_id = ?1",
        params![line_id],
        |row| row.get(0),
    )?;
    let seq = u64::try_from(next_seq).map_err(|_| StoreError::CorruptHome {
        workspace_id: workspace_id.to_string(),
        reason: format!("message sequence overflow on line {line_id}"),
    })?;
    let message = Message {
        id: new_message_id(),
        line_id: line_id.to_string(),
        seq,
        role,
        content: content.to_string(),
        created_at: now_rfc3339(),
    };
    tx.execute(
        "INSERT INTO messages (id, line_id, seq, role, content, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            message.id,
            message.line_id,
            next_seq,
            message.role.as_str(),
            message.content,
            message.created_at
        ],
    )?;
    Ok(message)
}

fn encode_message_ids(ids: &[String]) -> Result<String, StoreError> {
    serde_json::to_string(ids)
        .map_err(|e| StoreError::InvalidInput(format!("cannot encode message ids: {e}")))
}

/// Every selected message must exist in the same Home and belong to `line_id`.
fn ensure_messages_belong_to_line(
    conn: &Connection,
    line_id: &str,
    message_ids: &[String],
    selection: &str,
    owner: &str,
) -> Result<(), StoreError> {
    for message_id in message_ids {
        let found_line: Option<String> = conn
            .query_row(
                "SELECT line_id FROM messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .optional()?;
        match found_line {
            Some(found) if found == line_id => {}
            Some(found) => {
                return Err(StoreError::InvalidInput(format!(
                    "{selection} message {message_id} belongs to line {found}, not {owner} line {line_id}"
                )));
            }
            None => return Err(StoreError::MessageNotFound(message_id.clone())),
        }
    }
    Ok(())
}

type MessageRow = (String, String, i64, String, String, String);

fn message_from_row(workspace_id: &str, row: MessageRow) -> Result<Message, StoreError> {
    let (id, line_id, seq, role, content, created_at) = row;
    let Some(role) = MessageRole::parse_db(&role) else {
        return Err(StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason: format!("message {id} has an unknown role {role:?}"),
        });
    };
    let seq = u64::try_from(seq).map_err(|_| StoreError::CorruptHome {
        workspace_id: workspace_id.to_string(),
        reason: format!("message {id} has a negative seq {seq}"),
    })?;
    Ok(Message {
        id,
        line_id,
        seq,
        role,
        content,
        created_at,
    })
}

fn read_messages_for_line(
    conn: &Connection,
    workspace_id: &str,
    line_id: &str,
) -> Result<Vec<Message>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, line_id, seq, role, content, created_at FROM messages WHERE line_id = ?1 ORDER BY seq ASC",
    )?;
    let rows = stmt.query_map(params![line_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
        ))
    })?;
    let mut messages = Vec::new();
    for row in rows {
        messages.push(message_from_row(workspace_id, row?)?);
    }
    Ok(messages)
}

fn read_message_seq_range(
    conn: &Connection,
    workspace_id: &str,
    line_id: &str,
    from_seq: u64,
    to_seq: u64,
) -> Result<Vec<Message>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, line_id, seq, role, content, created_at FROM messages WHERE line_id = ?1 AND seq >= ?2 AND seq <= ?3 ORDER BY seq ASC",
    )?;
    let rows = stmt.query_map(params![line_id, from_seq as i64, to_seq as i64], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
        ))
    })?;
    let mut messages = Vec::new();
    for row in rows {
        messages.push(message_from_row(workspace_id, row?)?);
    }
    Ok(messages)
}

fn fetch_message(
    conn: &Connection,
    workspace_id: &str,
    line_id: &str,
    message_id: &str,
) -> Result<Option<Message>, StoreError> {
    let row = conn
        .query_row(
            "SELECT id, line_id, seq, role, content, created_at FROM messages WHERE line_id = ?1 AND id = ?2",
            params![line_id, message_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?;
    match row {
        Some(row) => Ok(Some(message_from_row(workspace_id, row)?)),
        None => Ok(None),
    }
}

/// Fetches selected context messages in the caller's exact ID order.
fn fetch_messages_in_id_order(
    conn: &Connection,
    workspace_id: &str,
    line_id: &str,
    ids: &[String],
) -> Result<Vec<Message>, StoreError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(
        "SELECT id, line_id, seq, role, content, created_at FROM messages WHERE line_id = ?1 AND id = ?2",
    )?;
    let mut messages = Vec::with_capacity(ids.len());
    for id in ids {
        let row = stmt
            .query_row(params![line_id, id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .optional()?;
        let Some(row) = row else {
            return Err(StoreError::MessageNotFound(id.clone()));
        };
        messages.push(message_from_row(workspace_id, row)?);
    }
    Ok(messages)
}

fn read_all_messages(conn: &Connection, workspace_id: &str) -> Result<Vec<Message>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, line_id, seq, role, content, created_at FROM messages ORDER BY line_id ASC, seq ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
        ))
    })?;
    let mut messages = Vec::new();
    for row in rows {
        messages.push(message_from_row(workspace_id, row?)?);
    }
    Ok(messages)
}

type MergeRow = (String, String, String, String, String, String);

fn merge_from_row(workspace_id: &str, row: MergeRow) -> Result<MergeRecord, StoreError> {
    let (id, source_line_id, target_line_id, summary, message_ids_json, created_at) = row;
    let message_ids: Vec<String> =
        serde_json::from_str(&message_ids_json).map_err(|e| StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason: format!("merge {id} has invalid message_ids JSON: {e}"),
        })?;
    Ok(MergeRecord {
        id,
        source_line_id,
        target_line_id,
        summary,
        message_ids,
        created_at,
    })
}

fn read_merges(
    conn: &Connection,
    workspace_id: &str,
    conversation_id: Option<&str>,
) -> Result<Vec<MergeRecord>, StoreError> {
    let sql = if conversation_id.is_some() {
        "SELECT id, source_line_id, target_line_id, summary, message_ids, created_at FROM merges WHERE source_line_id = ?1 OR target_line_id = ?1 ORDER BY rowid ASC"
    } else {
        "SELECT id, source_line_id, target_line_id, summary, message_ids, created_at FROM merges ORDER BY rowid ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut rows = match conversation_id {
        Some(line_id) => stmt.query(params![line_id])?,
        None => stmt.query([])?,
    };
    let mut merges = Vec::new();
    while let Some(row) = rows.next()? {
        let tuple = (
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
        );
        merges.push(merge_from_row(workspace_id, tuple)?);
    }
    Ok(merges)
}

fn read_all_merges(conn: &Connection, workspace_id: &str) -> Result<Vec<MergeRecord>, StoreError> {
    read_merges(conn, workspace_id, None)
}

fn catalog_path(data_root: &Path) -> PathBuf {
    data_root.join(CATALOG_FILE)
}

fn homes_dir(data_root: &Path) -> PathBuf {
    data_root.join(HOMES_DIR)
}

fn home_dir(data_root: &Path, workspace_id: &str) -> PathBuf {
    homes_dir(data_root).join(workspace_id)
}

fn home_db_path(data_root: &Path, workspace_id: &str) -> PathBuf {
    home_dir(data_root, workspace_id).join(HOME_DB_FILE)
}

fn cleanup_empty_dirs(data_root: &Path, root_existed: bool) {
    let _ = fs::remove_dir(homes_dir(data_root));
    if !root_existed {
        let _ = fs::remove_dir(data_root);
    }
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

struct TempDirGuard {
    path: PathBuf,
    armed: bool,
}

impl TempDirGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::MAX_BUNDLE_BYTES;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "fovea-store-unit-{label}-{}-{}",
                std::process::id(),
                Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn build_source_bundle(base: &Path) -> (PathBuf, BundlePayload) {
        let source = base.join("source");
        let mut store = Store::open(&source).unwrap();
        let home = store.create_home("Work").unwrap();
        let line = store.create_line(&home.id, "Idea").unwrap();
        let first = store
            .add_message(&home.id, &line.id, MessageRole::User, "hello")
            .unwrap();
        let fork = store
            .fork_line(&home.id, &line.id, "Fork", std::slice::from_ref(&first.id))
            .unwrap();
        let fork_reply = store
            .add_message(&home.id, &fork.id, MessageRole::Assistant, "fork reply")
            .unwrap();
        store
            .merge_line(
                &home.id,
                &fork.id,
                &line.id,
                "Adopt fork reply",
                std::slice::from_ref(&fork_reply.id),
            )
            .unwrap();
        let bundle_path = base.join("work.fovea.json");
        store.export_home(&home.id, &bundle_path).unwrap();
        drop(store);
        let payload = read_bundle_file(&bundle_path).unwrap();
        (bundle_path, payload)
    }

    fn entry_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn search_messages_matches_home_content_case_insensitively() {
        let base = TempDir::new("search-messages");
        let store = Store::open(base.path()).unwrap();
        let home = store.default_home().unwrap();
        let first = store.create_line(&home.id, "First line").unwrap();
        let second = store.create_line(&home.id, "Second line").unwrap();
        store
            .add_message(
                &home.id,
                &first.id,
                MessageRole::User,
                "Check the Release checklist",
            )
            .unwrap();
        store
            .add_message(&home.id, &second.id, MessageRole::Assistant, "unrelated")
            .unwrap();
        let hits = store.search_messages(&home.id, "release", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].conversation_id, first.id);
        assert_eq!(hits[0].line_title, "First line");
        assert_eq!(hits[0].role, MessageRole::User);
        assert!(
            store
                .search_messages(&home.id, "   ", 10)
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .search_messages(&home.id, "missing", 10)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn rename_line_updates_title_and_rejects_invalid_input() {
        let base = TempDir::new("rename-line");
        let store = Store::open(base.path()).unwrap();
        let home = store.default_home().unwrap();
        let line = store.create_line(&home.id, "Old title").unwrap();
        let renamed = store.rename_line(&home.id, &line.id, "New title").unwrap();
        assert_eq!(renamed.title, "New title");
        assert_eq!(
            store.get_line(&home.id, &line.id).unwrap().title,
            "New title"
        );
        assert!(store.rename_line(&home.id, &line.id, "   ").is_err());
        let long = "x".repeat(501);
        assert!(store.rename_line(&home.id, &line.id, &long).is_err());
        assert!(
            store
                .rename_line(&home.id, "missing-line", "Title")
                .is_err()
        );
        assert_eq!(
            store.get_line(&home.id, &line.id).unwrap().title,
            "New title"
        );
    }

    #[test]
    fn bundling_rejects_sparse_oversized_file() {
        let base = TempDir::new("oversized");
        let bundle_path = base.path().join("huge.fovea.json");
        let file = fs::File::create(&bundle_path).unwrap();
        file.set_len(MAX_BUNDLE_BYTES + 1).unwrap();
        drop(file);

        let target = base.path().join("target");
        let error = Store::import_home(&target, &bundle_path).unwrap_err();
        assert!(
            matches!(error, StoreError::BundleTooLarge { .. }),
            "{error:?}"
        );
        assert!(!target.exists());
    }

    #[test]
    fn failed_import_before_catalog_commit_leaves_fresh_root_clean() {
        let base = TempDir::new("rollback-fresh");
        let (_bundle_path, payload) = build_source_bundle(base.path());
        let before = entry_names(base.path());
        let target = base.path().join("target");

        let error = import_payload_with_hook(&target, payload.clone(), || {
            Err(StoreError::InvalidInput(
                "injected catalog failure".to_string(),
            ))
        })
        .unwrap_err();
        assert!(matches!(error, StoreError::InvalidInput(_)), "{error:?}");
        assert!(
            !target.exists(),
            "failed import must not leave target data root"
        );
        assert_eq!(
            entry_names(base.path()),
            before,
            "no staging files may remain"
        );

        // The same payload still imports cleanly once the failure is gone.
        let summary = import_payload_with_hook(&target, payload, || Ok(())).unwrap();
        assert!(summary.became_default);
        let store = Store::open(&target).unwrap();
        assert_eq!(store.list_homes().len(), 1);
        assert_eq!(store.default_home().unwrap().id, summary.home.id);
    }

    #[test]
    fn failed_import_before_catalog_commit_keeps_existing_target_unchanged() {
        let base = TempDir::new("rollback-existing");
        let (_bundle_path, payload) = build_source_bundle(base.path());

        let target = base.path().join("target");
        let original_home = {
            let store = Store::open(&target).unwrap();
            let home = store.default_home().unwrap();
            let line = store.create_line(&home.id, "Existing line").unwrap();
            store
                .add_message(&home.id, &line.id, MessageRole::User, "existing message")
                .unwrap();
            home
        };
        let catalog_before = fs::read(catalog_path(&target)).unwrap();
        let entries_before = entry_names(&target);
        let home_entries_before = entry_names(&home_dir(&target, &original_home.id));

        let error = import_payload_with_hook(&target, payload.clone(), || {
            Err(StoreError::InvalidInput(
                "injected catalog failure".to_string(),
            ))
        })
        .unwrap_err();
        assert!(matches!(error, StoreError::InvalidInput(_)), "{error:?}");

        assert!(!home_dir(&target, &payload.home.id).exists());
        assert_eq!(fs::read(catalog_path(&target)).unwrap(), catalog_before);
        assert_eq!(entry_names(&target), entries_before);
        assert_eq!(
            entry_names(&home_dir(&target, &original_home.id)),
            home_entries_before
        );

        let store = Store::open(&target).unwrap();
        assert_eq!(store.list_homes(), vec![original_home.clone()]);
        assert_eq!(store.default_home().unwrap(), original_home);

        // Importing the same payload without the failure adds the home without changing
        // the existing default.
        let summary = import_payload_with_hook(&target, payload, || Ok(())).unwrap();
        assert!(!summary.became_default);
        assert_eq!(summary.default_home_id, original_home.id);
        let store = Store::open(&target).unwrap();
        assert_eq!(store.list_homes().len(), 1);
        assert_eq!(store.default_home().unwrap().id, original_home.id);
    }
}
