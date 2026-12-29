//! Minimal ACP (Agent Client Protocol) client bridge used by `fovead`.
//!
//! [`run`] spawns one ACP agent process, performs the ACP `initialize` and
//! `session/new` handshake, and then serves one serial text conversation over
//! the caller-provided command/event channels.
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
//! [`Event::Done`] or [`Event::Error`], after zero or more [`Event::Delta`]s,
//! while [`run`] is still running and the event channel remains open. Prompts are
//! serial: a prompt received while another is active is rejected with
//! [`Event::Error`] `"busy"`.
//!
//! # Shutdown and timeouts
//!
//! Dropping all command senders is a shutdown signal: an active prompt is
//! failed with [`Event::Error`] `"shutting down"` and [`run`] stops the agent
//! even if a turn is in progress. Commands sent during a successful handshake
//! are buffered; closing the channel during setup aborts the handshake and
//! discards buffered commands. Shutdown closes the agent's stdin, waits briefly,
//! escalates to a kill if needed, and reaps the child before returning. The same
//! cleanup runs on protocol or I/O failures and when the future is dropped.
//!
//! Startup and prompt waits are bounded. Defaults are 30 s for the whole
//! initialize/session-new handshake and 300 s per prompt; both can be tuned with
//! `FOVEA_ACP_INIT_TIMEOUT_MS` and `FOVEA_ACP_PROMPT_TIMEOUT_MS` (`0` disables
//! that timeout). A prompt timeout emits [`Event::Error`] and sends
//! `session/cancel` to the agent.
//!
//! # Permissions and isolation
//!
//! ACP permission requests are always answered with a reject option when one is
//! offered and with `cancelled` otherwise; the bridge never auto-approves.
//! This is a protocol-level policy only: it is **not** a sandbox, and an agent
//! can still act through its own process. The bridge advertises no client file
//! system or terminal capabilities and answers such agent requests with
//! JSON-RPC `-32601`.
//!
//! See `README.md` in this crate for the full behavior and limitations.

#![forbid(unsafe_code)]

mod bridge;

use std::path::PathBuf;

use tokio::sync::mpsc;

/// A command from the embedding application to the agent bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    /// Send one text prompt to the agent, tagged with a caller-chosen id.
    Prompt { id: String, text: String },
    /// Ask the agent to cancel the active prompt with this id.
    Cancel { id: String },
}

/// An event emitted by the agent bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// A chunk of streamed assistant text for the prompt with this id.
    Delta { id: String, text: String },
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
pub async fn run(
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
) -> anyhow::Result<()> {
    bridge::run(executable, args, cwd, commands, events).await
}
