//! Minimal ACP (Agent Client Protocol) client bridge used by `fovead`.
//!
//! [`run`] spawns one ACP agent process, performs the ACP `initialize` and
//! `session/new` handshake, and then serves one serial conversation over the
//! caller-provided command/event channels.
//!
//! # Wire behavior
//!
//! The agent is launched directly (never through a shell) with the caller's
//! executable, arguments, and working directory. Communication with the agent
//! uses ACP's newline-delimited JSON-RPC 2.0 over its stdin/stdout. The agent's
//! stderr is discarded, and the bridge itself does not log prompt contents.
//!
//! # Events
//!
//! Every accepted [`Command::Prompt`] receives exactly one terminal
//! [`Event::Done`] or [`Event::Error`], after zero or more [`Event::Delta`],
//! [`Event::Commands`], [`Event::Config`], [`Event::Thought`], [`Event::Tool`], [`Event::Plan`], and
//! [`Event::PermissionRequest`] events,
//! while [`run`] is still running and the event channel remains open. Prompts
//! are serial: a prompt received while another is active is rejected with
//! [`Event::Error`] `"busy"`.
//!
//! Structured `session/update` notifications are translated as follows:
//!
//! * `agent_message_chunk` with text content becomes [`Event::Delta`].
//! * `tool_call` and `tool_call_update` become [`Event::Tool`] snapshot events.
//!   Missing fields on an update keep their previous values for that
//!   `toolCallId`; `details` is derived from `rawInput`, tool content, or
//!   `rawOutput` and is bounded.
//! * `plan` becomes [`Event::Plan`].
//! * Unknown updates are ignored.
//!
//! # Permissions and isolation
//!
//! Permission requests are always surfaced to the caller as
//! [`Event::PermissionRequest`] and wait for [`Command::PermissionDecision`];
//! `option_id: None` answers with ACP's `cancelled` outcome, and cancelling the
//! prompt also cancels every pending permission request. Access modes belong to
//! the agent itself; the bridge never auto-approves on its own.
//!
//! The bridge advertises no client file system or terminal capabilities and
//! answers such agent requests with JSON-RPC `-32601`.
//!
//! See `README.md` in this crate for the full behavior and limitations.

#![forbid(unsafe_code)]

mod bridge;
mod codex;

use std::path::PathBuf;

use tokio::sync::mpsc;

/// One non-model select config option advertised by an ACP session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentConfigOption {
    pub id: String,
    pub name: String,
    pub current: Option<String>,
    pub values: Vec<ModelChoice>,
}

/// One requested ACP session config value (non-model selector).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigValue {
    pub id: String,
    pub value: String,
}

/// One session mode advertised by an ACP agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentMode {
    pub id: String,
    pub name: String,
    pub description: String,
}

/// One slash command advertised by an ACP session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentCommand {
    pub name: String,
    pub description: String,
    /// Optional argument hint advertised by the agent for this command.
    pub input_hint: Option<String>,
}

/// One selectable model advertised by an ACP session config option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelChoice {
    pub value: String,
    pub name: String,
}

/// One entry of an ACP plan update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanEntry {
    pub content: String,
    pub priority: String,
    pub status: String,
}

/// One option offered by an ACP permission request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionDiff {
    pub path: String,
    /// Unified diff (`--- a/...`, `+++ b/...`, `@@ ... @@`).
    pub patch: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionLocation {
    pub path: String,
    pub line: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

/// A command from the embedding application to the agent bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    /// Send one text prompt to the agent, tagged with a caller-chosen id.
    Prompt {
        id: String,
        text: String,
        /// Optional model value to apply through the agent's advertised model config option.
        model: Option<String>,
        /// Non-model session config values to apply before the prompt.
        configs: Vec<ConfigValue>,
        /// Optional ACP session mode to apply through `session/set_mode`.
        mode: Option<String>,
        /// Project directories that must not be modified during this prompt.
        read_only_roots: Vec<PathBuf>,
    },
    /// Ask the agent to cancel the active prompt with this id.
    Cancel { id: String },
    /// Answer a pending [`Event::PermissionRequest`].
    ///
    /// `option_id: None` answers with the ACP `cancelled` outcome. An option id
    /// that was not offered is also answered as cancelled; unknown request ids
    /// are ignored.
    PermissionDecision {
        request_id: String,
        option_id: Option<String>,
    },
}

/// An event emitted by the agent bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// The session's advertised slash commands (from `available_commands_update`).
    Commands {
        id: String,
        commands: Vec<AgentCommand>,
    },
    /// The session's advertised model selector before a prompt starts.
    ///
    /// `models` is empty when the agent did not advertise a `"model"` config
    /// option; `current` is the agent-reported current value when known.
    /// `configs` lists advertised non-model select options and `modes` the
    /// advertised ACP session modes with the current `mode` id.
    Config {
        id: String,
        current: Option<String>,
        models: Vec<ModelChoice>,
        configs: Vec<AgentConfigOption>,
        mode: Option<String>,
        modes: Vec<AgentMode>,
    },
    /// A chunk of streamed agent reasoning/thought text for this prompt.
    Thought { id: String, text: String },
    /// A chunk of streamed assistant text for the prompt with this id.
    Delta { id: String, text: String },
    /// A tool call snapshot for the prompt with this id.
    Tool {
        id: String,
        call_id: String,
        title: String,
        kind: Option<String>,
        status: Option<String>,
        details: Option<String>,
    },
    /// The latest plan for the prompt with this id.
    Plan { id: String, entries: Vec<PlanEntry> },
    /// The agent is waiting for a permission decision for the prompt with this
    /// id. Answer with [`Command::PermissionDecision`] using `request_id`.
    PermissionRequest {
        id: String,
        request_id: String,
        title: String,
        kind: Option<String>,
        details: Option<String>,
        diffs: Vec<PermissionDiff>,
        locations: Vec<PermissionLocation>,
        options: Vec<PermissionOption>,
    },
    /// The prompt with this id completed successfully.
    Done { id: String },
    /// The prompt with this id failed, was cancelled, timed out, or the agent
    /// could not complete it. `message` is safe for display diagnostics.
    Error { id: String, message: String },
}

/// Runs one ACP agent process and one ACP session.
///
/// The executable is launched directly with `args` and `cwd` (no shell). The
/// ACP handshake runs before commands are accepted from `commands`; queued
/// commands wait until the session is ready. Commands are processed serially.
///
/// `run` returns `Ok(())` after a graceful shutdown triggered by closing the
/// command channel. It returns `Err` when the agent cannot be spawned, fails
/// the ACP handshake, closes its stdout, or encounters a fatal I/O error.
/// Prompt-level failures are reported through [`Event::Error`] instead.
pub type SessionNotice = std::sync::Arc<dyn Fn(String) + Send + Sync>;

/// Resolves a tool path against the working directory and existing ancestors.
pub(crate) fn resolve_tool_path(cwd: &std::path::Path, raw: &str) -> PathBuf {
    let path = std::path::Path::new(raw);
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    };
    if let Ok(canonical) = absolute.canonicalize() {
        return canonical;
    }
    let mut suffix = Vec::new();
    let mut cursor = absolute.as_path();
    while !cursor.exists() {
        let Some(name) = cursor.file_name() else {
            break;
        };
        suffix.push(name.to_os_string());
        let Some(parent) = cursor.parent() else { break };
        cursor = parent;
    }
    let mut base = cursor
        .canonicalize()
        .unwrap_or_else(|_| cursor.to_path_buf());
    for part in suffix.into_iter().rev() {
        base.push(part);
    }
    base
}

/// True when a permission target lies inside any read-only reference root.
pub(crate) fn targets_read_only(
    cwd: &std::path::Path,
    roots: &[PathBuf],
    paths: impl IntoIterator<Item = String>,
    raw: &serde_json::Value,
) -> bool {
    if roots.is_empty() {
        return false;
    }
    for raw_path in paths {
        if raw_path.trim().is_empty() {
            continue;
        }
        let candidate = resolve_tool_path(cwd, raw_path.trim());
        if roots.iter().any(|root| candidate.starts_with(root)) {
            return true;
        }
    }
    fn text_hits_root(cwd: &std::path::Path, text: &str, roots: &[PathBuf]) -> bool {
        if roots
            .iter()
            .any(|root| text.contains(root.to_string_lossy().as_ref()))
        {
            return true;
        }
        text.split_whitespace().any(|token| {
            let token = token.trim_matches(|ch: char| "\"'`;<>|&(),".contains(ch));
            if !token.contains('/') && !token.contains('\\') {
                return false;
            }
            let candidate = resolve_tool_path(cwd, token);
            roots.iter().any(|root| candidate.starts_with(root))
        })
    }
    fn value_hits_root(
        cwd: &std::path::Path,
        value: &serde_json::Value,
        roots: &[PathBuf],
    ) -> bool {
        match value {
            serde_json::Value::String(text) => text_hits_root(cwd, text, roots),
            serde_json::Value::Array(items) => {
                items.iter().any(|item| value_hits_root(cwd, item, roots))
            }
            serde_json::Value::Object(map) => {
                map.values().any(|item| value_hits_root(cwd, item, roots))
            }
            _ => false,
        }
    }
    value_hits_root(cwd, raw, roots)
}

pub async fn run(
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    mcp_servers: Vec<serde_json::Value>,
    commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
) -> anyhow::Result<()> {
    run_resume(
        executable,
        args,
        cwd,
        None,
        None,
        mcp_servers,
        commands,
        events,
    )
    .await
}

/// Like [`run`], but tries ACP `session/load` with `resume_session` first.
///
/// When the agent does not advertise `loadSession` or refuses the stored id,
/// the bridge opens a fresh session and reports its id through `on_session`.
#[allow(clippy::too_many_arguments)]
pub async fn run_resume(
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    resume_session: Option<String>,
    on_session: Option<SessionNotice>,
    mcp_servers: Vec<serde_json::Value>,
    commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
) -> anyhow::Result<()> {
    if codex::matches(&executable, &args) {
        // Codex loads its native MCP configuration itself, including credentials.
        return codex::run(
            executable,
            cwd,
            resume_session,
            on_session,
            commands,
            events,
            false,
        )
        .await;
    }
    bridge::run(
        executable,
        args,
        cwd,
        resume_session,
        on_session,
        mcp_servers,
        commands,
        events,
        false,
    )
    .await
}

/// Inspect a trusted profile without sending a prompt or resuming user history.
pub async fn inspect_models(
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
) -> anyhow::Result<Event> {
    let (_keep_open, commands) = mpsc::channel(1);
    let (events, mut output) = mpsc::channel(1);
    if codex::matches(&executable, &args) {
        codex::run(executable, cwd, None, None, commands, events, true).await?;
    } else {
        bridge::run(
            executable,
            args,
            cwd,
            None,
            None,
            Vec::new(),
            commands,
            events,
            true,
        )
        .await?;
    }
    output
        .recv()
        .await
        .ok_or_else(|| anyhow::anyhow!("Agent returned no configuration"))
}

#[cfg(test)]
mod read_only_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_only_roots_block_known_paths_and_absolute_command_mentions() {
        let base = std::env::temp_dir().join(format!("fovea-acp-readonly-{}", std::process::id()));
        let primary = base.join("primary");
        let reference = base.join("reference");
        std::fs::create_dir_all(&primary).unwrap();
        std::fs::create_dir_all(reference.join("src")).unwrap();
        let root = reference.canonicalize().unwrap();
        let roots = vec![root.clone()];

        assert!(targets_read_only(
            &primary,
            &roots,
            ["../reference/src/lib.rs".to_owned()],
            &json!({})
        ));
        assert!(!targets_read_only(
            &primary,
            &roots,
            ["../primary/src/lib.rs".to_owned()],
            &json!({})
        ));
        let command = json!({"command": format!("echo hi > {}/src/lib.rs", root.display())});
        assert!(targets_read_only(&primary, &roots, Vec::new(), &command));
        assert!(!targets_read_only(
            &primary,
            &roots,
            Vec::new(),
            &json!({"command": "ls"})
        ));
        assert!(targets_read_only(
            &primary,
            &roots,
            Vec::new(),
            &json!({"command": "touch ../reference/src/new.rs"})
        ));
        let _ = std::fs::remove_dir_all(base);
    }
}
