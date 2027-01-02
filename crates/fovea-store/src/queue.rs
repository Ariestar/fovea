//! Durable daemon-owned prompt queue storage.

use rusqlite::{TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::model::now_rfc3339;
use crate::{QueuedPromptRecord, Store, StoreError};

const MAX_QUEUED_PER_HOME: usize = 1000;

/// Freezes one prompt target for execution independent of the client process.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueuedPromptRequest {
    pub id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub agent_id: String,
    pub text: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub config: Vec<QueuedConfigValue>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub workspace_generation: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueuedConfigValue {
    pub id: String,
    pub value: String,
}

fn read_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<QueuedPromptRecord> {
    Ok(QueuedPromptRecord {
        id: row.get(0)?,
        line_id: row.get(1)?,
        request_json: row.get(2)?,
        status: row.get(3)?,
        reason: row.get(4)?,
        created_at: row.get(5)?,
    })
}

impl Store {
    /// Stores a bounded validated prompt payload behind its existing conversation.
    pub fn enqueue_queued_prompt(
        &self,
        workspace_id: &str,
        request: &QueuedPromptRequest,
    ) -> Result<QueuedPromptRecord, StoreError> {
        self.get_line(workspace_id, &request.conversation_id)?;
        if request.id.trim().is_empty() || request.id.len() > 128 {
            return Err(StoreError::InvalidInput("invalid queued prompt id".into()));
        }
        let json =
            serde_json::to_string(request).map_err(|e| StoreError::InvalidInput(e.to_string()))?;
        if json.len() > 2 * 1024 * 1024 {
            return Err(StoreError::InvalidInput(
                "queued prompt exceeds 2 MiB".into(),
            ));
        }
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let count: i64 =
            tx.query_row("SELECT COUNT(*) FROM queued_prompts", [], |row| row.get(0))?;
        if count as usize >= MAX_QUEUED_PER_HOME {
            return Err(StoreError::InvalidInput(
                "queued prompt limit reached".into(),
            ));
        }
        let created_at = now_rfc3339();
        tx.execute("INSERT INTO queued_prompts (id, line_id, request_json, status, reason, created_at) VALUES (?1, ?2, ?3, 'queued', NULL, ?4)", params![request.id, request.conversation_id, json, created_at])?;
        tx.commit()?;
        Ok(QueuedPromptRecord {
            id: request.id.clone(),
            line_id: request.conversation_id.clone(),
            request_json: json,
            status: "queued".into(),
            reason: None,
            created_at,
        })
    }

    pub fn list_queued_prompts(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<QueuedPromptRecord>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        let mut stmt = conn.prepare("SELECT id, line_id, request_json, status, reason, created_at FROM queued_prompts ORDER BY created_at, id")?;
        let rows = stmt.query_map([], read_record)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn queued_prompt(
        &self,
        workspace_id: &str,
        id: &str,
    ) -> Result<Option<QueuedPromptRecord>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        conn.query_row("SELECT id, line_id, request_json, status, reason, created_at FROM queued_prompts WHERE id = ?1", params![id], read_record).map(Some).or_else(|e| match e { rusqlite::Error::QueryReturnedNoRows => Ok(None), other => Err(other.into()) })
    }

    pub fn claim_queued_prompt(&self, workspace_id: &str, id: &str) -> Result<bool, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        Ok(conn.execute("UPDATE queued_prompts SET status = 'running', reason = NULL WHERE id = ?1 AND status = 'queued'", params![id])? == 1)
    }

    pub fn set_queued_prompt_status(
        &self,
        workspace_id: &str,
        id: &str,
        status: &str,
        reason: Option<&str>,
    ) -> Result<bool, StoreError> {
        if !matches!(status, "queued" | "paused" | "running") {
            return Err(StoreError::InvalidInput("invalid queued status".into()));
        }
        let conn = self.open_home_conn(workspace_id)?;
        Ok(conn.execute(
            "UPDATE queued_prompts SET status = ?1, reason = ?2 WHERE id = ?3",
            params![status, reason, id],
        )? == 1)
    }

    pub fn pause_queued_prompt(
        &self,
        workspace_id: &str,
        id: &str,
        reason: &str,
    ) -> Result<bool, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        Ok(conn.execute("UPDATE queued_prompts SET status = 'paused', reason = ?1 WHERE id = ?2 AND status = 'queued'", params![reason, id])? == 1)
    }

    /// Reconcile pending work against the wall clock before listing or claiming it.
    pub fn reconcile_queue(&self, workspace_id: &str) -> Result<(), StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        if crate::horizon::read_horizon(&conn, workspace_id)?.is_some_and(|h| h.is_wrapped()) {
            pause_for_wrap(&conn)?;
        }
        Ok(())
    }

    pub fn refreeze_queued_prompt(
        &self,
        workspace_id: &str,
        request: &QueuedPromptRequest,
    ) -> Result<QueuedPromptRecord, StoreError> {
        self.get_line(workspace_id, &request.conversation_id)?;
        let json =
            serde_json::to_string(request).map_err(|e| StoreError::InvalidInput(e.to_string()))?;
        if json.len() > 2 * 1024 * 1024 {
            return Err(StoreError::InvalidInput(
                "queued prompt exceeds 2 MiB".into(),
            ));
        }
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute("UPDATE queued_prompts SET request_json = ?1, status = 'queued', reason = NULL WHERE id = ?2 AND status = 'paused'", params![json, request.id])?;
        if changed != 1 {
            return Err(StoreError::InvalidInput(
                "queued prompt is not paused".into(),
            ));
        }
        tx.commit()?;
        Ok(QueuedPromptRecord {
            id: request.id.clone(),
            line_id: request.conversation_id.clone(),
            request_json: json,
            status: "queued".into(),
            reason: None,
            created_at: String::new(),
        })
    }

    pub fn delete_queued_prompt(&self, workspace_id: &str, id: &str) -> Result<bool, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        Ok(conn.execute("DELETE FROM queued_prompts WHERE id = ?1", params![id])? == 1)
    }

    pub fn pause_running_queued_prompts(&self, workspace_id: &str) -> Result<usize, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        Ok(conn.execute("UPDATE queued_prompts SET status = 'paused', reason = 'interrupted by daemon restart; verify effects before retry' WHERE status = 'running'", [])?)
    }
}

pub(crate) fn pause_for_wrap(conn: &rusqlite::Connection) -> Result<(), StoreError> {
    conn.execute("UPDATE queued_prompts SET status = 'paused', reason = 'horizon-wrap' WHERE status = 'queued'", [])?;
    Ok(())
}
