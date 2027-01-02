//! Projects, agent profiles, conversation bindings, ACP sessions, and persisted runs.

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::Value;

use crate::error::StoreError;
use crate::model::{
    AgentProfile, ConversationScope, Message, MessageRole, Project, ProjectReference, RunRecord,
    RunStatus, new_agent_id, new_project_id, now_rfc3339, validate_agent_executable,
    validate_project_path,
};
use crate::store::{Store, insert_message};

fn non_empty(field: &str, value: &str, max_chars: usize) -> Result<(), StoreError> {
    if value.trim().is_empty() {
        return Err(StoreError::InvalidInput(format!(
            "{field} must not be empty"
        )));
    }
    if value.chars().count() > max_chars {
        return Err(StoreError::InvalidInput(format!(
            "{field} must be at most {max_chars} characters"
        )));
    }
    Ok(())
}

fn validate_optional_model(model: &Option<String>) -> Result<(), StoreError> {
    if let Some(model) = model {
        non_empty("model", model, 200)?;
    }
    Ok(())
}

fn validate_tools_json(tools: &str) -> Result<(), StoreError> {
    let parsed: Value = serde_json::from_str(tools)
        .map_err(|error| StoreError::InvalidInput(format!("tools must be valid JSON: {error}")))?;
    if !parsed.is_array() {
        return Err(StoreError::InvalidInput(
            "tools must be a JSON array".to_string(),
        ));
    }
    Ok(())
}

fn validate_plan_json(plan: &Option<String>) -> Result<(), StoreError> {
    if let Some(plan) = plan {
        let parsed: Value = serde_json::from_str(plan).map_err(|error| {
            StoreError::InvalidInput(format!("plan must be valid JSON: {error}"))
        })?;
        if !parsed.is_array() {
            return Err(StoreError::InvalidInput(
                "plan must be a JSON array".to_string(),
            ));
        }
    }
    Ok(())
}

/// Plan chunk payloads carry either a JSON array or `null` (no plan).
fn validate_plan_payload(plan: &str) -> Result<(), StoreError> {
    let parsed: Value = serde_json::from_str(plan)
        .map_err(|error| StoreError::InvalidInput(format!("plan must be valid JSON: {error}")))?;
    if !parsed.is_array() && !parsed.is_null() {
        return Err(StoreError::InvalidInput(
            "plan must be a JSON array or null".to_string(),
        ));
    }
    Ok(())
}

fn read_project(row: &rusqlite::Row<'_>) -> rusqlite::Result<Project> {
    Ok(Project {
        id: row.get(0)?,
        name: row.get(1)?,
        path: row.get(2)?,
        created_at: row.get(3)?,
    })
}

fn read_agent(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentProfile> {
    let args_json: String = row.get(3)?;
    let args = serde_json::from_str(&args_json).unwrap_or_default();
    Ok(AgentProfile {
        id: row.get(0)?,
        name: row.get(1)?,
        executable: row.get(2)?,
        args,
        project_id: row.get(4)?,
        model: row.get(5)?,
        created_at: row.get(6)?,
    })
}

fn read_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<RunRecord> {
    let status: String = row.get(6)?;
    Ok(RunRecord {
        id: row.get(0)?,
        line_id: row.get(1)?,
        user_message_id: row.get(2)?,
        assistant_message_id: row.get(3)?,
        agent_id: row.get(4)?,
        model: row.get(5)?,
        status: RunStatus::parse_db(&status).unwrap_or(RunStatus::Failed),
        error: row.get(7)?,
        text: row.get(8)?,
        tools: row.get(9)?,
        plan: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

const RUN_COLUMNS: &str = "id, line_id, user_message_id, assistant_message_id, agent_id, model, status, error, text, tools, plan, created_at, updated_at";

/// One chronological window of a conversation's persisted runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunHistoryPage {
    pub items: Vec<RunRecord>,
    /// Total number of runs persisted for the conversation.
    pub total: usize,
    /// Zero-based index of the first returned run in ascending order.
    pub start: usize,
}

impl Store {
    // ------------------------------------------------------------------ projects

    pub fn list_projects(&self, workspace_id: &str) -> Result<Vec<Project>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        let mut stmt = conn
            .prepare("SELECT id, name, path, created_at FROM projects ORDER BY created_at, id")?;
        let rows = stmt.query_map([], read_project)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_project(&self, workspace_id: &str, project_id: &str) -> Result<Project, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        project_by_id(&conn, project_id)?
            .ok_or_else(|| StoreError::ProjectNotFound(project_id.into()))
    }

    pub fn create_project(
        &self,
        workspace_id: &str,
        name: &str,
        path: &str,
    ) -> Result<Project, StoreError> {
        non_empty("project name", name, 200)?;
        non_empty("project path", path, 4096)?;
        validate_project_path(path).map_err(StoreError::InvalidInput)?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_unique_project_path(&tx, path, None)?;
        let project = Project {
            id: new_project_id(),
            name: name.trim().to_string(),
            path: path.to_string(),
            created_at: now_rfc3339(),
        };
        tx.execute(
            "INSERT INTO projects (id, name, path, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![project.id, project.name, project.path, project.created_at],
        )?;
        tx.commit()?;
        Ok(project)
    }

    pub fn delete_project(&self, workspace_id: &str, project_id: &str) -> Result<(), StoreError> {
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        project_by_id(&tx, project_id)?
            .ok_or_else(|| StoreError::ProjectNotFound(project_id.into()))?;
        let agents: i64 = tx.query_row(
            "SELECT COUNT(*) FROM agents WHERE project_id = ?1",
            params![project_id],
            |row| row.get(0),
        )?;
        let scopes: i64 = tx.query_row(
            "SELECT COUNT(*) FROM conversation_scopes WHERE project_id = ?1",
            params![project_id],
            |row| row.get(0),
        )?;
        if agents > 0 || scopes > 0 {
            return Err(StoreError::InvalidInput(
                "project is still used by an agent or conversation".to_string(),
            ));
        }
        tx.execute("DELETE FROM projects WHERE id = ?1", params![project_id])?;
        tx.commit()?;
        Ok(())
    }

    // ------------------------------------------------------------------ agents

    pub fn list_agents(&self, workspace_id: &str) -> Result<Vec<AgentProfile>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, executable, args, project_id, model, created_at
             FROM agents ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map([], read_agent)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
    ) -> Result<AgentProfile, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        agent_by_id(&conn, agent_id)?.ok_or_else(|| StoreError::AgentNotFound(agent_id.into()))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_agent(
        &self,
        workspace_id: &str,
        id: Option<&str>,
        name: &str,
        executable: &str,
        args: &[String],
        project_id: Option<&str>,
        model: Option<&str>,
    ) -> Result<AgentProfile, StoreError> {
        let mut agent = validate_agent_input(
            name,
            executable,
            project_id.map(str::to_string),
            model.map(str::to_string),
        )?;
        agent.args = args.to_vec();
        let generated_id = id.is_none();
        let id = match id {
            Some(id) => {
                non_empty("agent id", id, 128)?;
                id.to_string()
            }
            None => new_agent_id(),
        };
        if !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err(StoreError::InvalidInput(
                "agent id may only contain letters, digits, '-' and '_'".to_string(),
            ));
        }
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if agent_by_id(&tx, &id)?.is_some() {
            return Err(StoreError::InvalidInput(format!(
                "agent id already exists: {id}"
            )));
        }
        let args_json = serde_json::to_string(&agent.args)
            .map_err(|error| StoreError::InvalidInput(error.to_string()))?;
        // One executable profile per workspace: concurrent discovery or repeated
        // provisioning must converge on the same agent instead of duplicating it.
        if generated_id
            && let Some(existing_id) = tx
                .query_row(
                    "SELECT id FROM agents
                     WHERE lower(executable) = lower(?1) AND args = ?2
                     ORDER BY created_at, id LIMIT 1",
                    params![agent.executable, args_json],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
            && let Some(existing) = agent_by_id(&tx, &existing_id)?
        {
            return Ok(existing);
        }
        if let Some(project_id) = &agent.project_id {
            ensure_project_exists(&tx, project_id)?;
        }
        let profile = AgentProfile {
            id,
            created_at: now_rfc3339(),
            name: agent.name,
            executable: agent.executable,
            args: agent.args,
            project_id: agent.project_id,
            model: agent.model,
        };
        tx.execute(
            "INSERT INTO agents (id, name, executable, args, project_id, model, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                profile.id,
                profile.name,
                profile.executable,
                args_json,
                profile.project_id,
                profile.model,
                profile.created_at
            ],
        )?;
        tx.commit()?;
        Ok(profile)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
        name: &str,
        executable: &str,
        args: &[String],
        project_id: Option<&str>,
        model: Option<&str>,
    ) -> Result<AgentProfile, StoreError> {
        let mut agent = validate_agent_input(
            name,
            executable,
            project_id.map(str::to_string),
            model.map(str::to_string),
        )?;
        agent.args = args.to_vec();
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = agent_by_id(&tx, agent_id)?
            .ok_or_else(|| StoreError::AgentNotFound(agent_id.to_string()))?;
        if let Some(project_id) = &agent.project_id {
            ensure_project_exists(&tx, project_id)?;
        }
        let args_json = serde_json::to_string(&agent.args)
            .map_err(|error| StoreError::InvalidInput(error.to_string()))?;
        let duplicate: Option<String> = tx
            .query_row(
                "SELECT id FROM agents
                 WHERE lower(executable) = lower(?1) AND args = ?2 AND id != ?3
                 LIMIT 1",
                params![agent.executable, args_json, agent_id],
                |row| row.get(0),
            )
            .optional()?;
        if duplicate.is_some() {
            return Err(StoreError::InvalidInput(
                "an agent with this executable and arguments already exists".to_string(),
            ));
        }
        tx.execute(
            "UPDATE agents SET name = ?1, executable = ?2, args = ?3, project_id = ?4,
             model = ?5 WHERE id = ?6",
            params![
                agent.name,
                agent.executable,
                args_json,
                agent.project_id,
                agent.model,
                agent_id
            ],
        )?;
        tx.commit()?;
        Ok(AgentProfile {
            id: existing.id,
            created_at: existing.created_at,
            ..agent
        })
    }

    pub fn delete_agent(&self, workspace_id: &str, agent_id: &str) -> Result<(), StoreError> {
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        agent_by_id(&tx, agent_id)?
            .ok_or_else(|| StoreError::AgentNotFound(agent_id.to_string()))?;
        tx.execute("DELETE FROM agents WHERE id = ?1", params![agent_id])?;
        tx.execute(
            "UPDATE conversation_scopes SET agent_id = NULL WHERE agent_id = ?1",
            params![agent_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    // ------------------------------------------------------------- conversation scope

    pub fn get_scope(
        &self,
        workspace_id: &str,
        line_id: &str,
    ) -> Result<Option<ConversationScope>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        scope_by_line(&conn, line_id)
    }

    /// Lists every conversation scope of one Home in one batched query.
    pub fn list_scopes(&self, workspace_id: &str) -> Result<Vec<ConversationScope>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        read_all_scopes(&conn)
    }

    /// Inserts or replaces a conversation's execution binding; requires the line to exist.
    pub fn set_scope(
        &self,
        workspace_id: &str,
        scope: &ConversationScope,
    ) -> Result<ConversationScope, StoreError> {
        if let Some(project_id) = &scope.project_id {
            self.get_project(workspace_id, project_id)?;
        }
        if let Some(agent_id) = &scope.agent_id {
            self.get_agent(workspace_id, agent_id)?;
        }
        validate_optional_model(&scope.model)?;
        let mut reference_ids = HashSet::new();
        for reference in &scope.reference_projects {
            reference.validate().map_err(StoreError::InvalidInput)?;
            if scope.project_id.as_deref() == Some(reference.project_id.as_str()) {
                return Err(StoreError::InvalidInput(
                    "primary project cannot also be a reference".into(),
                ));
            }
            if !reference_ids.insert(reference.project_id.as_str()) {
                return Err(StoreError::InvalidInput(
                    "reference projects must be unique".into(),
                ));
            }
            self.get_project(workspace_id, &reference.project_id)?;
        }
        let references_json = serde_json::to_string(&scope.reference_projects)
            .map_err(|error| StoreError::InvalidInput(error.to_string()))?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM lines WHERE id = ?1",
                params![scope.line_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StoreError::LineNotFound(scope.line_id.clone()));
        }
        let current = scope_by_line(&tx, &scope.line_id)?.unwrap_or_default();
        if current.workspace_generation != scope.workspace_generation {
            return Err(StoreError::InvalidInput(
                "SCOPE_CHANGED: reload the workspace binding".into(),
            ));
        }
        let mut saved = scope.clone();
        if current.project_id != saved.project_id
            || current.worktree_path != saved.worktree_path
            || current.worktree_branch != saved.worktree_branch
            || current.reference_projects != saved.reference_projects
            || current.worktree_isolated != saved.worktree_isolated
        {
            saved.workspace_generation = saved
                .workspace_generation
                .checked_add(1)
                .ok_or_else(|| StoreError::InvalidInput("workspace generation exhausted".into()))?;
        }
        tx.execute(
            "INSERT INTO conversation_scopes
             (line_id, project_id, worktree_path, worktree_branch, agent_id, model, workspace_generation, reference_projects, worktree_isolated)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(line_id) DO UPDATE SET
               project_id = excluded.project_id,
               worktree_path = excluded.worktree_path,
               worktree_branch = excluded.worktree_branch,
               agent_id = excluded.agent_id,
               model = excluded.model,
               workspace_generation = excluded.workspace_generation,
               reference_projects = excluded.reference_projects,
               worktree_isolated = excluded.worktree_isolated",
            params![saved.line_id, saved.project_id, saved.worktree_path, saved.worktree_branch,
                    saved.agent_id, saved.model, saved.workspace_generation, references_json, saved.worktree_isolated],
        )?;
        tx.commit()?;
        Ok(saved)
    }

    // -------------------------------------------------------------- ACP sessions

    pub fn agent_session(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        agent_id: &str,
        cwd: &str,
    ) -> Result<Option<String>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        conn.query_row(
            "SELECT session_id FROM agent_sessions
             WHERE conversation_id = ?1 AND agent_id = ?2 AND cwd = ?3",
            params![conversation_id, agent_id, cwd],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn save_agent_session(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        agent_id: &str,
        cwd: &str,
        session_id: &str,
    ) -> Result<(), StoreError> {
        non_empty("session id", session_id, 512)?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO agent_sessions (conversation_id, agent_id, cwd, session_id, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(conversation_id, agent_id, cwd) DO UPDATE SET
               session_id = excluded.session_id,
               updated_at = excluded.updated_at",
            params![conversation_id, agent_id, cwd, session_id, now_rfc3339()],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Clears stored ACP session ids for one conversation and Agent so the
    /// next prompt starts a fresh agent session. Fovea messages and runs stay.
    pub fn clear_agent_session(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        agent_id: &str,
    ) -> Result<usize, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        Ok(conn.execute(
            "DELETE FROM agent_sessions WHERE conversation_id = ?1 AND agent_id = ?2",
            params![conversation_id, agent_id],
        )?)
    }

    // -------------------------------------------------------------------- runs

    #[allow(clippy::too_many_arguments)]
    pub fn create_run(
        &self,
        workspace_id: &str,
        id: &str,
        line_id: &str,
        user_message_id: &str,
        agent_id: &str,
        model: Option<&str>,
    ) -> Result<RunRecord, StoreError> {
        non_empty("run id", id, 128)?;
        validate_optional_model(&model.map(str::to_string))?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_line_exists(&tx, line_id)?;
        let run = insert_run(&tx, id, line_id, user_message_id, agent_id, model)?;
        tx.commit()?;
        Ok(run)
    }

    /// Persists the user message and a pending run in one transaction before
    /// the agent is prompted. A failed insert rolls back both.
    #[allow(clippy::too_many_arguments)]
    pub fn begin_run(
        &self,
        workspace_id: &str,
        id: &str,
        line_id: &str,
        agent_id: &str,
        model: Option<&str>,
        user_content: &str,
    ) -> Result<(Message, RunRecord), StoreError> {
        non_empty("run id", id, 128)?;
        validate_optional_model(&model.map(str::to_string))?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let duplicate: Option<i64> = tx
            .query_row("SELECT 1 FROM runs WHERE id = ?1", params![id], |row| {
                row.get(0)
            })
            .optional()?;
        if duplicate.is_some() {
            return Err(StoreError::InvalidInput(format!(
                "run id already exists: {id}"
            )));
        }
        let message = insert_message(&tx, workspace_id, line_id, MessageRole::User, user_content)?;
        let run = insert_run(&tx, id, line_id, &message.id, agent_id, model)?;
        tx.commit()?;
        Ok((message, run))
    }

    /// Appends streamed output increments and throttled tool/plan snapshots to
    /// the run's chunk buffer instead of rewriting the full run row.
    pub fn append_run_output(
        &self,
        workspace_id: &str,
        id: &str,
        text_chunk: &str,
        tools: Option<&str>,
        plan: Option<&str>,
    ) -> Result<(), StoreError> {
        if let Some(tools) = tools {
            validate_tools_json(tools)?;
        }
        if let Some(plan) = plan {
            validate_plan_payload(plan)?;
        }
        let has_text = !text_chunk.is_empty();
        if !has_text && tools.is_none() && plan.is_none() {
            return Ok(());
        }
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_run_exists(&tx, id)?;
        let mut seq: i64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM run_chunks WHERE run_id = ?1",
            params![id],
            |row| row.get(0),
        )?;
        let now = now_rfc3339();
        let mut chunks: Vec<(&str, &str)> = Vec::with_capacity(3);
        if has_text {
            chunks.push(("text", text_chunk));
        }
        if let Some(tools) = tools {
            chunks.push(("tools", tools));
        }
        if let Some(plan) = plan {
            chunks.push(("plan", plan));
        }
        for (kind, payload) in chunks {
            seq += 1;
            tx.execute(
                "INSERT INTO run_chunks (run_id, seq, kind, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, seq, kind, payload, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Periodically folds buffered chunks into the run snapshot row.
    pub fn checkpoint_run(&self, workspace_id: &str, id: &str) -> Result<(), StoreError> {
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        fold_run_chunks(&tx, workspace_id, id)?;
        tx.commit()?;
        Ok(())
    }

    /// Atomically stores an assistant message (when present) and the terminal
    /// run snapshot, dropping the chunk buffer in the same transaction.
    #[allow(clippy::too_many_arguments)]
    pub fn finish_run(
        &self,
        workspace_id: &str,
        id: &str,
        status: RunStatus,
        error: Option<&str>,
        text: &str,
        tools: &str,
        plan: Option<&str>,
        assistant_content: Option<&str>,
    ) -> Result<Option<Message>, StoreError> {
        if status == RunStatus::Running {
            return Err(StoreError::InvalidInput(
                "finish_run requires a terminal run status".to_string(),
            ));
        }
        validate_tools_json(tools)?;
        validate_plan_json(&plan.map(str::to_string))?;
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let line_id: Option<String> = tx
            .query_row(
                "SELECT line_id FROM runs WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(line_id) = line_id else {
            return Err(StoreError::RunNotFound(id.to_string()));
        };
        let assistant = match assistant_content {
            Some(content) => Some(insert_message(
                &tx,
                workspace_id,
                &line_id,
                MessageRole::Assistant,
                content,
            )?),
            None => None,
        };
        tx.execute(
            "UPDATE runs SET status = ?1, error = ?2, text = ?3, tools = ?4, plan = ?5,
             assistant_message_id = COALESCE(?6, assistant_message_id), updated_at = ?7
             WHERE id = ?8",
            params![
                status.as_str(),
                error,
                text,
                tools,
                plan,
                assistant.as_ref().map(|message| message.id.as_str()),
                now_rfc3339(),
                id
            ],
        )?;
        tx.execute("DELETE FROM run_chunks WHERE run_id = ?1", params![id])?;
        tx.commit()?;
        Ok(assistant)
    }

    /// Compensates a run whose agent never started: removes the still-running
    /// run, its buffered chunks, and its user message in one transaction.
    pub fn discard_run(&self, workspace_id: &str, id: &str) -> Result<bool, StoreError> {
        let mut conn = self.open_home_conn(workspace_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, String, Option<String>, String)> = tx
            .query_row(
                "SELECT line_id, user_message_id, assistant_message_id, status FROM runs WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let Some((line_id, user_message_id, assistant_message_id, status)) = row else {
            return Ok(false);
        };
        if status != "running" || assistant_message_id.is_some() {
            return Ok(false);
        }
        tx.execute("DELETE FROM run_chunks WHERE run_id = ?1", params![id])?;
        tx.execute("DELETE FROM runs WHERE id = ?1", params![id])?;
        tx.execute(
            "DELETE FROM messages WHERE id = ?1 AND line_id = ?2",
            params![user_message_id, line_id],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Snapshot update for an existing run; validates status and JSON payloads.
    #[allow(clippy::too_many_arguments)]
    pub fn update_run(
        &self,
        workspace_id: &str,
        id: &str,
        status: RunStatus,
        error: Option<&str>,
        text: &str,
        tools: &str,
        plan: Option<&str>,
        assistant_message_id: Option<&str>,
    ) -> Result<(), StoreError> {
        validate_tools_json(tools)?;
        validate_plan_json(&plan.map(str::to_string))?;
        let conn = self.open_home_conn(workspace_id)?;
        let updated = conn.execute(
            "UPDATE runs SET status = ?1, error = ?2, text = ?3, tools = ?4, plan = ?5,
             assistant_message_id = COALESCE(?6, assistant_message_id), updated_at = ?7
             WHERE id = ?8",
            params![
                status.as_str(),
                error,
                text,
                tools,
                plan,
                assistant_message_id,
                now_rfc3339(),
                id
            ],
        )?;
        if updated == 0 {
            return Err(StoreError::RunNotFound(id.to_string()));
        }
        Ok(())
    }

    /// Store a bounded, immutable patch. Only the daemon writes evidence.
    pub fn record_patch(&self, workspace: &str, run: &str, patch: &str) -> Result<(), StoreError> {
        self.open_home_conn(workspace)?.execute(
            "INSERT INTO run_evidence(run_id,patch) VALUES(?1,?2)",
            params![run, patch],
        )?;
        Ok(())
    }

    pub fn run_patch(&self, workspace: &str, run: &str) -> Result<Option<String>, StoreError> {
        Ok(self
            .open_home_conn(workspace)?
            .query_row(
                "SELECT patch FROM run_evidence WHERE run_id=?1",
                [run],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Bounded cross-project inbox, with compact version-bound evidence counts.
    pub fn recent_results(&self, workspace: &str) -> Result<Vec<Value>, StoreError> {
        let conn = self.open_home_conn(workspace)?;
        let mut query = conn.prepare(
            "SELECT id,line_id,user_message_id,assistant_message_id,agent_id,substr(text,1,240),updated_at,tools,EXISTS(SELECT 1 FROM run_evidence WHERE run_id=runs.id) FROM runs WHERE status='completed' AND assistant_message_id IS NOT NULL ORDER BY updated_at DESC,rowid DESC LIMIT 128",
        )?;
        let rows = query.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, bool>(8)?,
            ))
        })?;
        let mut results = Vec::new();
        for row in rows {
            let (id, conversation, user, assistant, agent, text, updated_at, tools, has_patch) =
                row?;
            let parsed: Vec<Value> = serde_json::from_str::<Value>(&tools)
                .ok()
                .and_then(|value| value.as_array().cloned())
                .unwrap_or_default();
            let completed = parsed
                .iter()
                .filter(|tool| {
                    matches!(
                        tool.get("status").and_then(Value::as_str),
                        Some(status)
                            if status.eq_ignore_ascii_case("completed") || status.eq_ignore_ascii_case("done")
                    )
                })
                .count();
            let failed = parsed
                .iter()
                .filter(|tool| {
                    matches!(
                        tool.get("status").and_then(Value::as_str),
                        Some(status)
                            if status.eq_ignore_ascii_case("failed") || status.eq_ignore_ascii_case("error")
                    )
                })
                .count();
            results.push(serde_json::json!({
                "id": id,
                "conversationId": conversation,
                "userMessageId": user,
                "assistantMessageId": assistant,
                "agentId": agent,
                "text": text,
                "updatedAt": updated_at,
                "evidence": {
                    "total": parsed.len(),
                    "completed": completed,
                    "failed": failed,
                    "hasPatch": has_patch,
                },
            }));
        }
        Ok(results)
    }

    pub fn evidence_ids(&self, workspace: &str, line: &str) -> Result<HashSet<String>, StoreError> {
        let conn = self.open_home_conn(workspace)?;
        let mut query = conn.prepare(
            "SELECT run_id FROM run_evidence JOIN runs ON runs.id=run_id WHERE line_id=?1",
        )?;
        Ok(query
            .query_map([line], |row| row.get(0))?
            .collect::<Result<_, _>>()?)
    }

    pub fn list_runs(
        &self,
        workspace_id: &str,
        line_id: &str,
    ) -> Result<Vec<RunRecord>, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        let mut stmt = conn.prepare(&format!(
            "SELECT {RUN_COLUMNS} FROM runs WHERE line_id = ?1 ORDER BY created_at, rowid"
        ))?;
        let rows = stmt.query_map(params![line_id], read_run)?;
        let mut runs = rows.collect::<Result<Vec<_>, _>>()?;
        attach_run_chunks(&conn, &mut runs, Some(line_id))?;
        Ok(runs)
    }

    /// Returns one chronological window of persisted runs for a conversation.
    ///
    /// `before` is the exclusive end offset in ascending run order; `None`
    /// selects the newest window. Runs are ordered like [`Store::list_runs`]
    /// and include buffered in-flight chunks.
    pub fn run_history_page(
        &self,
        workspace_id: &str,
        line_id: &str,
        before: Option<usize>,
        limit: usize,
    ) -> Result<RunHistoryPage, StoreError> {
        let limit = limit.max(1);
        let conn = self.open_home_conn(workspace_id)?;
        ensure_line_exists(&conn, line_id)?;
        let total: i64 = conn.query_row(
            "SELECT COUNT(*) FROM runs WHERE line_id = ?1",
            params![line_id],
            |row| row.get(0),
        )?;
        let total = usize::try_from(total).map_err(|_| StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason: format!("run count overflow on line {line_id}"),
        })?;
        let end = before.unwrap_or(total).min(total);
        let start = end.saturating_sub(limit);
        let window = i64::try_from(end - start).map_err(|_| StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason: format!("run window overflow on line {line_id}"),
        })?;
        let offset = i64::try_from(start).map_err(|_| StoreError::CorruptHome {
            workspace_id: workspace_id.to_string(),
            reason: format!("run window overflow on line {line_id}"),
        })?;
        let mut stmt = conn.prepare(&format!(
            "SELECT {RUN_COLUMNS} FROM runs WHERE line_id = ?1 ORDER BY created_at, rowid LIMIT ?2 OFFSET ?3"
        ))?;
        let rows = stmt.query_map(params![line_id, window, offset], read_run)?;
        let mut items = rows.collect::<Result<Vec<_>, _>>()?;
        attach_run_chunks(&conn, &mut items, Some(line_id))?;
        Ok(RunHistoryPage {
            items,
            total,
            start,
        })
    }

    /// Returns one persisted run belonging to `line_id`, with buffered chunks applied.
    pub fn get_run(
        &self,
        workspace_id: &str,
        line_id: &str,
        run_id: &str,
    ) -> Result<RunRecord, StoreError> {
        let conn = self.open_home_conn(workspace_id)?;
        ensure_line_exists(&conn, line_id)?;
        let mut stmt = conn.prepare(&format!(
            "SELECT {RUN_COLUMNS} FROM runs WHERE line_id = ?1 AND id = ?2"
        ))?;
        let rows = stmt.query_map(params![line_id, run_id], read_run)?;
        let mut runs = rows.collect::<Result<Vec<_>, _>>()?;
        if runs.is_empty() {
            return Err(StoreError::RunNotFound(run_id.to_string()));
        }
        attach_run_chunks(&conn, &mut runs, Some(line_id))?;
        Ok(runs.remove(0))
    }

    /// Marks runs left `running` by a previous daemon as interrupted, folding
    /// any buffered stream chunks into their snapshot first.
    pub(crate) fn interrupt_running_runs(conn: &rusqlite::Connection) -> Result<usize, StoreError> {
        let tx = conn.unchecked_transaction()?;
        let workspace_id: String =
            tx.query_row("SELECT id FROM home_meta LIMIT 1", [], |row| row.get(0))?;
        let running: Vec<String> = {
            let mut stmt = tx.prepare("SELECT id FROM runs WHERE status = 'running'")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for id in &running {
            fold_run_chunks(&tx, &workspace_id, id)?;
        }
        let now = now_rfc3339();
        let updated = tx.execute(
            "UPDATE runs SET status = 'interrupted',
             error = COALESCE(error, 'daemon restarted before the run finished'),
             updated_at = ?1 WHERE status = 'running'",
            params![now],
        )?;
        tx.commit()?;
        Ok(updated)
    }
}

fn project_by_id(
    conn: &rusqlite::Connection,
    project_id: &str,
) -> Result<Option<Project>, StoreError> {
    conn.query_row(
        "SELECT id, name, path, created_at FROM projects WHERE id = ?1",
        params![project_id],
        read_project,
    )
    .optional()
    .map_err(Into::into)
}

fn ensure_project_exists(conn: &rusqlite::Connection, project_id: &str) -> Result<(), StoreError> {
    if project_by_id(conn, project_id)?.is_none() {
        return Err(StoreError::ProjectNotFound(project_id.to_string()));
    }
    Ok(())
}

fn ensure_unique_project_path(
    conn: &rusqlite::Connection,
    path: &str,
    except_id: Option<&str>,
) -> Result<(), StoreError> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM projects WHERE path = ?1",
            params![path],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(existing) = existing
        && except_id != Some(existing.as_str())
    {
        return Err(StoreError::InvalidInput(format!(
            "a project already exists at {path}"
        )));
    }
    Ok(())
}

fn agent_by_id(
    conn: &rusqlite::Connection,
    agent_id: &str,
) -> Result<Option<AgentProfile>, StoreError> {
    conn.query_row(
        "SELECT id, name, executable, args, project_id, model, created_at
         FROM agents WHERE id = ?1",
        params![agent_id],
        read_agent,
    )
    .optional()
    .map_err(Into::into)
}

fn validate_agent_input(
    name: &str,
    executable: &str,
    project_id: Option<String>,
    model: Option<String>,
) -> Result<AgentProfile, StoreError> {
    non_empty("agent name", name, 200)?;
    non_empty("agent executable", executable, 4096)?;
    validate_agent_executable(executable).map_err(StoreError::InvalidInput)?;
    validate_optional_model(&model)?;
    Ok(AgentProfile {
        id: String::new(),
        name: name.trim().to_string(),
        executable: executable.to_string(),
        args: Vec::new(),
        project_id,
        model,
        created_at: String::new(),
    })
}

fn parse_reference_projects(
    text: &str,
    line_id: &str,
) -> Result<Vec<ProjectReference>, StoreError> {
    let references: Vec<ProjectReference> =
        serde_json::from_str(text).map_err(|error| StoreError::CorruptHome {
            workspace_id: line_id.to_string(),
            reason: format!("conversation scope has invalid reference_projects JSON: {error}"),
        })?;
    for reference in &references {
        reference
            .validate()
            .map_err(|reason| StoreError::CorruptHome {
                workspace_id: line_id.to_string(),
                reason,
            })?;
    }
    Ok(references)
}

fn scope_by_line(
    conn: &rusqlite::Connection,
    line_id: &str,
) -> Result<Option<ConversationScope>, StoreError> {
    let row = conn
        .query_row(
            "SELECT line_id, project_id, worktree_path, worktree_branch, agent_id, model, workspace_generation, reference_projects, worktree_isolated
             FROM conversation_scopes WHERE line_id = ?1",
            params![line_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, u32>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, bool>(8)?,
                ))
            },
        )
        .optional()?;
    row.map(
        |(
            line_id,
            project_id,
            worktree_path,
            worktree_branch,
            agent_id,
            model,
            workspace_generation,
            refs,
            worktree_isolated,
        )| {
            Ok(ConversationScope {
                line_id: line_id.clone(),
                project_id,
                worktree_path,
                worktree_branch,
                worktree_isolated,
                reference_projects: parse_reference_projects(&refs, &line_id)?,
                agent_id,
                model,
                workspace_generation,
            })
        },
    )
    .transpose()
}

pub(crate) fn read_all_projects(conn: &rusqlite::Connection) -> Result<Vec<Project>, StoreError> {
    let mut stmt =
        conn.prepare("SELECT id, name, path, created_at FROM projects ORDER BY created_at, id")?;
    let rows = stmt.query_map([], read_project)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub(crate) fn read_all_agents(
    conn: &rusqlite::Connection,
) -> Result<Vec<AgentProfile>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, name, executable, args, project_id, model, created_at
         FROM agents ORDER BY created_at, id",
    )?;
    let rows = stmt.query_map([], read_agent)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub(crate) fn read_all_scopes(
    conn: &rusqlite::Connection,
) -> Result<Vec<ConversationScope>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT line_id, project_id, worktree_path, worktree_branch, agent_id, model, workspace_generation, reference_projects, worktree_isolated
         FROM conversation_scopes ORDER BY line_id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            ConversationScope {
                line_id: row.get(0)?,
                project_id: row.get(1)?,
                worktree_path: row.get(2)?,
                worktree_branch: row.get(3)?,
                worktree_isolated: row.get(8)?,
                reference_projects: Vec::new(),
                agent_id: row.get(4)?,
                model: row.get(5)?,
                workspace_generation: row.get(6)?,
            },
            row.get::<_, String>(7)?,
        ))
    })?;
    let mut scopes = Vec::new();
    for row in rows {
        let (mut scope, refs) = row?;
        scope.reference_projects = parse_reference_projects(&refs, &scope.line_id)?;
        scopes.push(scope);
    }
    Ok(scopes)
}

pub(crate) fn read_all_runs(conn: &rusqlite::Connection) -> Result<Vec<RunRecord>, StoreError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {RUN_COLUMNS} FROM runs ORDER BY line_id, created_at, rowid"
    ))?;
    let rows = stmt.query_map([], read_run)?;
    let mut runs = rows.collect::<Result<Vec<_>, _>>()?;
    attach_run_chunks(conn, &mut runs, None)?;
    Ok(runs)
}

fn ensure_line_exists(conn: &Connection, line_id: &str) -> Result<(), StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM lines WHERE id = ?1",
            params![line_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(StoreError::LineNotFound(line_id.to_string()));
    }
    Ok(())
}

fn ensure_run_exists(conn: &Connection, id: &str) -> Result<(), StoreError> {
    let exists: Option<i64> = conn
        .query_row("SELECT 1 FROM runs WHERE id = ?1", params![id], |row| {
            row.get(0)
        })
        .optional()?;
    if exists.is_none() {
        return Err(StoreError::RunNotFound(id.to_string()));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_run(
    tx: &Transaction<'_>,
    id: &str,
    line_id: &str,
    user_message_id: &str,
    agent_id: &str,
    model: Option<&str>,
) -> Result<RunRecord, StoreError> {
    let now = now_rfc3339();
    let run = RunRecord {
        id: id.to_string(),
        line_id: line_id.to_string(),
        user_message_id: user_message_id.to_string(),
        assistant_message_id: None,
        agent_id: agent_id.to_string(),
        model: model.map(str::to_string),
        status: RunStatus::Running,
        error: None,
        text: String::new(),
        tools: "[]".to_string(),
        plan: None,
        created_at: now.clone(),
        updated_at: now,
    };
    tx.execute(
        &format!(
            "INSERT INTO runs ({RUN_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)"
        ),
        params![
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
        ],
    )?;
    Ok(run)
}

/// Folds buffered stream chunks into the run snapshot row and drops them.
/// Returns whether any chunk was applied.
fn fold_run_chunks(
    conn: &Connection,
    workspace_id: &str,
    run_id: &str,
) -> Result<bool, StoreError> {
    ensure_run_exists(conn, run_id)?;
    let chunks: Vec<(String, String)> = {
        let mut stmt =
            conn.prepare("SELECT kind, payload FROM run_chunks WHERE run_id = ?1 ORDER BY seq")?;
        let rows = stmt.query_map(params![run_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    if chunks.is_empty() {
        return Ok(false);
    }
    let snapshot: Option<(String, String, Option<String>)> = conn
        .query_row(
            "SELECT text, tools, plan FROM runs WHERE id = ?1",
            params![run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((mut text, mut tools, mut plan)) = snapshot else {
        return Err(StoreError::RunNotFound(run_id.to_string()));
    };
    for (kind, payload) in chunks {
        match kind.as_str() {
            "text" => text.push_str(&payload),
            "tools" => tools = payload,
            "plan" => {
                let parsed: Value =
                    serde_json::from_str(&payload).map_err(|error| StoreError::CorruptHome {
                        workspace_id: workspace_id.to_string(),
                        reason: format!("run {run_id} has invalid plan chunk: {error}"),
                    })?;
                plan = match parsed {
                    Value::Null => None,
                    Value::Array(_) => Some(payload),
                    _ => {
                        return Err(StoreError::CorruptHome {
                            workspace_id: workspace_id.to_string(),
                            reason: format!("run {run_id} has a non-array plan chunk"),
                        });
                    }
                };
            }
            _ => {
                return Err(StoreError::CorruptHome {
                    workspace_id: workspace_id.to_string(),
                    reason: format!("run {run_id} has unknown chunk kind {kind:?}"),
                });
            }
        }
    }
    validate_tools_json(&tools)?;
    validate_plan_json(&plan)?;
    conn.execute(
        "UPDATE runs SET text = ?1, tools = ?2, plan = ?3, updated_at = ?4 WHERE id = ?5",
        params![text, tools, plan, now_rfc3339(), run_id],
    )?;
    conn.execute("DELETE FROM run_chunks WHERE run_id = ?1", params![run_id])?;
    Ok(true)
}

/// Overlays buffered chunks onto read runs so readers see in-flight output
/// before the next checkpoint folds it into the snapshot row.
fn attach_run_chunks(
    conn: &Connection,
    runs: &mut [RunRecord],
    line_id: Option<&str>,
) -> Result<(), StoreError> {
    if runs.is_empty() {
        return Ok(());
    }
    let chunks: Vec<(String, String, String)> = match line_id {
        Some(line_id) => {
            let mut stmt = conn.prepare(
                "SELECT c.run_id, c.kind, c.payload FROM run_chunks c
                 JOIN runs r ON r.id = c.run_id
                 WHERE r.line_id = ?1 ORDER BY c.run_id, c.seq",
            )?;
            let rows = stmt.query_map(params![line_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        }
        None => {
            let mut stmt =
                conn.prepare("SELECT run_id, kind, payload FROM run_chunks ORDER BY run_id, seq")?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            rows.collect::<Result<Vec<_>, _>>()?
        }
    };
    if chunks.is_empty() {
        return Ok(());
    }
    let known: HashSet<&str> = runs.iter().map(|run| run.id.as_str()).collect();
    let mut grouped: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for (run_id, kind, payload) in chunks {
        if known.contains(run_id.as_str()) {
            grouped.entry(run_id).or_default().push((kind, payload));
        }
    }
    for run in runs.iter_mut() {
        let Some(pending) = grouped.remove(&run.id) else {
            continue;
        };
        for (kind, payload) in pending {
            match kind.as_str() {
                "text" => run.text.push_str(&payload),
                "tools" => run.tools = payload,
                "plan" => {
                    let parsed: Value = serde_json::from_str(&payload).map_err(|error| {
                        StoreError::InvalidInput(format!(
                            "run {} has invalid plan chunk: {error}",
                            run.id
                        ))
                    })?;
                    run.plan = match parsed {
                        Value::Null => None,
                        Value::Array(_) => Some(payload),
                        _ => {
                            return Err(StoreError::InvalidInput(format!(
                                "run {} has a non-array plan chunk",
                                run.id
                            )));
                        }
                    };
                }
                other => {
                    return Err(StoreError::InvalidInput(format!(
                        "run {} has unknown chunk kind {other:?}",
                        run.id
                    )));
                }
            }
        }
    }
    Ok(())
}
