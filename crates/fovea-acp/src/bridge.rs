use crate::{AgentCommand, AgentConfigOption, AgentMode, ModelChoice};
use std::collections::{HashMap, VecDeque};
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

use similar::TextDiff;

use crate::{
    Command, Event, PermissionDiff, PermissionLocation, PermissionOption, PlanEntry, SessionNotice,
};

/// The only ACP protocol version this client implements.
const ACP_PROTOCOL_VERSION: u64 = 1;

const DEFAULT_INIT_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS: u64 = 300_000;

/// Upper bound for `Event::Tool.details`, in Unicode scalar values.
const MAX_TOOL_DETAILS_CHARS: usize = 2048;

/// How long an agent gets to exit after its stdin is closed before it is killed.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
/// How long to wait for the killed process to be reaped.
const FINAL_REAP_TIMEOUT: Duration = Duration::from_secs(5);
/// How long to wait for the writer task to observe the closed channel and drop
/// the agent's stdin.
const STDIN_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

#[allow(clippy::too_many_arguments)]
pub(crate) async fn run(
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    resume_session: Option<String>,
    on_session: Option<SessionNotice>,
    mcp_servers: Vec<Value>,
    mut commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
    inspect: bool,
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
        resume_session,
        out_tx,
        agent_rx,
        next_rpc_id: 1,
        next_permission_seq: 1,
        pending_permissions: Vec::new(),
        model_option: None,
        config_options: Vec::new(),
        modes: Vec::new(),
        current_mode: None,
        modes_advertised: false,
        available_commands: Vec::new(),
        commands_advertised: false,
        mcp_servers,
        cwd: cwd.clone(),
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
        if inspect {
            events.send(session.config_event("catalog")).await?;
            return Ok(());
        }
        if let Some(notice) = &on_session {
            notice(session.session_id.clone());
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
    resume_session: Option<String>,
    out_tx: mpsc::Sender<String>,
    agent_rx: mpsc::Receiver<AgentEvent>,
    next_rpc_id: u64,
    next_permission_seq: u64,
    pending_permissions: Vec<PendingPermission>,
    model_option: Option<ModelOption>,
    config_options: Vec<AgentConfigOption>,
    modes: Vec<AgentMode>,
    current_mode: Option<String>,
    modes_advertised: bool,
    available_commands: Vec<AgentCommand>,
    commands_advertised: bool,
    mcp_servers: Vec<Value>,
    cwd: PathBuf,
}

#[derive(Clone)]
struct ModelOption {
    native_model: bool,
    id: String,
    current: Option<String>,
    values: Vec<ModelChoice>,
}

fn parse_config_options(value: &Value) -> (Option<ModelOption>, Vec<AgentConfigOption>) {
    let mut model = None;
    let mut configs = Vec::new();
    let Some(options) = value.get("configOptions").and_then(Value::as_array) else {
        return (model, configs);
    };
    for option in options {
        let Some(id) = option.get("id").and_then(Value::as_str) else {
            continue;
        };
        if option
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|kind| kind != "select")
        {
            continue;
        }
        let category = option.get("category").and_then(Value::as_str);
        let current = option
            .get("currentValue")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let mut values = Vec::new();
        if let Some(choices) = option.get("options") {
            collect_select_values(choices, &mut values);
        }
        let is_model = category == Some("model") || (category.is_none() && id == "model");
        if is_model {
            if model.is_none() {
                model = Some(ModelOption {
                    native_model: false,
                    id: id.to_owned(),
                    current,
                    values,
                });
            }
        } else if !values.is_empty()
            && !configs
                .iter()
                .any(|config: &AgentConfigOption| config.id == id)
        {
            let name = option
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .unwrap_or(id);
            configs.push(AgentConfigOption {
                id: id.to_owned(),
                name: name.to_owned(),
                current,
                values,
            });
        }
    }
    (model, configs)
}

fn parse_modes(value: &Value) -> Option<(Vec<AgentMode>, Option<String>)> {
    let modes = value.get("modes")?;
    if !modes.is_object() {
        return None;
    }
    let current = modes
        .get("currentModeId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut available = Vec::new();
    if let Some(raw) = modes.get("availableModes").and_then(Value::as_array) {
        for item in raw {
            let Some(id) = item
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            if available.iter().any(|mode: &AgentMode| mode.id == id) {
                continue;
            }
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .unwrap_or(id);
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_owned();
            available.push(AgentMode {
                id: id.to_owned(),
                name: name.to_owned(),
                description,
            });
        }
    }
    Some((available, current))
}

fn collect_select_values(options: &Value, out: &mut Vec<ModelChoice>) {
    let Some(items) = options.as_array() else {
        return;
    };
    for item in items {
        if let Some(group) = item.get("options") {
            collect_select_values(group, out);
            continue;
        }
        if let Some(value) = item.get("value").and_then(Value::as_str) {
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .unwrap_or(value);
            out.push(ModelChoice {
                value: value.to_owned(),
                name: name.to_owned(),
            });
        }
    }
}

struct ActivePrompt {
    id: String,
    rpc_id: u64,
    cancel_requested: bool,
    deadline: Option<Instant>,
    read_only_roots: Vec<PathBuf>,
    tools: HashMap<String, ToolState>,
}

impl ActivePrompt {
    fn apply_tool(&mut self, update: ToolUpdate) -> Event {
        let state = self.tools.entry(update.call_id.clone()).or_default();
        if update.title.is_some() {
            state.title = update.title;
        }
        if update.kind.is_some() {
            state.kind = update.kind;
        }
        if update.status.is_some() {
            state.status = update.status;
        }
        if update.details.is_some() {
            state.details = update.details;
        }
        let title = state
            .title
            .clone()
            .unwrap_or_else(|| update.call_id.clone());
        Event::Tool {
            id: self.id.clone(),
            call_id: update.call_id,
            title,
            kind: state.kind.clone(),
            status: state.status.clone(),
            details: state.details.clone(),
        }
    }
}

#[derive(Default)]
struct ToolState {
    title: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    details: Option<String>,
}

struct PendingPermission {
    request_id: String,
    prompt_id: String,
    rpc_id: Value,
    options: Vec<PermissionOption>,
}

enum CommandOutcome {
    Continue,
    Stop,
    Fatal(anyhow::Error),
}

enum SessionUpdate {
    Delta(String),
    Thought(String),
    Tool(ToolUpdate),
    Plan(Vec<PlanEntry>),
}

struct ToolUpdate {
    call_id: String,
    title: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    details: Option<String>,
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

        let can_load = initialize
            .pointer("/agentCapabilities/loadSession")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if can_load && let Some(resume) = self.resume_session.clone() {
            let load_id = self
                .send_request(
                    "session/load",
                    json!({ "sessionId": resume, "cwd": cwd, "mcpServers": self.mcp_servers }),
                )
                .await?;
            let Some(response) = self
                .wait_for_response(load_id, deadline, "session/load", commands, pending)
                .await?
            else {
                bail!("agent did not complete session/load for '{resume}'");
            };
            self.session_id = response
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .unwrap_or(resume);
            self.set_advertised_config(&response);
            self.set_advertised_modes(&response);
            return Ok(true);
        }
        let session_new_id = self
            .send_request(
                "session/new",
                json!({ "cwd": cwd, "mcpServers": self.mcp_servers }),
            )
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
        self.set_advertised_config(&session_new);
        self.set_advertised_modes(&session_new);
        Ok(true)
    }

    fn set_advertised_config(&mut self, value: &Value) -> bool {
        let (mut model, configs) = parse_config_options(value);
        if model.is_none()
            && let Some(options) = value
                .pointer("/models/availableModels")
                .and_then(Value::as_array)
        {
            let values = options
                .iter()
                .filter_map(|item| {
                    let id = item["modelId"]
                        .as_str()
                        .filter(|id| !id.trim().is_empty())?;
                    Some(ModelChoice {
                        value: id.to_owned(),
                        name: item["name"].as_str().unwrap_or(id).to_owned(),
                    })
                })
                .collect();
            model = Some(ModelOption {
                native_model: true,
                id: "model".into(),
                current: value
                    .pointer("/models/currentModelId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                values,
            });
        }
        if model.is_none() && !value["configOptions"].is_array() {
            return false;
        }
        self.model_option = model;
        self.config_options = configs;
        true
    }

    fn set_advertised_modes(&mut self, value: &Value) -> bool {
        let Some((modes, current)) = parse_modes(value) else {
            return false;
        };
        self.modes = modes;
        self.current_mode = current;
        self.modes_advertised = true;
        true
    }

    fn record_mode(&mut self, message: &Value) -> bool {
        if message.get("method").and_then(Value::as_str) != Some("session/update") {
            return false;
        }
        let Some(params) = message.get("params") else {
            return false;
        };
        if params.get("sessionId").and_then(Value::as_str) != Some(self.session_id.as_str()) {
            return false;
        }
        let Some(update) = params.get("update") else {
            return false;
        };
        if update.get("sessionUpdate").and_then(Value::as_str) != Some("current_mode_update") {
            return false;
        }
        let Some(mode) = update
            .get("currentModeId")
            .and_then(Value::as_str)
            .filter(|mode| !mode.is_empty())
        else {
            return false;
        };
        self.current_mode = Some(mode.to_owned());
        true
    }

    fn config_event(&self, id: &str) -> Event {
        Event::Config {
            id: id.to_owned(),
            current: self
                .model_option
                .as_ref()
                .and_then(|option| option.current.clone()),
            models: self
                .model_option
                .as_ref()
                .map(|option| option.values.clone())
                .unwrap_or_default(),
            configs: self.config_options.clone(),
            mode: self.current_mode.clone(),
            modes: self.modes.clone(),
        }
    }

    fn record_commands(&mut self, message: &Value) -> bool {
        if let Some(commands) = parse_commands_update(message, &self.session_id) {
            self.available_commands = commands;
            self.commands_advertised = true;
            true
        } else {
            false
        }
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
                                // notifications are recorded for the first
                                // prompt (advertised commands). No prompt is
                                // active yet, so permission requests are
                                // answered as cancelled.
                                if message.get("id").is_some() {
                                    self.handle_setup_request(&message).await?;
                                } else {
                                    let _ = self.record_commands(&message);
                                    let _ = self.record_mode(&message);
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

    async fn handle_setup_request(&self, message: &Value) -> Result<()> {
        let Some(id) = message.get("id") else {
            return Ok(());
        };
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let response = if method == "session/request_permission" {
            permission_response(id, None)
        } else {
            unsupported_method_response(id, method)
        };
        self.send_value(response).await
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
                    .handle_command(
                        Some(command),
                        &mut active,
                        &events,
                        &mut commands,
                        &mut pending,
                        prompt_timeout,
                    )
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
                        .handle_command(
                            command,
                            &mut active,
                            &events,
                            &mut commands,
                            &mut pending,
                            prompt_timeout,
                        )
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
                                    if let Err(error) = self
                                        .handle_agent_request(&message, &mut active, &events)
                                        .await
                                    {
                                        fatal = Some(error.context("failed to answer agent request"));
                                        break;
                                    }
                                } else if self.record_commands(&message) {
                                    if let Some(prompt) = active.as_ref() {
                                        let event = Event::Commands {
                                            id: prompt.id.clone(),
                                            commands: self.available_commands.clone(),
                                        };
                                        if events.send(event).await.is_err() {
                                            break;
                                        }
                                    }
                                } else if self.record_mode(&message) {
                                    if let Some(prompt) = active.as_ref() {
                                        let event = self.config_event(&prompt.id);
                                        if events.send(event).await.is_err() {
                                            break;
                                        }
                                    }
                                } else if let Some(update) =
                                    parse_session_update(&message, &self.session_id)
                                {
                                    let event = {
                                        let Some(prompt) = active.as_mut() else {
                                            continue;
                                        };
                                        match update {
                                            SessionUpdate::Delta(text) => {
                                                if text.is_empty() {
                                                    continue;
                                                }
                                                Event::Delta {
                                                    id: prompt.id.clone(),
                                                    text,
                                                }
                                            }
                                            SessionUpdate::Thought(text) => {
                                                if text.is_empty() {
                                                    continue;
                                                }
                                                Event::Thought {
                                                    id: prompt.id.clone(),
                                                    text,
                                                }
                                            }
                                            SessionUpdate::Tool(tool) => prompt.apply_tool(tool),
                                            SessionUpdate::Plan(entries) => Event::Plan {
                                                id: prompt.id.clone(),
                                                entries,
                                            },
                                        }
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
                                let Some(prompt) = active.take() else {
                                    continue;
                                };
                                self.pending_permissions
                                    .retain(|pending| pending.prompt_id != prompt.id);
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
                    let timeout_ms = prompt_timeout
                        .map(|duration| duration.as_millis())
                        .unwrap_or(0);
                    let cancel_error = self.cancel_prompt(&prompt.id).await.err();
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

    #[allow(clippy::too_many_arguments)]
    async fn handle_command(
        &mut self,
        command: Option<Command>,
        active: &mut Option<ActivePrompt>,
        events: &mpsc::Sender<Event>,
        commands: &mut mpsc::Receiver<Command>,
        pending: &mut VecDeque<Command>,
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
            Some(Command::Prompt {
                id,
                text,
                model,
                configs,
                mode,
                read_only_roots,
            }) => {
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

                if self.commands_advertised {
                    let event = Event::Commands {
                        id: id.clone(),
                        commands: self.available_commands.clone(),
                    };
                    if events.send(event).await.is_err() {
                        return CommandOutcome::Stop;
                    }
                }
                let advertised = self.model_option.is_some()
                    || !self.config_options.is_empty()
                    || self.modes_advertised;
                let has_requested = model.is_some() || !configs.is_empty() || mode.is_some();
                if advertised || has_requested {
                    let config = self.config_event(&id);
                    if events.send(config).await.is_err() {
                        return CommandOutcome::Stop;
                    }
                }
                for value in &configs {
                    if let Err(error) = self
                        .apply_config_value(
                            &value.id,
                            &value.value,
                            commands,
                            pending,
                            prompt_timeout,
                        )
                        .await
                    {
                        let _ = events
                            .send(Event::Error {
                                id,
                                message: format!("{error:#}"),
                            })
                            .await;
                        return CommandOutcome::Continue;
                    }
                }
                if let Some(requested) = mode.as_deref()
                    && let Err(error) = self
                        .apply_mode(requested, commands, pending, prompt_timeout)
                        .await
                {
                    let _ = events
                        .send(Event::Error {
                            id,
                            message: format!("{error:#}"),
                        })
                        .await;
                    return CommandOutcome::Continue;
                }
                if let Some(requested) = model.as_deref()
                    && let Err(error) = self
                        .apply_model(requested, commands, pending, prompt_timeout)
                        .await
                {
                    let _ = events
                        .send(Event::Error {
                            id,
                            message: format!("{error:#}"),
                        })
                        .await;
                    return CommandOutcome::Continue;
                }
                let advertised_now = self.model_option.is_some()
                    || !self.config_options.is_empty()
                    || self.modes_advertised;
                if has_requested && advertised_now {
                    let config = self.config_event(&id);
                    if events.send(config).await.is_err() {
                        return CommandOutcome::Stop;
                    }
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
                    read_only_roots,
                    tools: HashMap::new(),
                });
                CommandOutcome::Continue
            }
            Some(Command::Cancel { id }) => {
                let mut cancel_requested = false;
                let mut known = false;
                match active.as_mut() {
                    Some(prompt) if prompt.id == id => {
                        known = true;
                        cancel_requested = prompt.cancel_requested;
                        prompt.cancel_requested = true;
                    }
                    _ => {}
                }

                if !known {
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
                    return CommandOutcome::Continue;
                }
                if cancel_requested {
                    return CommandOutcome::Continue;
                }

                if let Err(error) = self.cancel_prompt(&id).await {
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
                CommandOutcome::Continue
            }
            Some(Command::PermissionDecision {
                request_id,
                option_id,
            }) => {
                let Some(index) = self
                    .pending_permissions
                    .iter()
                    .position(|pending| pending.request_id == request_id)
                else {
                    return CommandOutcome::Continue;
                };
                let pending = self.pending_permissions.remove(index);
                if active
                    .as_ref()
                    .is_none_or(|prompt| prompt.id != pending.prompt_id)
                {
                    return CommandOutcome::Continue;
                }
                let selected = option_id.as_deref().filter(|chosen| {
                    pending
                        .options
                        .iter()
                        .any(|option| option.option_id == *chosen)
                });
                if let Err(error) = self
                    .send_value(permission_response(&pending.rpc_id, selected))
                    .await
                {
                    if let Some(prompt) = active.take() {
                        let _ = events
                            .send(Event::Error {
                                id: prompt.id,
                                message: "agent is not available".to_owned(),
                            })
                            .await;
                    }
                    return CommandOutcome::Fatal(
                        error.context("failed to answer permission request"),
                    );
                }
                CommandOutcome::Continue
            }
        }
    }

    /// Applies a requested model through the agent's advertised session config
    /// selector. Agents without a model selector keep their own default.
    async fn apply_model(
        &mut self,
        requested: &str,
        commands: &mut mpsc::Receiver<Command>,
        pending: &mut VecDeque<Command>,
        timeout: Option<Duration>,
    ) -> Result<()> {
        let Some(option) = self.model_option.clone() else {
            bail!("agent does not advertise a model selector; cannot apply model '{requested}'");
        };
        if option.native_model {
            if option.current.as_deref() == Some(requested) {
                return Ok(());
            }
            if !option.values.iter().any(|m| m.value == requested) {
                bail!("model '{requested}' is not offered by this agent");
            }
            let method = "session/set_model";
            let rpc = self
                .send_request(
                    method,
                    json!({"sessionId":self.session_id,"modelId":requested}),
                )
                .await?;
            self.wait_for_response(
                rpc,
                timeout.map(|d| Instant::now() + d),
                method,
                commands,
                pending,
            )
            .await?
            .context("Agent closed before applying the model")?;
            if let Some(model) = &mut self.model_option {
                model.current = Some(requested.to_owned());
            }
            return Ok(());
        }
        self.apply_config_value(&option.id, requested, commands, pending, timeout)
            .await
    }

    /// Applies an advertised ACP session mode through `session/set_mode`.
    async fn apply_mode(
        &mut self,
        requested: &str,
        commands: &mut mpsc::Receiver<Command>,
        pending: &mut VecDeque<Command>,
        timeout: Option<Duration>,
    ) -> Result<()> {
        if !self.modes_advertised {
            bail!("agent does not advertise session modes");
        }
        if self.current_mode.as_deref() == Some(requested) {
            return Ok(());
        }
        if !self.modes.iter().any(|mode| mode.id == requested) {
            bail!("mode '{requested}' is not offered by this agent");
        }
        let rpc_id = self
            .send_request(
                "session/set_mode",
                json!({
                    "sessionId": self.session_id,
                    "modeId": requested,
                }),
            )
            .await?;
        let deadline = timeout.map(|duration| Instant::now() + duration);
        loop {
            tokio::select! {
                event = self.agent_rx.recv() => {
                    match event {
                        Some(AgentEvent::Message(message)) => {
                            if message.get("method").is_some() {
                                if message.get("id").is_some() {
                                    self.handle_setup_request(&message).await?;
                                } else {
                                    let _ = self.record_commands(&message);
                                    let _ = self.record_mode(&message);
                                }
                                continue;
                            }
                            if message.get("id").and_then(Value::as_u64) != Some(rpc_id) {
                                continue;
                            }
                            if let Some(error) = message.get("error") {
                                bail!("ACP session/set_mode failed: {}", agent_error_message(error));
                            }
                            if let Some(result) = message.get("result") {
                                self.set_advertised_modes(result);
                            }
                            self.current_mode = Some(requested.to_owned());
                            return Ok(());
                        }
                        Some(AgentEvent::Eof) => bail!("agent closed its output while setting mode"),
                        Some(AgentEvent::ReadError(error)) | Some(AgentEvent::WriteError(error)) => {
                            bail!("agent channel failed while setting mode: {error}");
                        }
                        None => bail!("agent closed while setting mode"),
                    }
                }
                command = commands.recv() => {
                    match command {
                        Some(command) => pending.push_back(command),
                        None => bail!("shutting down while setting mode"),
                    }
                }
                _ = async {
                    match deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending::<()>().await,
                    }
                } => bail!("mode selection timed out"),
            }
        }
    }

    /// Applies one advertised select config value before a prompt starts.
    async fn apply_config_value(
        &mut self,
        config_id: &str,
        requested: &str,
        commands: &mut mpsc::Receiver<Command>,
        pending: &mut VecDeque<Command>,
        timeout: Option<Duration>,
    ) -> Result<()> {
        let advertised = if let Some(option) = self
            .config_options
            .iter()
            .find(|option| option.id == config_id)
        {
            Some((option.current.clone(), option.values.clone()))
        } else {
            self.model_option
                .as_ref()
                .filter(|option| option.id == config_id)
                .map(|option| (option.current.clone(), option.values.clone()))
        };
        let Some((current, values)) = advertised else {
            bail!("config option '{config_id}' is not offered by this agent");
        };
        if current.as_deref() == Some(requested) {
            return Ok(());
        }
        if !values.iter().any(|choice| choice.value == requested) {
            let is_model = self
                .model_option
                .as_ref()
                .is_some_and(|option| option.id == config_id);
            if is_model {
                bail!("model '{requested}' is not offered by this agent");
            }
            bail!("value '{requested}' is not offered for config option '{config_id}'");
        }
        let rpc_id = self
            .send_request(
                "session/set_config_option",
                json!({
                    "sessionId": self.session_id,
                    "configId": config_id,
                    "value": requested,
                }),
            )
            .await?;
        let deadline = timeout.map(|duration| Instant::now() + duration);
        loop {
            tokio::select! {
                event = self.agent_rx.recv() => {
                    match event {
                        Some(AgentEvent::Message(message)) => {
                            if message.get("method").is_some() {
                                if message.get("id").is_some() {
                                    self.handle_setup_request(&message).await?;
                                } else {
                                    let _ = self.record_commands(&message);
                                    let _ = self.record_mode(&message);
                                }
                                continue;
                            }
                            if message.get("id").and_then(Value::as_u64) != Some(rpc_id) {
                                continue;
                            }
                            if let Some(error) = message.get("error") {
                                bail!("ACP session/set_config_option failed: {}", agent_error_message(error));
                            }
                            let updated = message
                                .get("result")
                                .filter(|result| result.get("configOptions").is_some())
                                .filter(|result| self.set_advertised_config(result));
                            if updated.is_none() {
                                if let Some(option) = self
                                    .config_options
                                    .iter_mut()
                                    .find(|option| option.id == config_id)
                                {
                                    option.current = Some(requested.to_owned());
                                }
                                if let Some(option) = self
                                    .model_option
                                    .as_mut()
                                    .filter(|option| option.id == config_id)
                                {
                                    option.current = Some(requested.to_owned());
                                }
                            }
                            return Ok(());
                        }
                        Some(AgentEvent::Eof) => bail!("agent closed its output while updating config"),
                        Some(AgentEvent::ReadError(error)) | Some(AgentEvent::WriteError(error)) => {
                            bail!("agent channel failed while updating config: {error}");
                        }
                        None => bail!("agent closed while updating config"),
                    }
                }
                command = commands.recv() => {
                    match command {
                        Some(command) => pending.push_back(command),
                        None => bail!("shutting down while updating config"),
                    }
                }
                _ = async {
                    match deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending::<()>().await,
                    }
                } => bail!("config update timed out"),
            }
        }
    }

    /// Sends `session/cancel` for the active prompt and answers every pending
    /// permission request for it with `cancelled`. Pending requests are
    /// removed first so a racing decision cannot answer them twice.
    async fn cancel_prompt(&mut self, prompt_id: &str) -> Result<()> {
        let pending = self.take_pending_permissions(prompt_id);
        self.send_value(json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": self.session_id }
        }))
        .await?;
        for permission in &pending {
            self.send_value(permission_response(&permission.rpc_id, None))
                .await?;
        }
        Ok(())
    }

    fn take_pending_permissions(&mut self, prompt_id: &str) -> Vec<PendingPermission> {
        let mut taken = Vec::new();
        let mut index = 0;
        while index < self.pending_permissions.len() {
            if self.pending_permissions[index].prompt_id == prompt_id {
                taken.push(self.pending_permissions.remove(index));
            } else {
                index += 1;
            }
        }
        taken
    }

    async fn handle_agent_request(
        &mut self,
        message: &Value,
        active: &mut Option<ActivePrompt>,
        events: &mpsc::Sender<Event>,
    ) -> Result<()> {
        let Some(id) = message.get("id") else {
            return Ok(());
        };
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if method != "session/request_permission" {
            return self
                .send_value(unsupported_method_response(id, method))
                .await;
        }

        let title = permission_title(message);
        let options = permission_options(message);
        let tool_call = message.pointer("/params/toolCall").unwrap_or(&Value::Null);
        let kind = text_field(tool_call, "kind");
        let details = tool_details(tool_call);
        let diffs = permission_diffs(tool_call);
        let locations = permission_locations(tool_call);
        let Some((prompt_id, cancel_requested)) = active
            .as_ref()
            .map(|prompt| (prompt.id.clone(), prompt.cancel_requested))
        else {
            return self.send_value(permission_response(id, None)).await;
        };
        if cancel_requested {
            return self.send_value(permission_response(id, None)).await;
        }
        let read_only_roots = active
            .as_ref()
            .map(|prompt| prompt.read_only_roots.clone())
            .unwrap_or_default();
        let paths = diffs
            .iter()
            .map(|diff| diff.path.clone())
            .chain(locations.iter().map(|location| location.path.clone()));
        if !(matches!(kind.as_deref(), Some("read" | "search")) && diffs.is_empty())
            && crate::targets_read_only(&self.cwd, &read_only_roots, paths, tool_call)
        {
            let choice = options
                .iter()
                .find(|option| option.kind == "reject_once")
                .or_else(|| options.iter().find(|option| option.kind == "reject_always"))
                .map(|option| option.option_id.as_str());
            return self.send_value(permission_response(id, choice)).await;
        }

        let request_id = format!("{prompt_id}:perm-{}", self.next_permission_seq);
        self.next_permission_seq += 1;
        self.pending_permissions.push(PendingPermission {
            request_id: request_id.clone(),
            prompt_id: prompt_id.clone(),
            rpc_id: id.clone(),
            options: options.clone(),
        });
        events
            .send(Event::PermissionRequest {
                id: prompt_id,
                request_id,
                title,
                kind,
                details,
                diffs,
                locations,
                options,
            })
            .await
            .map_err(|_| anyhow!("event channel closed while forwarding permission request"))
    }
}

fn session_update_text_only(update: &Value) -> Option<String> {
    let content = update.get("content")?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    content
        .get("text")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn parse_commands_update(message: &Value, session_id: &str) -> Option<Vec<AgentCommand>> {
    if message.get("method").and_then(Value::as_str) != Some("session/update") {
        return None;
    }
    let params = message.get("params")?;
    if params.get("sessionId").and_then(Value::as_str) != Some(session_id) {
        return None;
    }
    let update = params.get("update")?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("available_commands_update") {
        return None;
    }
    let raw = update.get("availableCommands")?.as_array()?;
    let mut commands: Vec<AgentCommand> = Vec::new();
    for item in raw {
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .map(|name| name.strip_prefix('/').unwrap_or(name))
            .filter(|name| !name.is_empty())?;
        if commands.iter().any(|command| command.name == name) {
            continue;
        }
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_owned();
        let input_hint = item
            .get("input")
            .and_then(|value| value.get("hint"))
            .or_else(|| item.get("inputHint"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|hint| !hint.is_empty())
            .map(str::to_owned);
        commands.push(AgentCommand {
            name: name.to_owned(),
            description,
            input_hint,
        });
    }
    Some(commands)
}

fn parse_session_update(message: &Value, session_id: &str) -> Option<SessionUpdate> {
    if message.get("method").and_then(Value::as_str) != Some("session/update") {
        return None;
    }
    let params = message.get("params")?;
    if params.get("sessionId").and_then(Value::as_str) != Some(session_id) {
        return None;
    }
    let update = params.get("update")?;
    match update.get("sessionUpdate").and_then(Value::as_str)? {
        "agent_message_chunk" => session_update_text_only(update).map(SessionUpdate::Delta),
        "agent_thought_chunk" => session_update_text_only(update).map(SessionUpdate::Thought),
        "tool_call" | "tool_call_update" => {
            let call_id = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .filter(|call_id| !call_id.is_empty())?
                .to_owned();
            Some(SessionUpdate::Tool(ToolUpdate {
                call_id,
                title: text_field(update, "title"),
                kind: text_field(update, "kind"),
                status: text_field(update, "status"),
                details: tool_details(update),
            }))
        }
        "plan" => {
            let raw = update.get("entries")?.as_array()?;
            let mut entries = Vec::with_capacity(raw.len());
            for entry in raw {
                let Some(content) = entry.get("content").and_then(Value::as_str) else {
                    continue;
                };
                entries.push(PlanEntry {
                    content: content.to_owned(),
                    priority: entry
                        .get("priority")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    status: entry
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                });
            }
            if !raw.is_empty() && entries.is_empty() {
                return None;
            }
            Some(SessionUpdate::Plan(entries))
        }
        _ => None,
    }
}

fn text_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn tool_details(update: &Value) -> Option<String> {
    if let Some(raw_input) = update.get("rawInput").filter(|value| !value.is_null()) {
        let details = match raw_input {
            Value::String(text) => bounded_details(text),
            other => bounded_details(&other.to_string()),
        };
        if details.is_some() {
            return details;
        }
    }
    if let Some(content) = update.get("content").and_then(Value::as_array) {
        let mut parts = Vec::new();
        for item in content {
            if let Some(text) = tool_content_text(item)
                && !text.is_empty()
            {
                parts.push(text);
            }
        }
        let details = bounded_details(&parts.join("\n"));
        if details.is_some() {
            return details;
        }
    }
    let raw_output = update.get("rawOutput").filter(|value| !value.is_null())?;
    match raw_output {
        Value::String(text) => bounded_details(text),
        other => bounded_details(&other.to_string()),
    }
}

fn tool_content_text(item: &Value) -> Option<String> {
    match item.get("type").and_then(Value::as_str) {
        Some("content") => {
            let inner = item.get("content")?;
            if inner.get("type").and_then(Value::as_str) == Some("text") {
                inner.get("text").and_then(Value::as_str).map(str::to_owned)
            } else {
                Some(inner.to_string())
            }
        }
        Some("diff") => {
            let path = item.get("path").and_then(Value::as_str).unwrap_or_default();
            let new_text = item
                .get("newText")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match (path.is_empty(), new_text.is_empty()) {
                (true, true) => None,
                (false, true) => Some(path.to_owned()),
                (true, false) => Some(new_text.to_owned()),
                (false, false) => Some(format!("{path}\n{new_text}")),
            }
        }
        Some("terminal") => item
            .get("terminalId")
            .and_then(Value::as_str)
            .map(|terminal_id| format!("terminal {terminal_id}")),
        _ => Some(item.to_string()),
    }
}

fn bounded_details(text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    if text.chars().count() <= MAX_TOOL_DETAILS_CHARS {
        return Some(text.to_owned());
    }
    let mut details: String = text.chars().take(MAX_TOOL_DETAILS_CHARS - 1).collect();
    details.push('…');
    Some(details)
}

fn permission_title(message: &Value) -> String {
    let tool_call = message.pointer("/params/toolCall");
    tool_call
        .and_then(|tool_call| tool_call.get("title"))
        .and_then(Value::as_str)
        .filter(|title| !title.is_empty())
        .or_else(|| {
            tool_call
                .and_then(|tool_call| tool_call.get("toolCallId"))
                .and_then(Value::as_str)
                .filter(|call_id| !call_id.is_empty())
        })
        .unwrap_or("Permission requested")
        .to_owned()
}

fn permission_diffs(tool_call: &Value) -> Vec<PermissionDiff> {
    let Some(content) = tool_call.get("content").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut diffs = Vec::new();
    for item in content {
        if item.get("type").and_then(Value::as_str) != Some("diff") {
            continue;
        }
        let path = item
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .unwrap_or("file");
        let old_text = item.get("oldText").and_then(Value::as_str).unwrap_or("");
        let new_text = item.get("newText").and_then(Value::as_str).unwrap_or("");
        let patch = TextDiff::from_lines(old_text, new_text)
            .unified_diff()
            .header(&format!("a/{path}"), &format!("b/{path}"))
            .to_string();
        diffs.push(PermissionDiff {
            path: path.to_owned(),
            patch: bounded_details(&patch).unwrap_or_default(),
        });
    }
    diffs
}

fn permission_locations(tool_call: &Value) -> Vec<PermissionLocation> {
    let Some(locations) = tool_call.get("locations").and_then(Value::as_array) else {
        return Vec::new();
    };
    locations
        .iter()
        .filter_map(|location| {
            let path = location
                .get("path")
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())?;
            let line = location.get("line").and_then(Value::as_u64);
            Some(PermissionLocation {
                path: path.to_owned(),
                line,
            })
        })
        .collect()
}

fn permission_options(message: &Value) -> Vec<PermissionOption> {
    message
        .pointer("/params/options")
        .and_then(Value::as_array)
        .map(|options| {
            options
                .iter()
                .filter_map(|option| {
                    let option_id = option
                        .get("optionId")
                        .and_then(Value::as_str)
                        .filter(|option_id| !option_id.is_empty())?
                        .to_owned();
                    let name = option
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|name| !name.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| option_id.clone());
                    let kind = option
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    Some(PermissionOption {
                        option_id,
                        name,
                        kind,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn permission_response(id: &Value, option_id: Option<&str>) -> Value {
    let outcome = match option_id {
        Some(option_id) => json!({ "outcome": "selected", "optionId": option_id }),
        None => json!({ "outcome": "cancelled" }),
    };
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": { "outcome": outcome }
    })
}

fn unsupported_method_response(id: &Value, method: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": -32601,
            "message": format!("client does not support method: {method}")
        }
    })
}

fn prompt_terminal_event(prompt: ActivePrompt, message: &Value) -> Event {
    let ActivePrompt {
        id,
        cancel_requested,
        ..
    } = prompt;
    if let Some(error) = message.get("error") {
        return Event::Error {
            id,
            message: format!("agent error: {}", agent_error_message(error)),
        };
    }
    if cancel_requested {
        return Event::Error {
            id,
            message: "cancelled".to_owned(),
        };
    }
    let stop_reason = message
        .pointer("/result/stopReason")
        .and_then(Value::as_str);
    match stop_reason {
        Some("end_turn") => Event::Done { id },
        Some("cancelled") => Event::Error {
            id,
            message: "cancelled".to_owned(),
        },
        Some("refusal") => Event::Error {
            id,
            message: "agent refused the prompt".to_owned(),
        },
        Some("max_tokens") => Event::Error {
            id,
            message: "agent stopped at its token limit".to_owned(),
        },
        Some("max_turn_requests") => Event::Error {
            id,
            message: "agent stopped at its turn request limit".to_owned(),
        },
        Some(other) => Event::Error {
            id,
            message: format!("agent stopped with unsupported reason: {other}"),
        },
        None => Event::Error {
            id,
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
