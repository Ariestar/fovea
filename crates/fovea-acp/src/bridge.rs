use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command as ProcessCommand};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::{Command, Event};

/// The only ACP protocol version this client implements.
const ACP_PROTOCOL_VERSION: u64 = 1;

const DEFAULT_INIT_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS: u64 = 300_000;

/// How long an agent gets to exit after its stdin is closed before it is killed.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
/// How long to wait for the killed process to be reaped.
const FINAL_REAP_TIMEOUT: Duration = Duration::from_secs(5);
/// How long to wait for the writer task to observe the closed channel and drop
/// the agent's stdin.
const STDIN_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

pub(crate) async fn run(
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    mut commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
) -> Result<()> {
    if !cwd.is_absolute() {
        bail!("ACP agent cwd must be an absolute path: {}", cwd.display());
    }
    let cwd_text = cwd
        .to_str()
        .ok_or_else(|| anyhow!("ACP agent cwd is not valid UTF-8"))?;
    let metadata = std::fs::metadata(&cwd)
        .with_context(|| format!("failed to stat ACP agent cwd: {}", cwd.display()))?;
    if !metadata.is_dir() {
        bail!("ACP agent cwd is not a directory: {}", cwd.display());
    }

    let timeouts = Timeouts::from_env()?;
    let mut child = spawn_agent(&executable, &args, &cwd)?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("ACP agent stdin was not captured"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("ACP agent stdout was not captured"))?;

    let (out_tx, out_rx) = mpsc::channel::<String>(64);
    let (agent_tx, agent_rx) = mpsc::channel::<AgentEvent>(64);
    let writer = tokio::spawn(write_loop(stdin, out_rx, agent_tx.clone()));
    let reader = tokio::spawn(read_loop(stdout, agent_tx));

    let mut session = Session {
        session_id: String::new(),
        out_tx,
        agent_rx,
        next_rpc_id: 1,
    };

    let mut pending_commands = VecDeque::new();

    let outcome = async {
        let ready = session
            .initialize(
                cwd_text,
                timeouts.init,
                &mut commands,
                &mut pending_commands,
            )
            .await?;
        if !ready {
            return Ok(());
        }
        session
            .event_loop(commands, events, timeouts.prompt, pending_commands)
            .await
    }
    .await;

    // Closing the sender lets the writer finish and drop the child's stdin.
    drop(session);
    let shutdown = shutdown_agent(&mut child, writer, reader).await;

    match (outcome, shutdown) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), _) => Err(error),
        (Ok(()), Err(error)) => Err(error),
    }
}

struct Timeouts {
    init: Option<Duration>,
    prompt: Option<Duration>,
}

impl Timeouts {
    fn from_env() -> Result<Self> {
        Ok(Self {
            init: timeout_from_env("FOVEA_ACP_INIT_TIMEOUT_MS", DEFAULT_INIT_TIMEOUT_MS)?,
            prompt: timeout_from_env("FOVEA_ACP_PROMPT_TIMEOUT_MS", DEFAULT_PROMPT_TIMEOUT_MS)?,
        })
    }
}

fn timeout_from_env(name: &str, default_ms: u64) -> Result<Option<Duration>> {
    let raw = match std::env::var(name) {
        Ok(raw) => raw,
        Err(std::env::VarError::NotPresent) => return Ok(ms_to_timeout(default_ms)),
        Err(std::env::VarError::NotUnicode(_)) => bail!("{name} must be valid UTF-8"),
    };
    let ms = raw
        .trim()
        .parse::<u64>()
        .with_context(|| format!("{name} must be a non-negative integer number of milliseconds"))?;
    Ok(ms_to_timeout(ms))
}

fn ms_to_timeout(ms: u64) -> Option<Duration> {
    (ms > 0).then(|| Duration::from_millis(ms))
}

fn spawn_agent(executable: &Path, args: &[String], cwd: &Path) -> Result<Child> {
    let mut command = ProcessCommand::new(executable);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // The agent's stderr is untrusted and may echo prompt text, so it is
        // discarded rather than forwarded.
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
        .spawn()
        .with_context(|| format!("failed to spawn ACP agent: {}", executable.display()))
}

async fn write_loop(
    mut stdin: ChildStdin,
    mut out_rx: mpsc::Receiver<String>,
    events: mpsc::Sender<AgentEvent>,
) {
    while let Some(line) = out_rx.recv().await {
        if let Err(error) = stdin.write_all(line.as_bytes()).await {
            let _ = events
                .send(AgentEvent::WriteError(format!(
                    "failed to write to agent stdin: {error}"
                )))
                .await;
            return;
        }
        if let Err(error) = stdin.flush().await {
            let _ = events
                .send(AgentEvent::WriteError(format!(
                    "failed to flush agent stdin: {error}"
                )))
                .await;
            return;
        }
    }
    // Dropping stdin closes the pipe, which asks a well-behaved agent to exit.
}

async fn read_loop(stdout: ChildStdout, events: mpsc::Sender<AgentEvent>) {
    let mut lines = BufReader::new(stdout).lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => {
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(&line) {
                    Ok(message) => {
                        if events.send(AgentEvent::Message(message)).await.is_err() {
                            return;
                        }
                    }
                    // Ignore non-protocol chatter on stdout. ACP requires one
                    // JSON-RPC message per line, but agents occasionally print
                    // banners; they must not break the bridge.
                    Err(_) => continue,
                }
            }
            Ok(None) => {
                let _ = events.send(AgentEvent::Eof).await;
                return;
            }
            Err(error) => {
                let _ = events.send(AgentEvent::ReadError(error.to_string())).await;
                return;
            }
        }
    }
}

enum AgentEvent {
    Message(Value),
    Eof,
    ReadError(String),
    WriteError(String),
}

struct Session {
    session_id: String,
    out_tx: mpsc::Sender<String>,
    agent_rx: mpsc::Receiver<AgentEvent>,
    next_rpc_id: u64,
}

struct ActivePrompt {
    id: String,
    rpc_id: u64,
    cancel_requested: bool,
    deadline: Option<Instant>,
}

enum CommandOutcome {
    Continue,
    Stop,
    Fatal(anyhow::Error),
}

impl Session {
    fn next_id(&mut self) -> u64 {
        let id = self.next_rpc_id;
        self.next_rpc_id += 1;
        id
    }

    async fn send_value(&self, value: Value) -> Result<()> {
        let mut line = value.to_string();
        line.push('\n');
        self.out_tx
            .send(line)
            .await
            .map_err(|_| anyhow!("agent stdin is closed"))
    }

    async fn send_request(&mut self, method: &str, params: Value) -> Result<u64> {
        let id = self.next_id();
        self.send_value(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))
        .await?;
        Ok(id)
    }

    async fn initialize(
        &mut self,
        cwd: &str,
        timeout: Option<Duration>,
        commands: &mut mpsc::Receiver<Command>,
        pending: &mut VecDeque<Command>,
    ) -> Result<bool> {
        let deadline = timeout.map(|duration| Instant::now() + duration);

        let initialize_id = self
            .send_request(
                "initialize",
                json!({
                    "protocolVersion": ACP_PROTOCOL_VERSION,
                    "clientCapabilities": {
                        "fs": {
                            "readTextFile": false,
                            "writeTextFile": false
                        },
                        "terminal": false
                    },
                    "clientInfo": {
                        "name": "fovea-acp",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            )
            .await?;
        let Some(initialize) = self
            .wait_for_response(initialize_id, deadline, "initialize", commands, pending)
            .await?
        else {
            return Ok(false);
        };
        let protocol_version = initialize
            .get("protocolVersion")
            .and_then(Value::as_u64)
            .ok_or_else(|| anyhow!("ACP initialize response is missing protocolVersion"))?;
        if protocol_version != ACP_PROTOCOL_VERSION {
            bail!(
                "ACP agent uses unsupported protocol version {protocol_version}; expected {ACP_PROTOCOL_VERSION}"
            );
        }

        let session_new_id = self
            .send_request("session/new", json!({ "cwd": cwd, "mcpServers": [] }))
            .await?;
        let Some(session_new) = self
            .wait_for_response(session_new_id, deadline, "session/new", commands, pending)
            .await?
        else {
            return Ok(false);
        };
        let session_id = session_new
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|session_id| !session_id.is_empty())
            .ok_or_else(|| anyhow!("ACP session/new response is missing sessionId"))?;
        self.session_id = session_id.to_owned();
        Ok(true)
    }

    async fn wait_for_response(
        &mut self,
        rpc_id: u64,
        deadline: Option<Instant>,
        method: &str,
        commands: &mut mpsc::Receiver<Command>,
        pending: &mut VecDeque<Command>,
    ) -> Result<Option<Value>> {
        loop {
            let sleep = async move {
                match deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending::<()>().await,
                }
            };

            tokio::select! {
                event = self.agent_rx.recv() => {
                    let Some(event) = event else {
                        bail!("agent closed its output during ACP {method}");
                    };
                    match event {
                        AgentEvent::Message(message) => {
                            if message.get("method").is_some() {
                                // Agent-initiated request during setup;
                                // notifications are ignored.
                                if message.get("id").is_some() {
                                    self.handle_agent_request(&message).await?;
                                }
                                continue;
                            }
                            if message.get("id").and_then(Value::as_u64) != Some(rpc_id) {
                                continue;
                            }
                            if let Some(error) = message.get("error") {
                                bail!("ACP {method} failed: {}", agent_error_message(error));
                            }
                            return message
                                .get("result")
                                .cloned()
                                .ok_or_else(|| anyhow!("ACP {method} response has no result"))
                                .map(Some);
                        }
                        AgentEvent::Eof => bail!("agent closed its output during ACP {method}"),
                        AgentEvent::ReadError(error) => {
                            bail!("failed reading agent output during ACP {method}: {error}")
                        }
                        AgentEvent::WriteError(error) => bail!("{error}"),
                    }
                }
                command = commands.recv() => {
                    match command {
                        Some(command) => pending.push_back(command),
                        // All callers are gone: stop the handshake so the
                        // child can be reaped immediately.
                        None => return Ok(None),
                    }
                }
                _ = sleep => return Err(anyhow!("timed out during ACP {method}")),
            }
        }
    }

    async fn event_loop(
        &mut self,
        mut commands: mpsc::Receiver<Command>,
        events: mpsc::Sender<Event>,
        prompt_timeout: Option<Duration>,
        mut pending: VecDeque<Command>,
    ) -> Result<()> {
        let mut active: Option<ActivePrompt> = None;
        let mut fatal: Option<anyhow::Error> = None;

        loop {
            if let Some(command) = pending.pop_front() {
                match self
                    .handle_command(Some(command), &mut active, &events, prompt_timeout)
                    .await
                {
                    CommandOutcome::Continue => continue,
                    CommandOutcome::Stop => break,
                    CommandOutcome::Fatal(error) => {
                        fatal = Some(error);
                        break;
                    }
                }
            }

            let deadline = active.as_ref().and_then(|prompt| prompt.deadline);
            tokio::select! {
                command = commands.recv() => {
                    match self
                        .handle_command(command, &mut active, &events, prompt_timeout)
                        .await
                    {
                        CommandOutcome::Continue => {}
                        CommandOutcome::Stop => break,
                        CommandOutcome::Fatal(error) => {
                            fatal = Some(error);
                            break;
                        }
                    }
                }
                event = self.agent_rx.recv() => {
                    let event = event.unwrap_or(AgentEvent::Eof);
                    match event {
                        AgentEvent::Message(message) => {
                            if message.get("method").is_some() {
                                if message.get("id").is_some() {
                                    if let Err(error) = self.handle_agent_request(&message).await {
                                        fatal = Some(error.context("failed to answer agent request"));
                                        break;
                                    }
                                } else if let Some(text) =
                                    session_update_text(&message, &self.session_id)
                                {
                                    if text.is_empty() {
                                        continue;
                                    }
                                    let Some(prompt) = active.as_ref() else {
                                        continue;
                                    };
                                    let event = Event::Delta {
                                        id: prompt.id.clone(),
                                        text: text.to_owned(),
                                    };
                                    if events.send(event).await.is_err() {
                                        break;
                                    }
                                }
                            } else if let Some(response_id) =
                                message.get("id").and_then(Value::as_u64)
                            {
                                let is_active = active
                                    .as_ref()
                                    .is_some_and(|prompt| prompt.rpc_id == response_id);
                                if !is_active {
                                    continue;
                                }
                                let prompt = active
                                    .take()
                                    .expect("active prompt exists when matched");
                                let event = prompt_terminal_event(prompt, &message);
                                if events.send(event).await.is_err() {
                                    break;
                                }
                            }
                        }
                        AgentEvent::Eof => {
                            if let Some(prompt) = active.take() {
                                let _ = events
                                    .send(Event::Error {
                                        id: prompt.id,
                                        message: "agent process closed its output".to_owned(),
                                    })
                                    .await;
                            }
                            fatal = Some(anyhow!("agent process closed stdout"));
                            break;
                        }
                        AgentEvent::ReadError(error) => {
                            if let Some(prompt) = active.take() {
                                let _ = events
                                    .send(Event::Error {
                                        id: prompt.id,
                                        message: "agent output failed".to_owned(),
                                    })
                                    .await;
                            }
                            fatal = Some(anyhow!("failed reading agent stdout: {error}"));
                            break;
                        }
                        AgentEvent::WriteError(error) => {
                            if let Some(prompt) = active.take() {
                                let _ = events
                                    .send(Event::Error {
                                        id: prompt.id,
                                        message: "agent input failed".to_owned(),
                                    })
                                    .await;
                            }
                            fatal = Some(anyhow!("{error}"));
                            break;
                        }
                    }
                }
                // A prompt deadline only exists while a prompt is active; when
                // no prompt is active this branch is never ready.
                _ = async {
                    match deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending::<()>().await,
                    }
                } => {
                    let Some(prompt) = active.take() else {
                        continue;
                    };
                    let message = json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": self.session_id }
                    });
                    let cancel_error = self.send_value(message).await.err();
                    let timeout_ms = prompt_timeout
                        .map(|duration| duration.as_millis())
                        .unwrap_or(0);
                    if events
                        .send(Event::Error {
                            id: prompt.id,
                            message: format!("prompt timed out after {timeout_ms} ms"),
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                    if let Some(error) = cancel_error {
                        fatal = Some(error.context("failed to cancel timed-out prompt"));
                        break;
                    }
                }
            }
        }

        match fatal {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    async fn handle_command(
        &mut self,
        command: Option<Command>,
        active: &mut Option<ActivePrompt>,
        events: &mpsc::Sender<Event>,
        prompt_timeout: Option<Duration>,
    ) -> CommandOutcome {
        match command {
            None => {
                if let Some(prompt) = active.take() {
                    let _ = events
                        .send(Event::Error {
                            id: prompt.id,
                            message: "shutting down".to_owned(),
                        })
                        .await;
                }
                CommandOutcome::Stop
            }
            Some(Command::Prompt { id, text }) => {
                if active.is_some() {
                    if events
                        .send(Event::Error {
                            id,
                            message: "busy".to_owned(),
                        })
                        .await
                        .is_err()
                    {
                        return CommandOutcome::Stop;
                    }
                    return CommandOutcome::Continue;
                }

                let rpc_id = self.next_id();
                let message = json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "method": "session/prompt",
                    "params": {
                        "sessionId": self.session_id,
                        "prompt": [{ "type": "text", "text": text }]
                    }
                });
                if let Err(error) = self.send_value(message).await {
                    let _ = events
                        .send(Event::Error {
                            id,
                            message: "agent is not available".to_owned(),
                        })
                        .await;
                    return CommandOutcome::Fatal(error.context("failed to send prompt to agent"));
                }
                *active = Some(ActivePrompt {
                    id,
                    rpc_id,
                    cancel_requested: false,
                    deadline: prompt_timeout.map(|duration| Instant::now() + duration),
                });
                CommandOutcome::Continue
            }
            Some(Command::Cancel { id }) => {
                let mut send_cancel = false;
                let mut unknown = false;
                match active.as_mut() {
                    Some(prompt) if prompt.id == id => {
                        if !prompt.cancel_requested {
                            prompt.cancel_requested = true;
                            send_cancel = true;
                        }
                    }
                    _ => unknown = true,
                }

                if unknown {
                    if events
                        .send(Event::Error {
                            id,
                            message: "no active prompt with this id".to_owned(),
                        })
                        .await
                        .is_err()
                    {
                        return CommandOutcome::Stop;
                    }
                } else if send_cancel {
                    let message = json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": self.session_id }
                    });
                    if let Err(error) = self.send_value(message).await {
                        if let Some(prompt) = active.take() {
                            let _ = events
                                .send(Event::Error {
                                    id: prompt.id,
                                    message: "agent is not available".to_owned(),
                                })
                                .await;
                        }
                        return CommandOutcome::Fatal(error.context("failed to cancel prompt"));
                    }
                }
                CommandOutcome::Continue
            }
        }
    }

    async fn handle_agent_request(&self, message: &Value) -> Result<()> {
        let Some(id) = message.get("id") else {
            return Ok(());
        };
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let response = if method == "session/request_permission" {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "outcome": reject_permission_outcome(message) }
            })
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32601,
                    "message": format!("client does not support method: {method}")
                }
            })
        };
        self.send_value(response).await
    }
}

fn session_update_text<'a>(message: &'a Value, session_id: &str) -> Option<&'a str> {
    if message.get("method").and_then(Value::as_str) != Some("session/update") {
        return None;
    }
    let params = message.get("params")?;
    if params.get("sessionId").and_then(Value::as_str) != Some(session_id) {
        return None;
    }
    let update = params.get("update")?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("agent_message_chunk") {
        return None;
    }
    let content = update.get("content")?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    content.get("text").and_then(Value::as_str)
}

fn reject_permission_outcome(message: &Value) -> Value {
    let options = message.pointer("/params/options").and_then(Value::as_array);
    let reject = options.and_then(|options| {
        options
            .iter()
            .find(|option| option.get("kind").and_then(Value::as_str) == Some("reject_once"))
            .or_else(|| {
                options.iter().find(|option| {
                    option.get("kind").and_then(Value::as_str) == Some("reject_always")
                })
            })
    });
    let option_id = reject
        .and_then(|option| option.get("optionId"))
        .and_then(Value::as_str)
        .filter(|option_id| !option_id.is_empty());
    match option_id {
        Some(option_id) => json!({ "outcome": "selected", "optionId": option_id }),
        None => json!({ "outcome": "cancelled" }),
    }
}

fn prompt_terminal_event(prompt: ActivePrompt, message: &Value) -> Event {
    if let Some(error) = message.get("error") {
        return Event::Error {
            id: prompt.id,
            message: format!("agent error: {}", agent_error_message(error)),
        };
    }
    if prompt.cancel_requested {
        return Event::Error {
            id: prompt.id,
            message: "cancelled".to_owned(),
        };
    }
    let stop_reason = message
        .pointer("/result/stopReason")
        .and_then(Value::as_str);
    match stop_reason {
        Some("end_turn") => Event::Done { id: prompt.id },
        Some("cancelled") => Event::Error {
            id: prompt.id,
            message: "cancelled".to_owned(),
        },
        Some("refusal") => Event::Error {
            id: prompt.id,
            message: "agent refused the prompt".to_owned(),
        },
        Some("max_tokens") => Event::Error {
            id: prompt.id,
            message: "agent stopped at its token limit".to_owned(),
        },
        Some("max_turn_requests") => Event::Error {
            id: prompt.id,
            message: "agent stopped at its turn request limit".to_owned(),
        },
        Some(other) => Event::Error {
            id: prompt.id,
            message: format!("agent stopped with unsupported reason: {other}"),
        },
        None => Event::Error {
            id: prompt.id,
            message: "agent returned an invalid prompt response".to_owned(),
        },
    }
}

fn agent_error_message(error: &Value) -> String {
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("agent returned an unspecified error");
    match error.get("code").and_then(Value::as_i64) {
        Some(code) => format!("{message} (JSON-RPC code {code})"),
        None => message.to_owned(),
    }
}

async fn shutdown_agent(
    child: &mut Child,
    mut writer: JoinHandle<()>,
    reader: JoinHandle<()>,
) -> Result<()> {
    // The writer owns the child's stdin. Wait for it to observe the closed
    // channel and close the pipe; abort it if a write is wedged.
    if tokio::time::timeout(STDIN_CLOSE_TIMEOUT, &mut writer)
        .await
        .is_err()
    {
        writer.abort();
        let _ = writer.await;
    }

    match tokio::time::timeout(SHUTDOWN_GRACE, child.wait()).await {
        Ok(Ok(_status)) => {}
        Ok(Err(error)) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(error).context("failed to wait for the ACP agent process");
        }
        Err(_) => {
            let _ = child.start_kill();
            match tokio::time::timeout(FINAL_REAP_TIMEOUT, child.wait()).await {
                Ok(Ok(_status)) => {}
                Ok(Err(error)) => {
                    return Err(error).context("failed to reap the ACP agent process");
                }
                Err(_) => bail!("ACP agent process did not exit after being killed"),
            }
        }
    }

    reader.abort();
    let _ = reader.await;
    Ok(())
}
