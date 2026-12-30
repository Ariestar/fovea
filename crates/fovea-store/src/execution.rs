//! Projects, agent profiles, conversation bindings, ACP sessions, and persisted runs.

use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::Value;

use crate::error::StoreError;
use crate::model::{
    AgentProfile, ConversationScope, Project, RunRecord, RunStatus, new_agent_id, new_project_id,
    now_rfc3339, validate_agent_executable, validate_permission_mode, validate_project_path,
};
use crate::store::Store;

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
        permission_mode: row.get(6)?,
        created_at: row.get(7)?,
    })
}

fn read_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<RunRecord> {
    let status: String = row.get(7)?;
    Ok(RunRecord {
        id: row.get(0)?,
        line_id: row.get(1)?,
        user_message_id: row.get(2)?,
        assistant_message_id: row.get(3)?,
        agent_id: row.get(4)?,
        model: row.get(5)?,
        permission_mode: row.get(6)?,
        status: RunStatus::parse_db(&status).unwrap_or(RunStatus::Failed),
        error: row.get(8)?,
        text: row.get(9)?,
        tools: row.get(10)?,
        plan: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

const RUN_COLUMNS: &str = "id, line_id, user_message_id, assistant_message_id, agent_id, model, permission_mode, status, error, text, tools, plan, created_at, updated_at";

impl Store {
    // ------------------------------------------------------------------ projects

    pub fn list_projects(&self, home_id: &str) -> Result<Vec<Project>, StoreError> {
        let conn = self.open_home_conn(home_id)?;
        let mut stmt = conn
            .prepare("SELECT id, name, path, created_at FROM projects ORDER BY created_at, id")?;
        let rows = stmt.query_map([], read_project)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_project(&self, home_id: &str, project_id: &str) -> Result<Project, StoreError> {
        let conn = self.open_home_conn(home_id)?;
        project_by_id(&conn, project_id)?
            .ok_or_else(|| StoreError::ProjectNotFound(project_id.into()))
    }

    pub fn create_project(
        &self,
        home_id: &str,
        name: &str,
        path: &str,
    ) -> Result<Project, StoreError> {
        non_empty("project name", name, 200)?;
        non_empty("project path", path, 4096)?;
        validate_project_path(path).map_err(StoreError::InvalidInput)?;
        let mut conn = self.open_home_conn(home_id)?;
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

    pub fn delete_project(&self, home_id: &str, project_id: &str) -> Result<(), StoreError> {
        let mut conn = self.open_home_conn(home_id)?;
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

    pub fn list_agents(&self, home_id: &str) -> Result<Vec<AgentProfile>, StoreError> {
        let conn = self.open_home_conn(home_id)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, executable, args, project_id, model, permission_mode, created_at
             FROM agents ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map([], read_agent)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_agent(&self, home_id: &str, agent_id: &str) -> Result<AgentProfile, StoreError> {
        let conn = self.open_home_conn(home_id)?;
        agent_by_id(&conn, agent_id)?.ok_or_else(|| StoreError::AgentNotFound(agent_id.into()))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_agent(
        &self,
        home_id: &str,
        id: Option<&str>,
        name: &str,
        executable: &str,
        args: &[String],
        project_id: Option<&str>,
        model: Option<&str>,
        permission_mode: &str,
    ) -> Result<AgentProfile, StoreError> {
        let mut agent = validate_agent_input(
            name,
            executable,
            project_id.map(str::to_string),
            model.map(str::to_string),
            permission_mode,
        )?;
        agent.args = args.to_vec();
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
        let mut conn = self.open_home_conn(home_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if agent_by_id(&tx, &id)?.is_some() {
            return Err(StoreError::InvalidInput(format!(
                "agent id already exists: {id}"
            )));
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
            permission_mode: agent.permission_mode,
        };
        let args_json = serde_json::to_string(&profile.args)
            .map_err(|error| StoreError::InvalidInput(error.to_string()))?;
        tx.execute(
            "INSERT INTO agents (id, name, executable, args, project_id, model, permission_mode, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                profile.id,
                profile.name,
                profile.executable,
                args_json,
                profile.project_id,
                profile.model,
                profile.permission_mode,
                profile.created_at
            ],
        )?;
        tx.commit()?;
        Ok(profile)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_agent(
        &self,
        home_id: &str,
        agent_id: &str,
        name: &str,
        executable: &str,
        args: &[String],
        project_id: Option<&str>,
        model: Option<&str>,
        permission_mode: &str,
    ) -> Result<AgentProfile, StoreError> {
        let mut agent = validate_agent_input(
            name,
            executable,
            project_id.map(str::to_string),
            model.map(str::to_string),
            permission_mode,
        )?;
        agent.args = args.to_vec();
        let mut conn = self.open_home_conn(home_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = agent_by_id(&tx, agent_id)?
            .ok_or_else(|| StoreError::AgentNotFound(agent_id.to_string()))?;
        if let Some(project_id) = &agent.project_id {
            ensure_project_exists(&tx, project_id)?;
        }
        let args_json = serde_json::to_string(&agent.args)
            .map_err(|error| StoreError::InvalidInput(error.to_string()))?;
        tx.execute(
            "UPDATE agents SET name = ?1, executable = ?2, args = ?3, project_id = ?4,
             model = ?5, permission_mode = ?6 WHERE id = ?7",
            params![
                agent.name,
                agent.executable,
                args_json,
                agent.project_id,
                agent.model,
                agent.permission_mode,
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

    pub fn delete_agent(&self, home_id: &str, agent_id: &str) -> Result<(), StoreError> {
        let mut conn = self.open_home_conn(home_id)?;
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
        home_id: &str,
        line_id: &str,
    ) -> Result<Option<ConversationScope>, StoreError> {
        let conn = self.open_home_conn(home_id)?;
        scope_by_line(&conn, line_id)
    }

    /// Inserts or replaces a conversation's execution binding; requires the line to exist.
    pub fn set_scope(
        &self,
        home_id: &str,
        scope: &ConversationScope,
    ) -> Result<ConversationScope, StoreError> {
        if let Some(project_id) = &scope.project_id {
            self.get_project(home_id, project_id)?;
        }
        if let Some(agent_id) = &scope.agent_id {
            self.get_agent(home_id, agent_id)?;
        }
        if let Some(mode) = &scope.permission_mode {
            validate_permission_mode(mode).map_err(StoreError::InvalidInput)?;
        }
        validate_optional_model(&scope.model)?;
        let mut conn = self.open_home_conn(home_id)?;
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
        tx.execute(
            "INSERT INTO conversation_scopes
             (line_id, project_id, worktree_path, worktree_branch, agent_id, model, permission_mode)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(line_id) DO UPDATE SET
               project_id = excluded.project_id,
               worktree_path = excluded.worktree_path,
               worktree_branch = excluded.worktree_branch,
               agent_id = excluded.agent_id,
               model = excluded.model,
               permission_mode = excluded.permission_mode",
            params![
                scope.line_id,
                scope.project_id,
                scope.worktree_path,
                scope.worktree_branch,
                scope.agent_id,
                scope.model,
                scope.permission_mode
            ],
        )?;
        tx.commit()?;
        Ok(scope.clone())
    }

    // -------------------------------------------------------------- ACP sessions

    pub fn agent_session(
        &self,
        home_id: &str,
        conversation_id: &str,
        agent_id: &str,
        cwd: &str,
    ) -> Result<Option<String>, StoreError> {
        let conn = self.open_home_conn(home_id)?;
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
        home_id: &str,
        conversation_id: &str,
        agent_id: &str,
        cwd: &str,
        session_id: &str,
    ) -> Result<(), StoreError> {
        non_empty("session id", session_id, 512)?;
        let mut conn = self.open_home_conn(home_id)?;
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
        home_id: &str,
        conversation_id: &str,
        agent_id: &str,
    ) -> Result<usize, StoreError> {
        let conn = self.open_home_conn(home_id)?;
        Ok(conn.execute(
            "DELETE FROM agent_sessions WHERE conversation_id = ?1 AND agent_id = ?2",
            params![conversation_id, agent_id],
        )?)
    }

    // -------------------------------------------------------------------- runs

    #[allow(clippy::too_many_arguments)]
    pub fn create_run(
        &self,
        home_id: &str,
        id: &str,
        line_id: &str,
        user_message_id: &str,
        agent_id: &str,
        model: Option<&str>,
        permission_mode: &str,
    ) -> Result<RunRecord, StoreError> {
        non_empty("run id", id, 128)?;
        validate_permission_mode(permission_mode).map_err(StoreError::InvalidInput)?;
        validate_optional_model(&model.map(str::to_string))?;
        let mut conn = self.open_home_conn(home_id)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let line_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM lines WHERE id = ?1",
                params![line_id],
                |row| row.get(0),
            )
            .optional()?;
        if line_exists.is_none() {
            return Err(StoreError::LineNotFound(line_id.to_string()));
        }
        let now = now_rfc3339();
        let run = RunRecord {
            id: id.to_string(),
            line_id: line_id.to_string(),
            user_message_id: user_message_id.to_string(),
            assistant_message_id: None,
            agent_id: agent_id.to_string(),
            model: model.map(str::to_string),
            permission_mode: permission_mode.to_string(),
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
                "INSERT INTO runs ({RUN_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)"
            ),
            params![
                run.id,
                run.line_id,
                run.user_message_id,
                run.assistant_message_id,
                run.agent_id,
                run.model,
                run.permission_mode,
                run.status.as_str(),
                run.error,
                run.text,
                run.tools,
                run.plan,
                run.created_at,
                run.updated_at
            ],
        )?;
        tx.commit()?;
        Ok(run)
    }

    /// Snapshot update for an existing run; validates status and JSON payloads.
    #[allow(clippy::too_many_arguments)]
    pub fn update_run(
        &self,
        home_id: &str,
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
        let conn = self.open_home_conn(home_id)?;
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

    pub fn list_runs(&self, home_id: &str, line_id: &str) -> Result<Vec<RunRecord>, StoreError> {
        let conn = self.open_home_conn(home_id)?;
        let mut stmt = conn.prepare(&format!(
            "SELECT {RUN_COLUMNS} FROM runs WHERE line_id = ?1 ORDER BY created_at, rowid"
        ))?;
        let rows = stmt.query_map(params![line_id], read_run)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Marks runs left `running` by a previous daemon as interrupted.
    pub(crate) fn interrupt_running_runs(conn: &rusqlite::Connection) -> Result<usize, StoreError> {
        let now = now_rfc3339();
        conn.execute(
            "UPDATE runs SET status = 'interrupted',
             error = COALESCE(error, 'daemon restarted before the run finished'),
             updated_at = ?1 WHERE status = 'running'",
            params![now],
        )
        .map_err(Into::into)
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
        "SELECT id, name, executable, args, project_id, model, permission_mode, created_at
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
    permission_mode: &str,
) -> Result<AgentProfile, StoreError> {
    non_empty("agent name", name, 200)?;
    non_empty("agent executable", executable, 4096)?;
    validate_agent_executable(executable).map_err(StoreError::InvalidInput)?;
    validate_permission_mode(permission_mode).map_err(StoreError::InvalidInput)?;
    validate_optional_model(&model)?;
    Ok(AgentProfile {
        id: String::new(),
        name: name.trim().to_string(),
        executable: executable.to_string(),
        args: Vec::new(),
        project_id,
        model,
        permission_mode: permission_mode.to_string(),
        created_at: String::new(),
    })
}

fn scope_by_line(
    conn: &rusqlite::Connection,
    line_id: &str,
) -> Result<Option<ConversationScope>, StoreError> {
    conn.query_row(
        "SELECT line_id, project_id, worktree_path, worktree_branch, agent_id, model, permission_mode
         FROM conversation_scopes WHERE line_id = ?1",
        params![line_id],
        |row| {
            Ok(ConversationScope {
                line_id: row.get(0)?,
                project_id: row.get(1)?,
                worktree_path: row.get(2)?,
                worktree_branch: row.get(3)?,
                agent_id: row.get(4)?,
                model: row.get(5)?,
                permission_mode: row.get(6)?,
            })
        },
    )
    .optional()
    .map_err(Into::into)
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
        "SELECT id, name, executable, args, project_id, model, permission_mode, created_at
         FROM agents ORDER BY created_at, id",
    )?;
    let rows = stmt.query_map([], read_agent)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub(crate) fn read_all_scopes(
    conn: &rusqlite::Connection,
) -> Result<Vec<ConversationScope>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT line_id, project_id, worktree_path, worktree_branch, agent_id, model, permission_mode
         FROM conversation_scopes ORDER BY line_id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(ConversationScope {
            line_id: row.get(0)?,
            project_id: row.get(1)?,
            worktree_path: row.get(2)?,
            worktree_branch: row.get(3)?,
            agent_id: row.get(4)?,
            model: row.get(5)?,
            permission_mode: row.get(6)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub(crate) fn read_all_runs(conn: &rusqlite::Connection) -> Result<Vec<RunRecord>, StoreError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {RUN_COLUMNS} FROM runs ORDER BY line_id, created_at, rowid"
    ))?;
    let rows = stmt.query_map([], read_run)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}
