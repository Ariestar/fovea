use std::collections::HashSet;
use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub(crate) const ID_HOME_PREFIX: &str = "home_";
pub(crate) const ID_LINE_PREFIX: &str = "line_";
pub(crate) const ID_MESSAGE_PREFIX: &str = "msg_";
pub(crate) const ID_MERGE_PREFIX: &str = "merge_";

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
