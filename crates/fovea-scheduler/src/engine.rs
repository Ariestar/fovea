//! Persistence and evaluation engine. Every function takes a [`Connection`];
//! the public `Scheduler` wraps mutations in `BEGIN IMMEDIATE` transactions.

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use rusqlite::types::Type;
use rusqlite::{Connection, OptionalExtension, params};
use serde::de::DeserializeOwned;

use crate::model::*;

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS instructions (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    home_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    required_capability TEXT,
    max_attempts INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    dependencies_json TEXT NOT NULL,
    data_refs_json TEXT NOT NULL,
    acceptance_criteria_json TEXT NOT NULL,
    spec_version INTEGER NOT NULL,
    phase TEXT NOT NULL,
    output_artifact_id TEXT,
    terminal_reason TEXT,
    terminal_detail TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    cancelled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_instructions_home ON instructions(home_id);

CREATE TABLE IF NOT EXISTS conditions (
    home_id TEXT NOT NULL,
    key TEXT NOT NULL,
    state TEXT NOT NULL,
    detail TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (home_id, key)
);

CREATE TABLE IF NOT EXISTS artifact_versions (
    home_id TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    digest TEXT NOT NULL,
    content_ref TEXT,
    instruction_id TEXT,
    attempt_id INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (home_id, artifact_id, version)
);

CREATE TABLE IF NOT EXISTS attempts (
    id INTEGER PRIMARY KEY,
    home_id TEXT NOT NULL,
    instruction_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    resolved_data_refs_json TEXT NOT NULL,
    error TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    UNIQUE (home_id, instruction_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS permissions (
    home_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (home_id, capability)
);

CREATE TABLE IF NOT EXISTS acceptance_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    home_id TEXT NOT NULL,
    instruction_id TEXT NOT NULL,
    spec_version INTEGER NOT NULL,
    artifact_id TEXT NOT NULL,
    artifact_version INTEGER NOT NULL,
    digest TEXT NOT NULL,
    passed INTEGER NOT NULL,
    results_json TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    verified_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acceptance_instruction
    ON acceptance_records(home_id, instruction_id, id);
"#;

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Internal row / status helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Active,
    Completed,
    Failed,
    Cancelled,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone)]
struct InstructionRow {
    seq: i64,
    id: String,
    workspace_id: String,
    title: String,
    description: Option<String>,
    required_capability: Option<String>,
    max_attempts: u32,
    attempts: u32,
    dependencies: Vec<Dependency>,
    data_refs: Vec<DataRef>,
    acceptance_criteria: Vec<AcceptanceCriterion>,
    spec_version: i64,
    phase: Phase,
    output_artifact_id: Option<String>,
    terminal_detail: Option<String>,
    last_error: Option<String>,
    created_at: i64,
    updated_at: i64,
    completed_at: Option<i64>,
    cancelled_at: Option<i64>,
}

const INSTRUCTION_SELECT: &str = "SELECT seq, id, home_id, title, description, \
    required_capability, max_attempts, attempts, dependencies_json, data_refs_json, \
    acceptance_criteria_json, spec_version, phase, output_artifact_id, terminal_detail, \
    last_error, created_at, updated_at, completed_at, cancelled_at FROM instructions";

fn corrupt(idx: usize, message: impl Into<String>) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        idx,
        Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message.into(),
        )),
    )
}

fn json_column<T: DeserializeOwned>(idx: usize, raw: &str) -> rusqlite::Result<T> {
    serde_json::from_str(raw)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(idx, Type::Text, Box::new(e)))
}

fn map_instruction_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<InstructionRow> {
    let phase: String = r.get(12)?;
    let phase = match phase.as_str() {
        "active" => Phase::Active,
        "completed" => Phase::Completed,
        "failed" => Phase::Failed,
        "cancelled" => Phase::Cancelled,
        other => return Err(corrupt(12, format!("corrupt instruction phase '{other}'"))),
    };
    let max_attempts_raw: i64 = r.get(6)?;
    let attempts_raw: i64 = r.get(7)?;
    let max_attempts = u32::try_from(max_attempts_raw)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(6, Type::Integer, Box::new(e)))?;
    let attempts = u32::try_from(attempts_raw)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(7, Type::Integer, Box::new(e)))?;
    let dependencies_json: String = r.get(8)?;
    let data_refs_json: String = r.get(9)?;
    let acceptance_criteria_json: String = r.get(10)?;
    Ok(InstructionRow {
        seq: r.get(0)?,
        id: r.get(1)?,
        workspace_id: r.get(2)?,
        title: r.get(3)?,
        description: r.get(4)?,
        required_capability: r.get(5)?,
        max_attempts,
        attempts,
        dependencies: json_column(8, &dependencies_json)?,
        data_refs: json_column(9, &data_refs_json)?,
        acceptance_criteria: json_column(10, &acceptance_criteria_json)?,
        spec_version: r.get(11)?,
        phase,
        output_artifact_id: r.get(13)?,
        terminal_detail: r.get(14)?,
        last_error: r.get(15)?,
        created_at: r.get(16)?,
        updated_at: r.get(17)?,
        completed_at: r.get(18)?,
        cancelled_at: r.get(19)?,
    })
}

fn load_instruction_opt(
    conn: &Connection,
    workspace_id: &str,
    id: &str,
) -> Result<Option<InstructionRow>> {
    let sql = format!("{INSTRUCTION_SELECT} WHERE home_id = ?1 AND id = ?2");
    let row = conn
        .query_row(&sql, params![workspace_id, id], map_instruction_row)
        .optional()?;
    Ok(row)
}

fn load_instruction(conn: &Connection, workspace_id: &str, id: &str) -> Result<InstructionRow> {
    load_instruction_opt(conn, workspace_id, id)?
        .ok_or_else(|| anyhow!("instruction '{id}' not found in home '{workspace_id}'"))
}

fn load_instructions_for_home(
    conn: &Connection,
    workspace_id: &str,
) -> Result<Vec<InstructionRow>> {
    let sql = format!("{INSTRUCTION_SELECT} WHERE home_id = ?1 ORDER BY seq ASC");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![workspace_id], map_instruction_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn condition_state_from_db(state: &str) -> Result<ConditionState> {
    match state {
        "satisfied" => Ok(ConditionState::Satisfied),
        "failed" => Ok(ConditionState::Failed),
        other => bail!("corrupt condition state '{other}'"),
    }
}

fn condition_state_db(state: ConditionState) -> &'static str {
    match state {
        ConditionState::Satisfied => "satisfied",
        ConditionState::Failed => "failed",
    }
}

fn load_condition(
    conn: &Connection,
    workspace_id: &str,
    key: &str,
) -> Result<Option<ConditionView>> {
    let raw = conn
        .query_row(
            "SELECT key, state, detail, updated_at FROM conditions WHERE home_id = ?1 AND key = ?2",
            params![workspace_id, key],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((key, state, detail, updated_at)) = raw else {
        return Ok(None);
    };
    Ok(Some(ConditionView {
        key,
        state: condition_state_from_db(&state)?,
        detail,
        updated_at,
    }))
}

fn map_artifact_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ArtifactView> {
    Ok(ArtifactView {
        artifact_id: r.get(0)?,
        version: r.get(1)?,
        digest: r.get(2)?,
        content_ref: r.get(3)?,
        instruction_id: r.get(4)?,
        created_at: r.get(5)?,
    })
}

fn get_artifact_version(
    conn: &Connection,
    workspace_id: &str,
    artifact_id: &str,
    version: i64,
) -> Result<Option<ArtifactView>> {
    let sql = "SELECT artifact_id, version, digest, content_ref, instruction_id, created_at \
               FROM artifact_versions WHERE home_id = ?1 AND artifact_id = ?2 AND version = ?3";
    let row = conn
        .query_row(
            sql,
            params![workspace_id, artifact_id, version],
            map_artifact_row,
        )
        .optional()?;
    Ok(row)
}

fn latest_artifact_version(
    conn: &Connection,
    workspace_id: &str,
    artifact_id: &str,
) -> Result<Option<ArtifactView>> {
    let sql = "SELECT artifact_id, version, digest, content_ref, instruction_id, created_at \
               FROM artifact_versions WHERE home_id = ?1 AND artifact_id = ?2 \
               ORDER BY version DESC LIMIT 1";
    let row = conn
        .query_row(sql, params![workspace_id, artifact_id], map_artifact_row)
        .optional()?;
    Ok(row)
}

fn permission_granted(conn: &Connection, workspace_id: &str, capability: &str) -> Result<bool> {
    let found: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM permissions WHERE home_id = ?1 AND capability = ?2)",
        params![workspace_id, capability],
        |r| r.get(0),
    )?;
    Ok(found != 0)
}

fn running_attempt(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
) -> Result<Option<u32>> {
    let raw = conn
        .query_row(
            "SELECT attempt_no FROM attempts \
             WHERE home_id = ?1 AND instruction_id = ?2 AND status = 'running' \
             ORDER BY id DESC LIMIT 1",
            params![workspace_id, instruction_id],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    raw.map(|n| {
        u32::try_from(n)
            .with_context(|| format!("corrupt attempt number {n} for '{instruction_id}'"))
    })
    .transpose()
}

fn acceptance_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AcceptanceRecordView> {
    let results_json: String = r.get(7)?;
    let evidence_json: String = r.get(8)?;
    Ok(AcceptanceRecordView {
        id: r.get(0)?,
        instruction_id: r.get(1)?,
        spec_version: r.get(2)?,
        artifact_id: r.get(3)?,
        version: r.get(4)?,
        digest: r.get(5)?,
        passed: r.get::<_, i64>(6)? != 0,
        results: json_column(7, &results_json)?,
        evidence: json_column(8, &evidence_json)?,
        verified_by: r.get(9)?,
        created_at: r.get(10)?,
    })
}

const ACCEPTANCE_SELECT: &str = "SELECT id, instruction_id, spec_version, artifact_id, \
    artifact_version, digest, passed, results_json, evidence_json, verified_by, created_at \
    FROM acceptance_records";

fn latest_acceptance(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
) -> Result<Option<AcceptanceRecordView>> {
    let sql = format!(
        "{ACCEPTANCE_SELECT} WHERE home_id = ?1 AND instruction_id = ?2 ORDER BY id DESC LIMIT 1"
    );
    let row = conn
        .query_row(
            &sql,
            params![workspace_id, instruction_id],
            acceptance_from_row,
        )
        .optional()?;
    Ok(row)
}

fn acceptance_matching(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
    spec_version: i64,
    artifact_id: &str,
    version: i64,
) -> Result<Option<AcceptanceRecordView>> {
    let sql = format!(
        "{ACCEPTANCE_SELECT} WHERE home_id = ?1 AND instruction_id = ?2 AND spec_version = ?3 \
         AND artifact_id = ?4 AND artifact_version = ?5 ORDER BY id DESC LIMIT 1"
    );
    let row = conn
        .query_row(
            &sql,
            params![
                workspace_id,
                instruction_id,
                spec_version,
                artifact_id,
                version
            ],
            acceptance_from_row,
        )
        .optional()?;
    Ok(row)
}

fn any_acceptance_exists(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
) -> Result<bool> {
    let found: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM acceptance_records WHERE home_id = ?1 AND instruction_id = ?2)",
        params![workspace_id, instruction_id],
        |r| r.get(0),
    )?;
    Ok(found != 0)
}

fn evaluate_dependency(
    conn: &Connection,
    workspace_id: &str,
    dep: &Dependency,
) -> Result<DependencyState> {
    match dep {
        Dependency::Condition { key } => match load_condition(conn, workspace_id, key)? {
            None => Ok(DependencyState::Condition {
                key: key.clone(),
                status: DependencyStatus::Pending,
                detail: None,
            }),
            Some(condition) => match condition.state {
                ConditionState::Satisfied => Ok(DependencyState::Condition {
                    key: key.clone(),
                    status: DependencyStatus::Satisfied,
                    detail: condition.detail,
                }),
                ConditionState::Failed => {
                    let detail = match condition.detail {
                        Some(d) => format!("condition '{key}' failed: {d}"),
                        None => format!("condition '{key}' failed"),
                    };
                    Ok(DependencyState::Condition {
                        key: key.clone(),
                        status: DependencyStatus::Failed,
                        detail: Some(detail),
                    })
                }
            },
        },
        Dependency::Instruction { instruction_id } => {
            let Some(upstream) = load_instruction_opt(conn, workspace_id, instruction_id)? else {
                return Ok(DependencyState::Instruction {
                    instruction_id: instruction_id.clone(),
                    status: DependencyStatus::Failed,
                    detail: Some(format!("upstream instruction '{instruction_id}' not found")),
                });
            };
            match upstream.phase {
                Phase::Completed => Ok(DependencyState::Instruction {
                    instruction_id: instruction_id.clone(),
                    status: DependencyStatus::Satisfied,
                    detail: None,
                }),
                Phase::Active => Ok(DependencyState::Instruction {
                    instruction_id: instruction_id.clone(),
                    status: DependencyStatus::Pending,
                    detail: None,
                }),
                Phase::Failed => {
                    let detail = match upstream.terminal_detail {
                        Some(d) => format!("upstream instruction '{instruction_id}' failed: {d}"),
                        None => format!("upstream instruction '{instruction_id}' failed"),
                    };
                    Ok(DependencyState::Instruction {
                        instruction_id: instruction_id.clone(),
                        status: DependencyStatus::Failed,
                        detail: Some(detail),
                    })
                }
                Phase::Cancelled => {
                    let detail = match upstream.terminal_detail {
                        Some(d) => {
                            format!("upstream instruction '{instruction_id}' was cancelled: {d}")
                        }
                        None => {
                            format!("upstream instruction '{instruction_id}' was cancelled")
                        }
                    };
                    Ok(DependencyState::Instruction {
                        instruction_id: instruction_id.clone(),
                        status: DependencyStatus::Failed,
                        detail: Some(detail),
                    })
                }
            }
        }
    }
}

fn dep_state_label(state: &DependencyState) -> String {
    match state {
        DependencyState::Condition { key, .. } => format!("condition '{key}'"),
        DependencyState::Instruction { instruction_id, .. } => {
            format!("upstream instruction '{instruction_id}'")
        }
    }
}

fn dep_state_detail(state: &DependencyState) -> Option<&str> {
    match state {
        DependencyState::Condition { detail, .. } | DependencyState::Instruction { detail, .. } => {
            detail.as_deref()
        }
    }
}

fn dep_state_status(state: &DependencyState) -> DependencyStatus {
    match state {
        DependencyState::Condition { status, .. } | DependencyState::Instruction { status, .. } => {
            *status
        }
    }
}

fn compute_acceptance_state(
    conn: &Connection,
    row: &InstructionRow,
    output: Option<&ArtifactView>,
) -> Result<AcceptanceState> {
    if let (Some(artifact_id), Some(output)) = (&row.output_artifact_id, output)
        && let Some(record) = acceptance_matching(
            conn,
            &row.workspace_id,
            &row.id,
            row.spec_version,
            artifact_id,
            output.version,
        )?
    {
        if record.artifact_id != output.artifact_id
            || record.version != output.version
            || record.digest != output.digest
        {
            return Ok(AcceptanceState::Stale);
        }
        return Ok(if record.passed {
            AcceptanceState::Passed
        } else {
            AcceptanceState::Failed
        });
    }
    if any_acceptance_exists(conn, &row.workspace_id, &row.id)? {
        Ok(AcceptanceState::Stale)
    } else {
        Ok(AcceptanceState::None)
    }
}

struct StatusDerivation {
    status: Status,
    reason: Option<Reason>,
    detail: Option<String>,
    needed_capability: Option<String>,
}

fn derive_status(
    conn: &Connection,
    row: &InstructionRow,
    running_attempt_no: Option<u32>,
    dep_states: &[DependencyState],
) -> Result<StatusDerivation> {
    match row.phase {
        Phase::Completed => {
            return Ok(StatusDerivation {
                status: Status::Completed,
                reason: None,
                detail: None,
                needed_capability: None,
            });
        }
        Phase::Failed => {
            return Ok(StatusDerivation {
                status: Status::Failed,
                reason: Some(Reason::RetryExhausted),
                detail: row.terminal_detail.clone(),
                needed_capability: None,
            });
        }
        Phase::Cancelled => {
            return Ok(StatusDerivation {
                status: Status::Cancelled,
                reason: Some(Reason::Cancelled),
                detail: row.terminal_detail.clone(),
                needed_capability: None,
            });
        }
        Phase::Active => {}
    }

    if let Some(attempt_no) = running_attempt_no {
        return Ok(StatusDerivation {
            status: Status::Running,
            reason: Some(Reason::Running),
            detail: Some(format!("attempt {attempt_no} is running")),
            needed_capability: None,
        });
    }

    let failed: Vec<String> = dep_states
        .iter()
        .filter(|state| dep_state_status(state) == DependencyStatus::Failed)
        .map(|state| {
            dep_state_detail(state)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{} failed", dep_state_label(state)))
        })
        .collect();
    if !failed.is_empty() {
        return Ok(StatusDerivation {
            status: Status::NeedsHuman,
            reason: Some(Reason::DependencyFailed),
            detail: Some(failed.join("; ")),
            needed_capability: None,
        });
    }

    let pending: Vec<String> = dep_states
        .iter()
        .filter(|state| dep_state_status(state) == DependencyStatus::Pending)
        .map(|state| format!("waiting for {}", dep_state_label(state)))
        .collect();
    if !pending.is_empty() {
        return Ok(StatusDerivation {
            status: Status::WaitingMachine,
            reason: Some(Reason::ConditionsPending),
            detail: Some(pending.join("; ")),
            needed_capability: None,
        });
    }

    if let Some(capability) = &row.required_capability
        && !permission_granted(conn, &row.workspace_id, capability)?
    {
        return Ok(StatusDerivation {
            status: Status::NeedsHuman,
            reason: Some(Reason::PermissionRequired),
            detail: Some(format!("capability '{capability}' has not been granted")),
            needed_capability: Some(capability.clone()),
        });
    }

    if row.attempts > 0 {
        Ok(StatusDerivation {
            status: Status::Ready,
            reason: Some(Reason::RetryPending),
            detail: row.last_error.clone(),
            needed_capability: None,
        })
    } else {
        Ok(StatusDerivation {
            status: Status::Ready,
            reason: None,
            detail: None,
            needed_capability: None,
        })
    }
}

fn available_actions(status: Status) -> Vec<String> {
    match status {
        Status::NeedsHuman | Status::WaitingMachine | Status::Ready => {
            vec!["update".to_string(), "cancel".to_string()]
        }
        Status::Running => vec!["cancel".to_string()],
        Status::Completed | Status::Failed | Status::Cancelled => Vec::new(),
    }
}

fn instruction_view(conn: &Connection, row: &InstructionRow) -> Result<InstructionView> {
    let running = running_attempt(conn, &row.workspace_id, &row.id)?;
    let mut dependency_states = Vec::with_capacity(row.dependencies.len());
    for dep in &row.dependencies {
        dependency_states.push(evaluate_dependency(conn, &row.workspace_id, dep)?);
    }
    let latest_acceptance = latest_acceptance(conn, &row.workspace_id, &row.id)?;
    let output_artifact = match &row.output_artifact_id {
        Some(artifact_id) => latest_artifact_version(conn, &row.workspace_id, artifact_id)?,
        None => None,
    };
    let acceptance_state = compute_acceptance_state(conn, row, output_artifact.as_ref())?;
    let derived = derive_status(conn, row, running, &dependency_states)?;
    let status = derived.status;
    Ok(InstructionView {
        id: row.id.clone(),
        workspace_id: row.workspace_id.clone(),
        title: row.title.clone(),
        description: row.description.clone(),
        required_capability: row.required_capability.clone(),
        status,
        waiting_on: status.waiting_on(),
        reason: derived.reason,
        detail: derived.detail,
        needed_capability: derived.needed_capability,
        available_actions: available_actions(status),
        max_attempts: row.max_attempts,
        attempts: row.attempts,
        attempts_remaining: row.max_attempts.saturating_sub(row.attempts),
        dependencies: row.dependencies.clone(),
        dependency_states,
        data_refs: row.data_refs.clone(),
        acceptance_criteria: row.acceptance_criteria.clone(),
        acceptance_state,
        output_artifact,
        latest_acceptance,
        spec_version: row.spec_version,
        last_error: row.last_error.clone(),
        created_at: row.created_at,
        updated_at: row.updated_at,
        completed_at: row.completed_at,
        cancelled_at: row.cancelled_at,
    })
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

fn validate_non_empty(field: &str, value: &str) -> Result<()> {
    if value.trim().is_empty() {
        bail!("{field} must not be empty");
    }
    Ok(())
}

fn validate_criteria(criteria: &[AcceptanceCriterion]) -> Result<()> {
    if criteria.is_empty() {
        bail!("acceptanceCriteria must contain at least one criterion");
    }
    let mut seen = HashSet::new();
    for criterion in criteria {
        validate_non_empty("acceptanceCriteria.id", &criterion.id)?;
        validate_non_empty("acceptanceCriteria.description", &criterion.description)?;
        if !seen.insert(criterion.id.as_str()) {
            bail!("duplicate acceptance criterion id '{}'", criterion.id);
        }
    }
    Ok(())
}

fn validate_data_refs(data_refs: &[DataRef]) -> Result<()> {
    let mut seen = HashSet::new();
    for data_ref in data_refs {
        validate_non_empty("dataRefs.artifactId", &data_ref.artifact_id)?;
        if let Some(version) = data_ref.version
            && version < 1
        {
            bail!(
                "dataRefs.version for '{}' must be >= 1",
                data_ref.artifact_id
            );
        }
        if !seen.insert(data_ref.artifact_id.as_str()) {
            bail!(
                "duplicate data reference artifactId '{}'",
                data_ref.artifact_id
            );
        }
    }
    Ok(())
}

fn validate_optional_capability(capability: Option<&str>) -> Result<()> {
    if let Some(capability) = capability {
        validate_non_empty("requiredCapability", capability)?;
    }
    Ok(())
}

fn validate_dependencies(
    conn: &Connection,
    workspace_id: &str,
    self_id: &str,
    dependencies: &[Dependency],
) -> Result<()> {
    let mut seen = HashSet::new();
    let mut instruction_deps = Vec::new();
    for dependency in dependencies {
        match dependency {
            Dependency::Condition { key } => {
                validate_non_empty("dependencies.key", key)?;
                if !seen.insert(format!("condition:{key}")) {
                    bail!("duplicate dependency on condition '{key}'");
                }
            }
            Dependency::Instruction { instruction_id } => {
                validate_non_empty("dependencies.instructionId", instruction_id)?;
                if instruction_id == self_id {
                    bail!("instruction '{self_id}' cannot depend on itself");
                }
                if !seen.insert(format!("instruction:{instruction_id}")) {
                    bail!("duplicate dependency on instruction '{instruction_id}'");
                }
                if load_instruction_opt(conn, workspace_id, instruction_id)?.is_none() {
                    bail!(
                        "dependency instruction '{instruction_id}' not found in home '{workspace_id}'"
                    );
                }
                instruction_deps.push(instruction_id.clone());
            }
        }
    }

    // Rebuild the instruction -> instruction dependency graph to reject cycles.
    let mut stmt =
        conn.prepare("SELECT id, dependencies_json FROM instructions WHERE home_id = ?1")?;
    let rows = stmt.query_map(params![workspace_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut graph: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (id, json) = row?;
        let deps: Vec<Dependency> = serde_json::from_str(&json)
            .with_context(|| format!("corrupt dependencies for instruction '{id}'"))?;
        let targets = deps
            .into_iter()
            .filter_map(|dep| match dep {
                Dependency::Instruction { instruction_id } => Some(instruction_id),
                Dependency::Condition { .. } => None,
            })
            .collect();
        graph.insert(id, targets);
    }
    graph.insert(self_id.to_string(), instruction_deps);

    fn has_cycle(
        node: &str,
        graph: &HashMap<String, Vec<String>>,
        visiting: &mut HashSet<String>,
        visited: &mut HashSet<String>,
    ) -> bool {
        if visited.contains(node) {
            return false;
        }
        if !visiting.insert(node.to_string()) {
            return true;
        }
        if let Some(nexts) = graph.get(node) {
            for next in nexts {
                if has_cycle(next, graph, visiting, visited) {
                    return true;
                }
            }
        }
        visiting.remove(node);
        visited.insert(node.to_string());
        false
    }

    let mut visiting = HashSet::new();
    let mut visited = HashSet::new();
    if has_cycle(self_id, &graph, &mut visiting, &mut visited) {
        bail!("dependency cycle detected involving instruction '{self_id}'");
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

pub(crate) fn recover(conn: &Connection) -> Result<()> {
    let mut stmt =
        conn.prepare("SELECT id, home_id, instruction_id FROM attempts WHERE status = 'running'")?;
    let running = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    if running.is_empty() {
        return Ok(());
    }
    let now = now_ms();
    let message = "attempt interrupted by scheduler restart";
    for (attempt_id, workspace_id, instruction_id) in running {
        conn.execute(
            "UPDATE attempts SET status = 'interrupted', ended_at = ?1, error = ?2 \
             WHERE id = ?3 AND status = 'running'",
            params![now, message, attempt_id],
        )?;
        if let Some(row) = load_instruction_opt(conn, &workspace_id, &instruction_id)?
            && row.phase == Phase::Active
        {
            if row.attempts >= row.max_attempts {
                conn.execute(
                    "UPDATE instructions SET phase = 'failed', terminal_reason = 'retryExhausted', \
                     terminal_detail = ?1, last_error = ?1, updated_at = ?2 \
                     WHERE home_id = ?3 AND id = ?4",
                    params![message, now, workspace_id, instruction_id],
                )?;
            } else {
                conn.execute(
                    "UPDATE instructions SET last_error = ?1, updated_at = ?2 \
                     WHERE home_id = ?3 AND id = ?4",
                    params![message, now, workspace_id, instruction_id],
                )?;
            }
        }
    }
    Ok(())
}

pub(crate) fn create_instruction(
    conn: &Connection,
    workspace_id: &str,
    params: CreateParams,
) -> Result<InstructionView> {
    validate_non_empty("title", &params.title)?;
    if let Some(description) = &params.description {
        validate_non_empty("description", description)?;
    }
    validate_optional_capability(params.required_capability.as_deref())?;
    let max_attempts = params.max_attempts.unwrap_or(1);
    if max_attempts == 0 {
        bail!("maxAttempts must be >= 1");
    }
    validate_data_refs(&params.data_refs)?;
    validate_criteria(&params.acceptance_criteria)?;

    let next_seq: i64 = conn.query_row(
        "SELECT COALESCE(MAX(seq), 0) + 1 FROM instructions",
        [],
        |r| r.get(0),
    )?;
    let id = format!("instr-{next_seq}");
    validate_dependencies(conn, workspace_id, &id, &params.dependencies)?;

    let now = now_ms();
    conn.execute(
        "INSERT INTO instructions (seq, id, home_id, title, description, required_capability, \
         max_attempts, attempts, dependencies_json, data_refs_json, acceptance_criteria_json, \
         spec_version, phase, output_artifact_id, terminal_reason, terminal_detail, last_error, \
         created_at, updated_at, completed_at, cancelled_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, 1, 'active', NULL, NULL, NULL, NULL, \
         ?11, ?11, NULL, NULL)",
        params![
            next_seq,
            id.as_str(),
            workspace_id,
            params.title.as_str(),
            params.description.as_deref(),
            params.required_capability.as_deref(),
            max_attempts as i64,
            serde_json::to_string(&params.dependencies)?,
            serde_json::to_string(&params.data_refs)?,
            serde_json::to_string(&params.acceptance_criteria)?,
            now,
        ],
    )?;
    let row = load_instruction(conn, workspace_id, &id)?;
    instruction_view(conn, &row)
}

pub(crate) fn update_instruction(
    conn: &Connection,
    workspace_id: &str,
    params: UpdateParams,
) -> Result<InstructionView> {
    let row = load_instruction(conn, workspace_id, &params.instruction_id)?;
    if row.phase != Phase::Active {
        bail!(
            "cannot update instruction '{}' because it is {}",
            row.id,
            row.phase.as_str()
        );
    }
    if let Some(attempt_no) = running_attempt(conn, workspace_id, &row.id)? {
        bail!(
            "cannot update instruction '{}' while attempt {attempt_no} is running; cancel instead",
            row.id
        );
    }
    let has_changes = params.title.is_some()
        || params.description.is_some()
        || params.required_capability.is_some()
        || params.max_attempts.is_some()
        || params.dependencies.is_some()
        || params.data_refs.is_some()
        || params.acceptance_criteria.is_some();
    if !has_changes {
        bail!("update must include at least one field to change");
    }

    let title = params.title.unwrap_or_else(|| row.title.clone());
    validate_non_empty("title", &title)?;
    let description = match params.description {
        Some(value) => value,
        None => row.description.clone(),
    };
    if let Some(description) = &description {
        validate_non_empty("description", description)?;
    }
    let required_capability = match params.required_capability {
        Some(value) => value,
        None => row.required_capability.clone(),
    };
    validate_optional_capability(required_capability.as_deref())?;
    let max_attempts = params.max_attempts.unwrap_or(row.max_attempts);
    if max_attempts == 0 {
        bail!("maxAttempts must be >= 1");
    }
    if params.max_attempts.is_some() && row.attempts > 0 && max_attempts <= row.attempts {
        bail!(
            "maxAttempts ({max_attempts}) must be greater than attempts already started ({})",
            row.attempts
        );
    }
    let dependencies = params
        .dependencies
        .unwrap_or_else(|| row.dependencies.clone());
    validate_dependencies(conn, workspace_id, &row.id, &dependencies)?;
    let data_refs = params.data_refs.unwrap_or_else(|| row.data_refs.clone());
    validate_data_refs(&data_refs)?;
    let acceptance_criteria = params
        .acceptance_criteria
        .unwrap_or_else(|| row.acceptance_criteria.clone());
    validate_criteria(&acceptance_criteria)?;

    let now = now_ms();
    conn.execute(
        "UPDATE instructions SET title = ?1, description = ?2, required_capability = ?3, \
         max_attempts = ?4, dependencies_json = ?5, data_refs_json = ?6, \
         acceptance_criteria_json = ?7, spec_version = ?8, updated_at = ?9 \
         WHERE home_id = ?10 AND id = ?11",
        params![
            title.as_str(),
            description.as_deref(),
            required_capability.as_deref(),
            max_attempts as i64,
            serde_json::to_string(&dependencies)?,
            serde_json::to_string(&data_refs)?,
            serde_json::to_string(&acceptance_criteria)?,
            row.spec_version + 1,
            now,
            workspace_id,
            row.id.as_str(),
        ],
    )?;
    let updated = load_instruction(conn, workspace_id, &row.id)?;
    instruction_view(conn, &updated)
}

pub(crate) fn get_instruction(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
) -> Result<InstructionView> {
    let row = load_instruction(conn, workspace_id, instruction_id)?;
    instruction_view(conn, &row)
}

pub(crate) fn list_instructions(
    conn: &Connection,
    workspace_id: &str,
    status: Option<Status>,
    limit: Option<usize>,
) -> Result<Vec<InstructionView>> {
    if let Some(0) = limit {
        bail!("limit must be >= 1");
    }
    let rows = load_instructions_for_home(conn, workspace_id)?;
    let mut views = Vec::with_capacity(rows.len());
    for row in &rows {
        let view = instruction_view(conn, row)?;
        if status.is_none_or(|wanted| view.status == wanted) {
            views.push(view);
        }
        if let Some(limit) = limit
            && views.len() >= limit
        {
            break;
        }
    }
    Ok(views)
}

pub(crate) fn cancel_instruction(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
    reason: Option<String>,
) -> Result<InstructionView> {
    let row = load_instruction(conn, workspace_id, instruction_id)?;
    match row.phase {
        Phase::Cancelled => return instruction_view(conn, &row),
        Phase::Completed => bail!("cannot cancel completed instruction '{instruction_id}'"),
        Phase::Failed => bail!("cannot cancel failed instruction '{instruction_id}'"),
        Phase::Active => {}
    }
    if let Some(reason) = &reason {
        validate_non_empty("reason", reason)?;
    }
    let now = now_ms();
    let attempt_error = match &reason {
        Some(reason) => format!("cancelled: {reason}"),
        None => "cancelled".to_string(),
    };
    conn.execute(
        "UPDATE attempts SET status = 'cancelled', ended_at = ?1, error = ?2 \
         WHERE home_id = ?3 AND instruction_id = ?4 AND status = 'running'",
        params![now, attempt_error, workspace_id, instruction_id],
    )?;
    conn.execute(
        "UPDATE instructions SET phase = 'cancelled', cancelled_at = ?1, updated_at = ?1, \
         terminal_reason = 'cancelled', terminal_detail = ?2 WHERE home_id = ?3 AND id = ?4",
        params![now, reason.as_deref(), workspace_id, instruction_id],
    )?;
    let updated = load_instruction(conn, workspace_id, instruction_id)?;
    instruction_view(conn, &updated)
}

pub(crate) fn resolve_condition(
    conn: &Connection,
    workspace_id: &str,
    key: &str,
    outcome: ConditionState,
    detail: Option<String>,
) -> Result<ConditionView> {
    validate_non_empty("key", key)?;
    if let Some(detail) = &detail {
        validate_non_empty("detail", detail)?;
    }
    let now = now_ms();
    conn.execute(
        "INSERT INTO conditions (home_id, key, state, detail, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(home_id, key) DO UPDATE SET \
         state = excluded.state, detail = excluded.detail, updated_at = excluded.updated_at",
        params![
            workspace_id,
            key,
            condition_state_db(outcome),
            detail.as_deref(),
            now
        ],
    )?;
    Ok(ConditionView {
        key: key.to_string(),
        state: outcome,
        detail,
        updated_at: now,
    })
}

pub(crate) fn claim_instruction(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
) -> Result<(InstructionView, AttemptView)> {
    let row = load_instruction(conn, workspace_id, instruction_id)?;
    if row.phase != Phase::Active {
        bail!(
            "instruction '{instruction_id}' is {} and cannot be claimed",
            row.phase.as_str()
        );
    }
    let view = instruction_view(conn, &row)?;
    match view.status {
        Status::Ready => {}
        Status::Running => bail!("instruction '{instruction_id}' is already running"),
        Status::WaitingMachine => bail!(
            "instruction '{instruction_id}' is waiting on dependencies: {}",
            view.detail.as_deref().unwrap_or("pending")
        ),
        Status::NeedsHuman => {
            if let Some(capability) = &view.needed_capability {
                bail!(
                    "instruction '{instruction_id}' requires capability '{capability}' which has not been granted"
                );
            }
            bail!(
                "instruction '{instruction_id}' needs human attention: {}",
                view.detail.as_deref().unwrap_or("blocked")
            );
        }
        Status::Completed | Status::Failed | Status::Cancelled => {
            bail!("instruction '{instruction_id}' cannot be claimed");
        }
    }
    let attempt_no = row.attempts + 1;
    if attempt_no > row.max_attempts {
        bail!("instruction '{instruction_id}' has exhausted its retry budget");
    }

    let mut resolved_data_refs = Vec::with_capacity(row.data_refs.len());
    for data_ref in &row.data_refs {
        let artifact = match data_ref.version {
            Some(version) => get_artifact_version(
                conn,
                workspace_id,
                &data_ref.artifact_id,
                version,
            )?
            .ok_or_else(|| {
                anyhow!(
                    "data reference '{}' version {} not found for instruction '{instruction_id}'",
                    data_ref.artifact_id,
                    version
                )
            })?,
            None => latest_artifact_version(conn, workspace_id, &data_ref.artifact_id)?
                .ok_or_else(|| {
                    anyhow!(
                        "data reference '{}' has no versions for instruction '{instruction_id}'",
                        data_ref.artifact_id
                    )
                })?,
        };
        resolved_data_refs.push(ResolvedDataRef {
            artifact_id: artifact.artifact_id,
            version: artifact.version,
            digest: artifact.digest,
        });
    }

    let now = now_ms();
    let next_attempt_id: i64 =
        conn.query_row("SELECT COALESCE(MAX(id), 0) + 1 FROM attempts", [], |r| {
            r.get(0)
        })?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let token = format!("att-{next_attempt_id}-{nanos:x}");
    conn.execute(
        "INSERT INTO attempts (id, home_id, instruction_id, attempt_no, token, status, \
         resolved_data_refs_json, error, started_at, ended_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, 'running', ?6, NULL, ?7, NULL)",
        params![
            next_attempt_id,
            workspace_id,
            instruction_id,
            attempt_no as i64,
            token.as_str(),
            serde_json::to_string(&resolved_data_refs)?,
            now,
        ],
    )?;
    conn.execute(
        "UPDATE instructions SET attempts = ?1, updated_at = ?2 WHERE home_id = ?3 AND id = ?4",
        params![attempt_no as i64, now, workspace_id, instruction_id],
    )?;
    let updated = load_instruction(conn, workspace_id, instruction_id)?;
    let view = instruction_view(conn, &updated)?;
    let attempt = AttemptView {
        attempt_no,
        token,
        resolved_data_refs,
        started_at: now,
    };
    Ok((view, attempt))
}

pub(crate) fn report_artifact(
    conn: &Connection,
    workspace_id: &str,
    params: ReportArtifactParams,
) -> Result<(ArtifactView, InstructionView)> {
    let row = load_instruction(conn, workspace_id, &params.instruction_id)?;
    if row.phase != Phase::Active {
        bail!(
            "instruction '{}' is {} and cannot report artifacts",
            row.id,
            row.phase.as_str()
        );
    }
    validate_non_empty("artifactId", &params.artifact_id)?;
    validate_non_empty("digest", &params.digest)?;
    if let Some(content_ref) = &params.content_ref {
        validate_non_empty("contentRef", content_ref)?;
    }
    let attempt_id = conn
        .query_row(
            "SELECT id FROM attempts WHERE home_id = ?1 AND instruction_id = ?2 \
             AND token = ?3 AND status = 'running'",
            params![workspace_id, row.id.as_str(), params.attempt_token.as_str()],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .ok_or_else(|| {
            anyhow!(
                "no running attempt matches token '{}' for instruction '{}'",
                params.attempt_token,
                row.id
            )
        })?;
    if let Some(existing) = &row.output_artifact_id
        && existing != &params.artifact_id
    {
        bail!(
            "instruction '{}' already outputs artifact '{}'",
            row.id,
            existing
        );
    }

    let latest = latest_artifact_version(conn, workspace_id, &params.artifact_id)?;
    let now = now_ms();
    let version = match params.version {
        Some(version) => {
            if version < 1 {
                bail!("version must be >= 1");
            }
            if let Some(existing) =
                get_artifact_version(conn, workspace_id, &params.artifact_id, version)?
            {
                if existing.digest == params.digest
                    && existing.instruction_id.as_deref() == Some(row.id.as_str())
                {
                    let updated = load_instruction(conn, workspace_id, &row.id)?;
                    let view = instruction_view(conn, &updated)?;
                    return Ok((existing, view));
                }
                bail!(
                    "artifact '{}' version {} already exists with different content or owner",
                    params.artifact_id,
                    version
                );
            }
            let expected = latest.as_ref().map(|a| a.version).unwrap_or(0) + 1;
            if version != expected {
                bail!(
                    "version {version} is not the next version ({expected}) for artifact '{}'",
                    params.artifact_id
                );
            }
            version
        }
        None => latest.as_ref().map(|a| a.version).unwrap_or(0) + 1,
    };

    conn.execute(
        "INSERT INTO artifact_versions (home_id, artifact_id, version, digest, content_ref, \
         instruction_id, attempt_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            workspace_id,
            params.artifact_id.as_str(),
            version,
            params.digest.as_str(),
            params.content_ref.as_deref(),
            row.id.as_str(),
            attempt_id,
            now,
        ],
    )?;
    if row.output_artifact_id.is_none() {
        conn.execute(
            "UPDATE instructions SET output_artifact_id = ?1, updated_at = ?2 \
             WHERE home_id = ?3 AND id = ?4",
            params![
                params.artifact_id.as_str(),
                now,
                workspace_id,
                row.id.as_str()
            ],
        )?;
    } else {
        conn.execute(
            "UPDATE instructions SET updated_at = ?1 WHERE home_id = ?2 AND id = ?3",
            params![now, workspace_id, row.id.as_str()],
        )?;
    }
    let artifact = get_artifact_version(conn, workspace_id, &params.artifact_id, version)?
        .ok_or_else(|| {
            anyhow!(
                "failed to reload artifact '{}' version {version}",
                params.artifact_id
            )
        })?;
    let updated = load_instruction(conn, workspace_id, &row.id)?;
    let view = instruction_view(conn, &updated)?;
    Ok((artifact, view))
}

pub(crate) fn fail_attempt(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
    attempt_token: &str,
    error: &str,
) -> Result<InstructionView> {
    validate_non_empty("error", error)?;
    let row = load_instruction(conn, workspace_id, instruction_id)?;
    if row.phase != Phase::Active {
        bail!(
            "instruction '{instruction_id}' is {} and has no running attempt",
            row.phase.as_str()
        );
    }
    let attempt_id = conn
        .query_row(
            "SELECT id FROM attempts WHERE home_id = ?1 AND instruction_id = ?2 \
             AND token = ?3 AND status = 'running'",
            params![workspace_id, instruction_id, attempt_token],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .ok_or_else(|| {
            anyhow!(
                "no running attempt matches token '{attempt_token}' for instruction '{instruction_id}'"
            )
        })?;
    let now = now_ms();
    conn.execute(
        "UPDATE attempts SET status = 'failed', ended_at = ?1, error = ?2 WHERE id = ?3",
        params![now, error, attempt_id],
    )?;
    if row.attempts >= row.max_attempts {
        conn.execute(
            "UPDATE instructions SET phase = 'failed', terminal_reason = 'retryExhausted', \
             terminal_detail = ?1, last_error = ?1, updated_at = ?2 \
             WHERE home_id = ?3 AND id = ?4",
            params![error, now, workspace_id, instruction_id],
        )?;
    } else {
        conn.execute(
            "UPDATE instructions SET last_error = ?1, updated_at = ?2 \
             WHERE home_id = ?3 AND id = ?4",
            params![error, now, workspace_id, instruction_id],
        )?;
    }
    let updated = load_instruction(conn, workspace_id, instruction_id)?;
    instruction_view(conn, &updated)
}

pub(crate) fn complete_instruction(
    conn: &Connection,
    workspace_id: &str,
    instruction_id: &str,
    attempt_token: &str,
) -> Result<InstructionView> {
    let row = load_instruction(conn, workspace_id, instruction_id)?;
    if row.phase != Phase::Active {
        bail!(
            "instruction '{instruction_id}' is {} and cannot be completed",
            row.phase.as_str()
        );
    }
    let attempt_id = conn
        .query_row(
            "SELECT id FROM attempts WHERE home_id = ?1 AND instruction_id = ?2 \
             AND token = ?3 AND status = 'running'",
            params![workspace_id, instruction_id, attempt_token],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .ok_or_else(|| {
            anyhow!(
                "no running attempt matches token '{attempt_token}' for instruction '{instruction_id}'"
            )
        })?;

    let mut dependency_states = Vec::with_capacity(row.dependencies.len());
    for dep in &row.dependencies {
        dependency_states.push(evaluate_dependency(conn, workspace_id, dep)?);
    }
    let failed: Vec<String> = dependency_states
        .iter()
        .filter(|state| dep_state_status(state) == DependencyStatus::Failed)
        .map(|state| {
            dep_state_detail(state)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{} failed", dep_state_label(state)))
        })
        .collect();
    if !failed.is_empty() {
        bail!(
            "cannot complete instruction '{instruction_id}': dependency failed: {}",
            failed.join("; ")
        );
    }
    let pending: Vec<String> = dependency_states
        .iter()
        .filter(|state| dep_state_status(state) == DependencyStatus::Pending)
        .map(|state| format!("waiting for {}", dep_state_label(state)))
        .collect();
    if !pending.is_empty() {
        bail!(
            "cannot complete instruction '{instruction_id}': dependencies pending: {}",
            pending.join("; ")
        );
    }
    if let Some(capability) = &row.required_capability
        && !permission_granted(conn, workspace_id, capability)?
    {
        bail!(
            "cannot complete instruction '{instruction_id}': capability '{capability}' has not been granted"
        );
    }

    let Some(artifact_id) = &row.output_artifact_id else {
        bail!(
            "cannot complete instruction '{instruction_id}': no output artifact has been reported"
        );
    };
    let Some(output) = latest_artifact_version(conn, workspace_id, artifact_id)? else {
        bail!(
            "cannot complete instruction '{instruction_id}': no output artifact has been reported"
        );
    };
    match acceptance_matching(
        conn,
        workspace_id,
        instruction_id,
        row.spec_version,
        artifact_id,
        output.version,
    )? {
        Some(record) if record.digest != output.digest => {
            bail!(
                "cannot complete instruction '{instruction_id}': acceptance is stale (artifact digest mismatch)"
            );
        }
        Some(record) if !record.passed => {
            bail!(
                "cannot complete instruction '{instruction_id}': acceptance failed for artifact '{}' version {}",
                output.artifact_id,
                output.version
            );
        }
        Some(_) => {}
        None => {
            if any_acceptance_exists(conn, workspace_id, instruction_id)? {
                bail!(
                    "cannot complete instruction '{instruction_id}': acceptance is stale (artifact version or instruction definition changed)"
                );
            }
            bail!(
                "cannot complete instruction '{instruction_id}': acceptance missing for artifact '{}' version {}",
                output.artifact_id,
                output.version
            );
        }
    }

    let now = now_ms();
    conn.execute(
        "UPDATE attempts SET status = 'completed', ended_at = ?1 WHERE id = ?2",
        params![now, attempt_id],
    )?;
    conn.execute(
        "UPDATE instructions SET phase = 'completed', completed_at = ?1, updated_at = ?1, \
         terminal_reason = NULL, terminal_detail = NULL WHERE home_id = ?2 AND id = ?3",
        params![now, workspace_id, instruction_id],
    )?;
    let updated = load_instruction(conn, workspace_id, instruction_id)?;
    instruction_view(conn, &updated)
}

pub(crate) fn record_acceptance(
    conn: &Connection,
    workspace_id: &str,
    report: AcceptanceReport,
) -> Result<AcceptanceRecordView> {
    validate_non_empty("instructionId", &report.instruction_id)?;
    let row = load_instruction(conn, workspace_id, &report.instruction_id)?;
    if row.phase != Phase::Active {
        bail!(
            "cannot record acceptance for instruction '{}' because it is {}",
            row.id,
            row.phase.as_str()
        );
    }
    validate_non_empty("artifactId", &report.artifact_id)?;
    validate_non_empty("digest", &report.digest)?;
    validate_non_empty("verifiedBy", &report.verified_by)?;
    if report.version < 1 {
        bail!("version must be >= 1");
    }
    let Some(output_id) = &row.output_artifact_id else {
        bail!(
            "instruction '{}' has not reported an output artifact",
            row.id
        );
    };
    if output_id != &report.artifact_id {
        bail!(
            "artifact '{}' is not the output artifact ('{}') of instruction '{}'",
            report.artifact_id,
            output_id,
            row.id
        );
    }
    let version =
        get_artifact_version(conn, workspace_id, output_id, report.version)?.ok_or_else(|| {
            anyhow!(
                "artifact '{}' version {} not found",
                report.artifact_id,
                report.version
            )
        })?;
    if version.digest != report.digest {
        bail!(
            "digest mismatch for artifact '{}' version {}: stored '{}', reported '{}'",
            report.artifact_id,
            report.version,
            version.digest,
            report.digest
        );
    }

    let mut verdicts: HashMap<&str, bool> = HashMap::new();
    for verdict in &report.criteria {
        validate_non_empty("criteria.criterionId", &verdict.criterion_id)?;
        if !row
            .acceptance_criteria
            .iter()
            .any(|criterion| criterion.id == verdict.criterion_id)
        {
            bail!(
                "unknown acceptance criterion '{}' for instruction '{}'",
                verdict.criterion_id,
                row.id
            );
        }
        if verdicts
            .insert(verdict.criterion_id.as_str(), verdict.passed)
            .is_some()
        {
            bail!(
                "duplicate verdict for acceptance criterion '{}'",
                verdict.criterion_id
            );
        }
    }
    let results: Vec<CriterionResult> = row
        .acceptance_criteria
        .iter()
        .map(|criterion| CriterionResult {
            criterion_id: criterion.id.clone(),
            passed: verdicts
                .get(criterion.id.as_str())
                .copied()
                .unwrap_or(false),
        })
        .collect();
    let passed = results.iter().all(|result| result.passed);
    let now = now_ms();
    conn.execute(
        "INSERT INTO acceptance_records (home_id, instruction_id, spec_version, artifact_id, \
         artifact_version, digest, passed, results_json, evidence_json, verified_by, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            workspace_id,
            row.id.as_str(),
            row.spec_version,
            output_id.as_str(),
            report.version,
            report.digest.as_str(),
            i64::from(passed),
            serde_json::to_string(&results)?,
            serde_json::to_string(&report.evidence)?,
            report.verified_by.as_str(),
            now,
        ],
    )?;
    let id = conn.last_insert_rowid();
    Ok(AcceptanceRecordView {
        id,
        instruction_id: row.id,
        spec_version: row.spec_version,
        artifact_id: output_id.clone(),
        version: report.version,
        digest: report.digest,
        passed,
        results,
        evidence: report.evidence,
        verified_by: report.verified_by,
        created_at: now,
    })
}

pub(crate) fn grant_permission(
    conn: &Connection,
    workspace_id: &str,
    capability: &str,
) -> Result<()> {
    validate_non_empty("capability", capability)?;
    conn.execute(
        "INSERT INTO permissions (home_id, capability, granted_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(home_id, capability) DO UPDATE SET granted_at = excluded.granted_at",
        params![workspace_id, capability, now_ms()],
    )?;
    Ok(())
}

pub(crate) fn revoke_permission(
    conn: &Connection,
    workspace_id: &str,
    capability: &str,
) -> Result<bool> {
    validate_non_empty("capability", capability)?;
    Ok(conn.execute(
        "DELETE FROM permissions WHERE home_id = ?1 AND capability = ?2",
        params![workspace_id, capability],
    )? > 0)
}

fn human_rank(reason: Option<Reason>) -> u8 {
    match reason {
        Some(Reason::DependencyFailed) => 0,
        Some(Reason::PermissionRequired) => 1,
        _ => 2,
    }
}

fn blocked_dependents(
    id: &str,
    dependents: &HashMap<String, Vec<String>>,
    active: &HashSet<String>,
) -> usize {
    let mut seen = HashSet::new();
    let mut queue = vec![id.to_string()];
    while let Some(current) = queue.pop() {
        if let Some(next) = dependents.get(&current) {
            for dependent in next {
                if seen.insert(dependent.clone()) {
                    queue.push(dependent.clone());
                }
            }
        }
    }
    seen.into_iter()
        .filter(|dependent| active.contains(dependent))
        .count()
}

pub(crate) fn attention_list(conn: &Connection, workspace_id: &str) -> Result<AttentionList> {
    let rows = load_instructions_for_home(conn, workspace_id)?;
    let mut needs_human: Vec<(i64, InstructionView, usize)> = Vec::new();
    let mut machine: Vec<InstructionView> = Vec::new();
    let mut settled: Vec<(i64, InstructionView)> = Vec::new();
    let mut dependents: HashMap<String, Vec<String>> = HashMap::new();
    for row in &rows {
        for dependency in &row.dependencies {
            if let Dependency::Instruction { instruction_id } = dependency {
                dependents
                    .entry(instruction_id.clone())
                    .or_default()
                    .push(row.id.clone());
            }
        }
    }
    let mut active: HashSet<String> = HashSet::new();
    let mut views: Vec<(&InstructionRow, InstructionView)> = Vec::with_capacity(rows.len());
    for row in &rows {
        let view = instruction_view(conn, row)?;
        if matches!(
            view.status,
            Status::NeedsHuman | Status::WaitingMachine | Status::Ready | Status::Running
        ) {
            active.insert(row.id.clone());
        }
        views.push((row, view));
    }
    for (row, view) in views {
        match view.status {
            Status::NeedsHuman => {
                let blocked = blocked_dependents(&row.id, &dependents, &active);
                needs_human.push((row.seq, view, blocked));
            }
            Status::WaitingMachine | Status::Ready | Status::Running => machine.push(view),
            Status::Completed | Status::Failed | Status::Cancelled => {
                settled.push((row.seq, view));
            }
        }
    }
    needs_human.sort_by_key(|(seq, view, blocked)| {
        (human_rank(view.reason), std::cmp::Reverse(*blocked), *seq)
    });
    let needs_human: Vec<InstructionView> =
        needs_human.into_iter().map(|(_, view, _)| view).collect();
    settled.sort_by(|(seq_a, a), (seq_b, b)| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| seq_b.cmp(seq_a))
    });
    let settled: Vec<InstructionView> = settled.into_iter().map(|(_, view)| view).collect();
    let counts = AttentionCounts {
        needs_human: needs_human.len(),
        machine: machine.len(),
        settled: settled.len(),
    };
    Ok(AttentionList {
        workspace_id: workspace_id.to_string(),
        needs_human,
        machine,
        settled,
        counts,
    })
}
