use std::collections::HashSet;
use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub(crate) const ID_HOME_PREFIX: &str = "home_";
pub(crate) const ID_LINE_PREFIX: &str = "line_";
pub(crate) const ID_MESSAGE_PREFIX: &str = "msg_";
pub(crate) const ID_MERGE_PREFIX: &str = "merge_";
pub(crate) const ID_PROJECT_PREFIX: &str = "project_";
pub(crate) const ID_AGENT_PREFIX: &str = "agent_";

const MAX_NAME_CHARS: usize = 200;
const MAX_TITLE_CHARS: usize = 500;
const MAX_MERGE_SUMMARY_CHARS: usize = 2000;

/// A Home: the top-level isolation and migration unit.
///
/// Every Home owns one SQLite database under `<data_root>/homes/<id>/home.db`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Home {
    pub id: String,
    pub name: String,
    pub created_at: String,
}

/// A project-less creative line inside a Home.
///
/// A root line created with [`crate::Store::create_line`] has `parent_line_id: None` and an
/// empty `selected_message_ids`. A forked line created with [`crate::Store::fork_line`]
/// records its source line in `parent_line_id` and carries the ordered, duplicate-free
/// `selected_message_ids` copied from the parent line as context. A forked line is a full
/// line of its own: it receives messages independently through `add_message`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Line {
    pub id: String,
    pub title: String,
    pub parent_line_id: Option<String>,
    pub selected_message_ids: Vec<String>,
    pub created_at: String,
}

/// A message on a line. `seq` starts at 1 per line and is consecutive.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Message {
    pub id: String,
    pub line_id: String,
    pub seq: u64,
    pub role: MessageRole,
    pub content: String,
    pub created_at: String,
}

/// One message matched by a Home-scoped content search.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageSearchHit {
    pub conversation_id: String,
    pub message_id: String,
    pub line_title: String,
    pub role: MessageRole,
    pub content: String,
    pub created_at: String,
}

/// A manual merge record: selected conclusions from a source line adopted into a target line.
///
/// A merge record is only an audit trail. Writing one never changes, moves, or deletes the
/// source line, the target line, or any message. `message_ids` is an ordered, duplicate-free
/// selection of messages that belong to `source_line_id`; it may be empty for a
/// summary-only merge.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct MergeRecord {
    pub id: String,
    pub source_line_id: String,
    pub target_line_id: String,
    pub summary: String,
    pub message_ids: Vec<String>,
    pub created_at: String,
}

/// Author of a message.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum MessageRole {
    User,
    Assistant,
}

impl MessageRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }

    pub(crate) fn parse_db(value: &str) -> Option<Self> {
        match value {
            "user" => Some(Self::User),
            "assistant" => Some(Self::Assistant),
            _ => None,
        }
    }
}

impl fmt::Display for MessageRole {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MessageRole {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "user" => Ok(Self::User),
            "assistant" => Ok(Self::Assistant),
            other => Err(format!(
                "unknown message role {other:?} (expected \"user\" or \"assistant\")"
            )),
        }
    }
}

/// A project folder bound to a Home.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub created_at: String,
}

/// A configured coding agent profile owned by a Home.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AgentProfile {
    pub id: String,
    pub name: String,
    pub executable: String,
    pub args: Vec<String>,
    pub project_id: Option<String>,
    pub model: Option<String>,
    pub created_at: String,
}

fn is_initial_generation(value: &u32) -> bool {
    *value == 0
}

/// One referenced project attached to a conversation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectReference {
    pub project_id: String,
    /// `"read_only"` (default) or `"writable"` after explicit authorization.
    pub access: String,
}

impl ProjectReference {
    pub fn validate(&self) -> Result<(), String> {
        if self.project_id.trim().is_empty() {
            return Err("reference project id must not be empty".to_string());
        }
        if !matches!(self.access.as_str(), "read_only" | "writable") {
            return Err(format!("unsupported reference access {:?}", self.access));
        }
        Ok(())
    }
}

/// Per-conversation execution binding: project, worktree, projects in context, and agent overrides.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ConversationScope {
    pub line_id: String,
    pub project_id: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    /// True only when the worktree was created by Fovea's isolate flow, as
    /// opposed to an existing worktree selected explicitly by the user.
    #[serde(default)]
    pub worktree_isolated: bool,
    #[serde(default)]
    pub reference_projects: Vec<ProjectReference>,
    /// Monotonically changes when the workspace binding changes, including A → B → A.
    #[serde(default, skip_serializing_if = "is_initial_generation")]
    pub workspace_generation: u32,
    pub agent_id: Option<String>,
    pub model: Option<String>,
}

pub const MAX_HORIZON_INTENT_CHARS: usize = 500;
pub const MAX_HORIZON_RESERVE_SECONDS: u32 = 86_400;

/// One workspace's declared next attention sampling moment.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttentionHorizon {
    pub workspace_id: String,
    pub return_at: String,
    pub reserve_seconds: u32,
    pub intent: Option<String>,
    pub created_at: String,
}

impl AttentionHorizon {
    pub fn return_at_utc(&self) -> Option<DateTime<Utc>> {
        DateTime::parse_from_rfc3339(&self.return_at)
            .ok()
            .map(|value| value.with_timezone(&Utc))
    }

    pub fn wrap_at(&self) -> Option<DateTime<Utc>> {
        self.return_at_utc()
            .map(|return_at| return_at - ChronoDuration::seconds(i64::from(self.reserve_seconds)))
    }

    pub fn is_wrapped(&self) -> bool {
        self.wrap_at().is_some_and(|wrap_at| Utc::now() >= wrap_at)
    }

    pub fn is_returned(&self) -> bool {
        self.return_at_utc()
            .is_some_and(|return_at| Utc::now() >= return_at)
    }

    /// Local `HH:mm` clocks for the return moment and its wrap-up boundary.
    pub fn return_and_wrap_clocks(&self) -> Option<(String, String)> {
        let return_at = self.return_at_utc()?;
        let wrap_at = self.wrap_at()?;
        Some((
            return_at
                .with_timezone(&chrono::Local)
                .format("%H:%M")
                .to_string(),
            wrap_at
                .with_timezone(&chrono::Local)
                .format("%H:%M")
                .to_string(),
        ))
    }
}

/// One durable daemon-owned queued prompt. `request_json` freezes the target.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueuedPromptRecord {
    pub id: String,
    pub line_id: String,
    pub request_json: String,
    pub status: String,
    pub reason: Option<String>,
    pub created_at: String,
}

/// Persisted ACP session id for one `(conversation, agent, cwd)` triple.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AgentSession {
    pub conversation_id: String,
    pub agent_id: String,
    pub cwd: String,
    pub session_id: String,
    pub updated_at: String,
}

/// Lifecycle of one persisted agent run.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
        }
    }

    pub(crate) fn parse_db(value: &str) -> Option<Self> {
        match value {
            "running" => Some(Self::Running),
            "completed" => Some(Self::Completed),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            "interrupted" => Some(Self::Interrupted),
            _ => None,
        }
    }
}

/// Persisted run summary: user/assistant message links, tool/plan snapshots and outcome.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RunRecord {
    pub id: String,
    pub line_id: String,
    pub user_message_id: String,
    pub assistant_message_id: Option<String>,
    pub agent_id: String,
    pub model: Option<String>,
    pub status: RunStatus,
    pub error: Option<String>,
    pub text: String,
    /// JSON array of tool call snapshots (the store validates it is valid JSON).
    pub tools: String,
    /// JSON array of plan entries, or None when the agent never sent a plan.
    pub plan: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) fn new_project_id() -> String {
    format!("{ID_PROJECT_PREFIX}{}", Uuid::new_v4())
}

pub(crate) fn new_agent_id() -> String {
    format!("{ID_AGENT_PREFIX}{}", Uuid::new_v4())
}

pub(crate) fn validate_project_path(path: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("project path must not be empty".to_string());
    }
    if !std::path::Path::new(path).is_absolute() {
        return Err("project path must be absolute".to_string());
    }
    Ok(())
}

pub(crate) fn validate_agent_executable(path: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("agent executable must not be empty".to_string());
    }
    if !std::path::Path::new(path).is_absolute() {
        return Err("agent executable must be absolute".to_string());
    }
    Ok(())
}

pub(crate) fn new_home_id() -> String {
    format!("{ID_HOME_PREFIX}{}", Uuid::new_v4())
}

pub(crate) fn new_line_id() -> String {
    format!("{ID_LINE_PREFIX}{}", Uuid::new_v4())
}

pub(crate) fn new_message_id() -> String {
    format!("{ID_MESSAGE_PREFIX}{}", Uuid::new_v4())
}

pub(crate) fn new_merge_id() -> String {
    format!("{ID_MERGE_PREFIX}{}", Uuid::new_v4())
}

pub(crate) fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn validate_home_id(id: &str) -> Result<(), String> {
    validate_prefixed_uuid(id, ID_HOME_PREFIX)
}

pub(crate) fn validate_line_id(id: &str) -> Result<(), String> {
    validate_prefixed_uuid(id, ID_LINE_PREFIX)
}

pub(crate) fn validate_message_id(id: &str) -> Result<(), String> {
    validate_prefixed_uuid(id, ID_MESSAGE_PREFIX)
}

pub(crate) fn validate_merge_id(id: &str) -> Result<(), String> {
    validate_prefixed_uuid(id, ID_MERGE_PREFIX)
}

fn validate_prefixed_uuid(id: &str, prefix: &str) -> Result<(), String> {
    let Some(rest) = id.strip_prefix(prefix) else {
        return Err(format!("id must start with {prefix:?}: {id:?}"));
    };
    let parsed = Uuid::parse_str(rest).map_err(|_| format!("id has an invalid UUID: {id:?}"))?;
    // Require the canonical lowercase hyphenated form so an ID maps to exactly one path.
    if parsed.hyphenated().to_string() != rest {
        return Err(format!(
            "id must use a canonical lowercase hyphenated UUID: {id:?}"
        ));
    }
    Ok(())
}

pub(crate) fn validate_home_name(name: &str) -> Result<(), String> {
    validate_text("home name", name, MAX_NAME_CHARS)
}

pub(crate) fn validate_line_title(title: &str) -> Result<(), String> {
    validate_text("line title", title, MAX_TITLE_CHARS)
}

pub(crate) fn validate_merge_summary(summary: &str) -> Result<(), String> {
    validate_text("merge summary", summary, MAX_MERGE_SUMMARY_CHARS)
}

pub(crate) fn validate_message_content(content: &str) -> Result<(), String> {
    if content.trim().is_empty() {
        return Err("message content must not be empty".to_string());
    }
    Ok(())
}

fn validate_text(field: &str, value: &str, max_chars: usize) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{field} must not be empty"));
    }
    if value.chars().count() > max_chars {
        return Err(format!("{field} must be at most {max_chars} characters"));
    }
    Ok(())
}

pub(crate) fn validate_timestamp(value: &str) -> Result<(), String> {
    DateTime::parse_from_rfc3339(value)
        .map(|_| ())
        .map_err(|_| format!("timestamp is not RFC 3339: {value:?}"))
}

/// Checks syntax and uniqueness of a line's selected context IDs.
pub(crate) fn validate_selected_context(ids: &[String]) -> Result<(), String> {
    validate_unique_message_ids("selected context", ids)
}

/// Checks message ID syntax and rejects duplicates within one ordered selection.
pub(crate) fn validate_unique_message_ids(field: &str, ids: &[String]) -> Result<(), String> {
    let mut seen = HashSet::new();
    for id in ids {
        validate_message_id(id)?;
        if !seen.insert(id.as_str()) {
            return Err(format!("{field} lists message {id} more than once"));
        }
    }
    Ok(())
}
