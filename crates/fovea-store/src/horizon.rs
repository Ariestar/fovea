//! Workspace attention horizon persistence.

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::params;

use crate::model::{
    AttentionHorizon, MAX_HORIZON_INTENT_CHARS, MAX_HORIZON_RESERVE_SECONDS, now_rfc3339,
};
use crate::{Store, StoreError};

fn read_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AttentionHorizon> {
    Ok(AttentionHorizon {
        workspace_id: row.get(0)?,
        return_at: row.get(1)?,
        reserve_seconds: row.get(2)?,
        intent: row.get(3)?,
        created_at: row.get(4)?,
    })
}

pub(crate) fn read_horizon(
    conn: &rusqlite::Connection,
    workspace_id: &str,
) -> Result<Option<AttentionHorizon>, StoreError> {
    conn.query_row(
        "SELECT workspace_id, return_at, reserve_seconds, intent, created_at FROM attention_horizon WHERE workspace_id = ?1",
        params![workspace_id],
        read_row,
    )
    .map(Some)
    .or_else(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(other.into()),
    })
}

impl Store {
    pub fn get_horizon(&self, workspace_id: &str) -> Result<Option<AttentionHorizon>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        read_horizon(&conn, workspace_id)
    }

    /// Declares the workspace's next return moment. Omitting `reserve_seconds`
    /// uses `min(180, 10% of the remaining time until return_at)`.
    pub fn set_horizon(
        &self,
        workspace_id: &str,
        return_at: &str,
        reserve_seconds: Option<u32>,
        intent: Option<&str>,
    ) -> Result<AttentionHorizon, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        let return_time = DateTime::parse_from_rfc3339(return_at)
            .map_err(|_| StoreError::InvalidInput("returnAt must be an RFC 3339 timestamp".into()))?
            .with_timezone(&Utc);
        let reserve_seconds = match reserve_seconds {
            Some(seconds) if seconds <= MAX_HORIZON_RESERVE_SECONDS => seconds,
            Some(_) => {
                return Err(StoreError::InvalidInput(format!(
                    "reserveSeconds must be at most {MAX_HORIZON_RESERVE_SECONDS}"
                )));
            }
            None => (return_time
                .signed_duration_since(Utc::now())
                .num_seconds()
                .max(0)
                / 10)
                .min(180) as u32,
        };
        let intent = intent.map(str::trim).filter(|value| !value.is_empty());
        if intent.is_some_and(|value| value.chars().count() > MAX_HORIZON_INTENT_CHARS) {
            return Err(StoreError::InvalidInput(format!(
                "horizon intent must be at most {MAX_HORIZON_INTENT_CHARS} characters"
            )));
        }
        let canonical_return_at = return_time.to_rfc3339_opts(SecondsFormat::Millis, true);
        let created_at = read_horizon(&conn, workspace_id)?
            .filter(|current| current.return_at == canonical_return_at)
            .map_or_else(now_rfc3339, |current| current.created_at);
        conn.execute(
            "INSERT INTO attention_horizon (workspace_id, return_at, reserve_seconds, intent, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(workspace_id) DO UPDATE SET
               return_at = excluded.return_at,
               reserve_seconds = excluded.reserve_seconds,
               intent = excluded.intent,
               created_at = excluded.created_at",
            params![
                workspace_id,
                canonical_return_at,
                reserve_seconds,
                intent,
                created_at
            ],
        )?;
        Ok(AttentionHorizon {
            workspace_id: workspace_id.to_owned(),
            return_at: canonical_return_at,
            reserve_seconds,
            intent: intent.map(str::to_owned),
            created_at,
        })
    }

    pub fn clear_horizon(&self, workspace_id: &str) -> Result<bool, StoreError> {
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let Some(horizon) = read_horizon(&tx, workspace_id)? else {
            return Ok(false);
        };
        // A returning client can beat the first queue tick after sleep.
        if horizon.is_wrapped() {
            crate::queue::pause_for_wrap(&tx)?;
        }
        tx.execute(
            "DELETE FROM attention_horizon WHERE workspace_id = ?1",
            [workspace_id],
        )?;
        tx.commit()?;
        Ok(true)
    }
}
