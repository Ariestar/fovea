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
//! Each prompt carries a [`PermissionMode`]. In the default [`PermissionMode::Ask`]
//! mode an agent `session/request_permission` request is surfaced as
//! [`Event::PermissionRequest`] and the agent waits for
//! [`Command::PermissionDecision`]; `option_id: None` answers with ACP's
//! `cancelled` outcome, and cancelling the prompt also cancels every pending
//! permission request. Only an explicit [`PermissionMode::FullAccess`] prompt
//! auto-selects `allow_once`, falling back to `allow_always` when no
//! `allow_once` option is offered. Ask mode never auto-approves.
//!
//! This is a client policy, not a sandbox: an agent can still act through its
//! own process. The bridge advertises no client file system or terminal
//! capabilities and answers such agent requests with JSON-RPC `-32601`.
//!
//! See `README.md` in this crate for the full behavior and limitations.

#![forbid(unsafe_code)]

mod bridge;
mod codex;

use std::path::PathBuf;

use tokio::sync::mpsc;

/// How the bridge answers ACP `session/request_permission` requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PermissionMode {
    /// Surface the request to the caller and wait for a decision.
    #[default]
    Ask,
    /// Explicitly auto-select an allowing option (`allow_once`, then
    /// `allow_always`) without asking the caller.
    FullAccess,
}

impl PermissionMode {
    /// The wire/config spelling of this mode: `"ask"` or `"full_access"`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::FullAccess => "full_access",
        }
    }

    /// Parses `"ask"` or `"full_access"`.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "ask" => Some(Self::Ask),
            "full_access" => Some(Self::FullAccess),
            _ => None,
        }
    }
}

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
        permission_mode: PermissionMode,
        /// Optional model value to apply through the agent's advertised model config option.
        model: Option<String>,
        /// Non-model session config values to apply before the prompt.
        configs: Vec<ConfigValue>,
        /// Optional ACP session mode to apply through `session/set_mode`.
        mode: Option<String>,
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
    )
    .await
}
