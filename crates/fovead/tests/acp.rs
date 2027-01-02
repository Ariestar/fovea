//! End-to-end ACP tests for `fovead`: real WebSocket frames, the real daemon
//! binary, and the dependency-free mock ACP agent compiled from
//! `fovea-acp/tests/fixtures/mock_agent.rs`.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
use std::sync::OnceLock;
use std::time::Duration;

use fovea_store::{MessageRole, Store};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::time::{timeout, timeout_at};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const TOKEN: &str = "fovea-acp-test-token-0123456789abcdef";

fn mock_agent() -> PathBuf {
    static MOCK: OnceLock<PathBuf> = OnceLock::new();
    MOCK.get_or_init(compile_mock).clone()
}

fn compile_mock() -> PathBuf {
    let source =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../fovea-acp/tests/fixtures/mock_agent.rs");
    let out_dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    std::fs::create_dir_all(&out_dir).expect("create target temp dir");
    let executable = out_dir.join(format!(
        "fovea-acp-mock-agent-fovead-{}{}",
        std::process::id(),
        std::env::consts::EXE_SUFFIX
    ));
    let rustc = std::env::var("RUSTC").unwrap_or_else(|_| "rustc".to_owned());
    let mut rustc_command = StdCommand::new(rustc);
    rustc_command.arg("--edition=2021");
    if cfg!(all(windows, target_env = "gnu")) {
        rustc_command
            .arg("--target")
            .arg(format!("{}-pc-windows-gnu", std::env::consts::ARCH));
    }
    let output = rustc_command
        .arg(&source)
        .arg("-o")
        .arg(&executable)
        .output()
        .expect("run rustc for the mock ACP agent");
    if !output.status.success() {
        panic!(
            "failed to compile mock ACP agent\nstatus: {}\nstdout:\n{}\nstderr:\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    executable
}

struct AgentSpec {
    id: String,
    name: String,
    workspace_id: String,
    scenario: String,
    model: Option<String>,
}

impl AgentSpec {
    fn new(id: &str, workspace_id: &str, scenario: &str) -> Self {
        Self {
            id: id.to_owned(),
            name: format!("Agent {id}"),
            workspace_id: workspace_id.to_owned(),
            scenario: scenario.to_owned(),
            model: None,
        }
    }

    fn model(mut self, model: &str) -> Self {
        self.model = Some(model.to_owned());
        self
    }
}

struct Env {
    temp: TempDir,
    data_dir: PathBuf,
    mock: PathBuf,
}

impl Env {
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("create temp dir");
        let data_dir = temp.path().join("data");
        Self {
            temp,
            data_dir,
            mock: mock_agent(),
        }
    }

    fn with_store<T>(&self, operation: impl FnOnce(&mut Store) -> T) -> T {
        let mut store = Store::open(&self.data_dir).expect("open test store");
        operation(&mut store)
    }

    async fn start(self, agents: Vec<AgentSpec>) -> Daemon {
        let mut profiles = serde_json::Map::new();
        let mut agent_dirs = HashMap::new();
        for spec in agents {
            let scratch = self.temp.path().join(format!("agent-{}", spec.id));
            std::fs::create_dir_all(&scratch).expect("create mock agent dir");
            let mut profile = json!({
                "name": spec.name,
                "workspaceId": spec.workspace_id,
                "executable": self.mock.to_string_lossy().into_owned(),
                "args": [
                    spec.scenario,
                    scratch.to_string_lossy().into_owned()
                ],
                "cwd": scratch.to_string_lossy().into_owned()
            });
            if let Some(model) = spec.model {
                profile["model"] = json!(model);
            }
            profiles.insert(spec.id.clone(), profile);
            agent_dirs.insert(spec.id, scratch);
        }
        let config = json!({
            "dataDir": self.data_dir.to_string_lossy().into_owned(),
            "port": 0,
            "token": TOKEN,
            "agents": profiles
        });
        let config_path = self.temp.path().join("fovead.json");
        std::fs::write(&config_path, serde_json::to_vec(&config).unwrap())
            .expect("write fovead config");
        let (child, url) = spawn_fovead(&config_path).await;
        Daemon {
            child: Some(child),
            url,
            agent_dirs,
            config_path,
            _temp: self.temp,
        }
    }
}

async fn spawn_fovead(config_path: &Path) -> (Child, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_fovead"))
        .arg(config_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn fovead");
    let stderr = child.stderr.take().expect("fovead stderr piped");
    let mut lines = BufReader::new(stderr).lines();
    let url = timeout(Duration::from_secs(15), async {
        let mut seen = Vec::new();
        while let Some(line) = lines.next_line().await.expect("read fovead stderr") {
            seen.push(line.clone());
            if let Some((_, rest)) = line.split_once("Fovea listening on ") {
                return rest.trim().to_owned();
            }
        }
        panic!("fovead exited before listening:\n{}", seen.join("\n"));
    })
    .await
    .expect("timed out waiting for fovead to listen");
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    (child, url)
}

struct Daemon {
    child: Option<Child>,
    url: String,
    agent_dirs: HashMap<String, PathBuf>,
    config_path: PathBuf,
    _temp: TempDir,
}

impl Daemon {
    fn agent_dir(&self, id: &str) -> &Path {
        self.agent_dirs
            .get(id)
            .unwrap_or_else(|| panic!("unknown test agent {id}"))
    }

    fn prompt_texts(&self, agent_id: &str) -> Vec<String> {
        let path = self.agent_dir(agent_id).join("prompts.jsonl");
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        text.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter_map(|frame| {
                frame
                    .pointer("/params/prompt/0/text")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .collect()
    }

    async fn connect(&self) -> Client {
        Client::connect(&self.url, TOKEN).await
    }

    /// Kills the daemon process and starts a fresh one with the same data/config.
    async fn restart(mut self) -> Self {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        let (child, url) = spawn_fovead(&self.config_path).await;
        self.child = Some(child);
        self.url = url;
        self
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

struct Client {
    stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_id: u64,
    inbox: VecDeque<Value>,
}

impl Client {
    async fn connect(url: &str, token: &str) -> Self {
        let (mut stream, _) = timeout(Duration::from_secs(10), connect_async(url))
            .await
            .expect("timed out connecting to fovead")
            .expect("connect to fovead");
        stream
            .send(WsMessage::text(
                json!({"type":"auth","token":token,"protocolVersion":2,"capabilities":[]})
                    .to_string(),
            ))
            .await
            .expect("send auth");
        let mut client = Self {
            stream,
            next_id: 1,
            inbox: VecDeque::new(),
        };
        let ready = client.recv_raw().await;
        assert_eq!(
            ready,
            json!({"type":"ready","protocolVersion":2,"capabilities":[]})
        );
        client
    }

    async fn send(&mut self, frame: Value) {
        self.stream
            .send(WsMessage::text(frame.to_string()))
            .await
            .expect("send websocket frame");
    }

    async fn recv_raw(&mut self) -> Value {
        loop {
            let frame = timeout(Duration::from_secs(10), self.stream.next())
                .await
                .expect("timed out waiting for a fovead frame")
                .expect("fovead websocket closed unexpectedly")
                .expect("fovead websocket error");
            match frame {
                WsMessage::Text(text) => {
                    return serde_json::from_str(text.as_str()).expect("parse fovead frame");
                }
                WsMessage::Ping(_) | WsMessage::Pong(_) => continue,
                other => panic!("unexpected websocket frame: {other:?}"),
            }
        }
    }

    async fn next(&mut self) -> Value {
        if let Some(frame) = self.inbox.pop_front() {
            frame
        } else {
            self.recv_raw().await
        }
    }

    async fn rpc(&mut self, method: &str, params: Value) -> Value {
        let id = format!("rpc-{}", self.next_id);
        self.next_id += 1;
        self.send(json!({"type":"rpc","id":id,"method":method,"params":params}))
            .await;
        let mut deferred = VecDeque::new();
        loop {
            let frame = if let Some(frame) = self.inbox.pop_front() {
                frame
            } else {
                self.recv_raw().await
            };
            if frame.get("id").and_then(Value::as_str) == Some(id.as_str()) {
                match frame.get("type").and_then(Value::as_str) {
                    Some("result") => {
                        for frame in deferred.into_iter().rev() {
                            self.inbox.push_front(frame);
                        }
                        return frame["value"].clone();
                    }
                    Some("error") => panic!("rpc {method} failed: {frame}"),
                    _ => {}
                }
            }
            deferred.push_back(frame);
        }
    }

    async fn expect_silent(&mut self, wait: Duration) {
        if let Some(frame) = self.inbox.pop_front() {
            panic!("unexpected buffered frame while expecting silence: {frame}");
        }
        match timeout(wait, self.stream.next()).await {
            Err(_) => {}
            Ok(Some(Ok(WsMessage::Ping(_) | WsMessage::Pong(_)))) => {}
            Ok(other) => panic!("unexpected frame while expecting silence: {other:?}"),
        }
    }

    async fn close(mut self) {
        let _ = self.stream.close(None).await;
    }
}

fn prompt_frame(
    id: &str,
    workspace_id: &str,
    conversation_id: &str,
    agent_id: &str,
    text: &str,
) -> Value {
    json!({
        "type": "prompt",
        "id": id,
        "workspaceId": workspace_id,
        "conversationId": conversation_id,
        "agentId": agent_id,
        "text": text
    })
}

fn decision_frame(id: &str, request_id: &str, option_id: Option<&str>) -> Value {
    json!({
        "type": "permissionDecision",
        "id": id,
        "requestId": request_id,
        "optionId": option_id
    })
}

async fn collect_terminal(client: &mut Client) -> Vec<Value> {
    let mut events = Vec::new();
    loop {
        let frame = client.next().await;
        let terminal = frame.get("seq").is_some()
            && matches!(
                frame.get("type").and_then(Value::as_str),
                Some("done" | "error")
            );
        events.push(frame);
        if terminal {
            return events;
        }
    }
}

async fn expect_permission(client: &mut Client, run_id: &str) -> (String, Value) {
    let frame = client.next().await;
    assert_eq!(frame["type"], "permission", "unexpected frame: {frame}");
    assert_eq!(frame["id"], run_id);
    assert_eq!(frame["seq"], 1);
    let request_id = frame["requestId"]
        .as_str()
        .unwrap_or_else(|| panic!("permission frame missing requestId: {frame}"))
        .to_owned();
    (request_id, frame)
}

fn new_line(env: &Env, workspace_id: &str, title: &str) -> String {
    env.with_store(|store| store.create_line(workspace_id, title).unwrap().id)
}

#[tokio::test]
async fn agents_list_reports_model_defaults() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let temp = env.temp.path().to_path_buf();
    let daemon = env
        .start(vec![
            AgentSpec::new("plain", &workspace_id, "basic"),
            AgentSpec::new("full", &workspace_id, "basic").model("claude-opus-5-6"),
        ])
        .await;
    let mut client = daemon.connect().await;
    let agents = client.rpc("agents.list", json!({})).await;
    let agents = agents.as_array().expect("agents.list returns an array");
    let plain = agents
        .iter()
        .find(|agent| agent["id"] == "plain")
        .expect("plain agent listed");
    let plain_dir = temp.join("agent-plain");
    assert_eq!(plain["name"], "Agent plain");
    assert_eq!(plain["workspaceId"], workspace_id);
    assert_eq!(plain["model"], Value::Null);
    assert_eq!(
        plain["workspace"],
        json!({"name": "agent-plain", "path": plain_dir.to_string_lossy()})
    );
    assert!(plain["projectId"].as_str().unwrap().starts_with("project_"));
    assert!(
        plain["executable"]
            .as_str()
            .unwrap()
            .contains("fovea-acp-mock-agent")
    );
    assert_eq!(plain["args"][0], "basic");
    let full = agents
        .iter()
        .find(|agent| agent["id"] == "full")
        .expect("full agent listed");
    let full_dir = temp.join("agent-full");
    assert_eq!(full["name"], "Agent full");
    assert_eq!(full["workspaceId"], workspace_id);
    assert_eq!(full["model"], "claude-opus-5-6");
    assert_eq!(
        full["workspace"],
        json!({"name": "agent-full", "path": full_dir.to_string_lossy()})
    );
}

#[tokio::test]
async fn session_and_run_history_survive_daemon_restart() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation_id = new_line(&env, &workspace_id, "Restart chat");
    let temp = env.temp.path().to_path_buf();
    let daemon = env
        .start(vec![AgentSpec::new("resume", &workspace_id, "resume")])
        .await;
    let mut client = daemon.connect().await;
    client
        .send(prompt_frame(
            "p-restart-1",
            &workspace_id,
            &conversation_id,
            "resume",
            "hello before restart",
        ))
        .await;
    let events = collect_terminal(&mut client).await;
    assert!(
        events.iter().any(|event| event["type"] == "done"),
        "first run did not finish: {events:?}"
    );
    let runs = client
        .rpc(
            "runs.list",
            json!({"workspaceId": workspace_id, "conversationId": conversation_id}),
        )
        .await;
    let runs = runs["items"].as_array().unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["status"], "completed");
    assert_eq!(runs[0]["text"], "chunk-1chunk-2");
    assert!(runs[0]["assistantMessageId"].is_string());
    let loaded_path = temp.join("agent-resume").join("loaded");
    assert!(!loaded_path.exists(), "first start must create a session");

    drop(client);
    let daemon = daemon.restart().await;
    let mut client = daemon.connect().await;
    client
        .send(prompt_frame(
            "p-restart-2",
            &workspace_id,
            &conversation_id,
            "resume",
            "hello after restart",
        ))
        .await;
    let events = collect_terminal(&mut client).await;
    assert!(
        events.iter().any(|event| event["type"] == "done"),
        "second run did not finish: {events:?}"
    );
    let loaded = std::fs::read_to_string(&loaded_path).expect("session/load frame recorded");
    assert!(loaded.contains("\"method\":\"session/load\""));
    assert!(loaded.contains("\"sessionId\":\"mock-session\""));
    let runs = client
        .rpc(
            "runs.list",
            json!({"workspaceId": workspace_id, "conversationId": conversation_id}),
        )
        .await;
    assert_eq!(runs["items"].as_array().unwrap().len(), 2);

    client.close().await;
}

#[tokio::test]
async fn runs_persist_tool_calls_and_plans() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation_id = new_line(&env, &workspace_id, "Events chat");
    let daemon = env
        .start(vec![AgentSpec::new("events", &workspace_id, "events")])
        .await;
    let mut client = daemon.connect().await;
    client
        .send(prompt_frame(
            "p-events",
            &workspace_id,
            &conversation_id,
            "events",
            "run tools",
        ))
        .await;
    let events = collect_terminal(&mut client).await;
    assert!(
        events.iter().any(|event| event["type"] == "done"),
        "events run did not finish: {events:?}"
    );
    let runs = client
        .rpc(
            "runs.list",
            json!({"workspaceId": workspace_id, "conversationId": conversation_id}),
        )
        .await;
    let run = &runs["items"][0];
    assert_eq!(run["status"], "completed");
    assert_eq!(run["text"], "finished");
    let tools = run["tools"].as_array().unwrap();
    assert!(
        tools.iter().any(|tool| tool["callId"] == "call-1"
            && tool["title"] == "Run command"
            && tool["status"] == "completed"),
        "persisted tools: {tools:?}"
    );
    let plan = run["plan"].as_array().unwrap();
    assert_eq!(plan.len(), 2);
    assert_eq!(plan[0]["content"], "Inspect repo");
    client.close().await;
}

#[tokio::test]
async fn projects_agents_scope_and_worktrees_are_configured_through_rpc() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let temp = env.temp.path().to_path_buf();
    let mock = env.mock.clone();
    let project_dir = temp.join("demo-repo");
    std::fs::create_dir_all(&project_dir).unwrap();
    let git = |dir: &Path, args: &[&str]| {
        let output = StdCommand::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("run git");
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&project_dir, &["init", "-q"]);
    std::fs::write(project_dir.join("a.txt"), "hello\n").unwrap();
    git(&project_dir, &["add", "a.txt"]);
    git(
        &project_dir,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "init",
        ],
    );
    let daemon = env.start(vec![]).await;
    let mut client = daemon.connect().await;
    let project = client
        .rpc(
            "projects.create",
            json!({"workspaceId": workspace_id, "name": "Demo", "path": project_dir}),
        )
        .await;
    let project_id = project["id"].as_str().unwrap().to_owned();
    let scratch = temp.join("custom-agent");
    std::fs::create_dir_all(&scratch).unwrap();
    let agent = client
        .rpc(
            "agents.create",
            json!({
                "workspaceId": workspace_id,
                "name": "Custom Agent",
                "executable": mock,
                "args": ["model_config", scratch],
                "projectId": project_id,
                "model": "model-1",
            }),
        )
        .await;
    let agent_id = agent["id"].as_str().unwrap().to_owned();
    assert_eq!(agent["projectId"], project_id);
    assert_eq!(agent["workspace"]["name"], "Demo");

    let line = client
        .rpc(
            "conversations.create",
            json!({"workspaceId": workspace_id, "title": "Worktree work"}),
        )
        .await;
    let line_id = line["id"].as_str().unwrap().to_owned();
    let scope = client
        .rpc(
            "conversations.bindAgent",
            json!({
                "workspaceId": workspace_id,
                "conversationId": line_id,
                "agentId": agent_id,
                "model": "model-2",
            }),
        )
        .await;
    assert_eq!(scope["agentId"], agent_id);
    assert_eq!(scope["model"], "model-2");

    let bound = client
        .rpc(
            "conversations.bindProject",
            json!({
                "workspaceId": workspace_id,
                "conversationId": line_id,
                "projectId": project_id,
                "isolate": true
            }),
        )
        .await;
    let worktree = bound["worktreePath"].as_str().unwrap().to_owned();
    assert!(worktree.contains("worktrees"), "worktree path: {worktree}");
    assert_eq!(bound["worktreeBranch"], format!("fovea/{line_id}"));
    assert!(Path::new(&worktree).is_dir());
    let files = client
        .rpc(
            "workspace.files",
            json!({
                "workspaceId": workspace_id,
                "agentId": agent_id,
                "conversationId": line_id,
                "path": ""
            }),
        )
        .await;
    assert!(
        files["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["name"] == "a.txt"),
        "worktree files: {files}"
    );
    let git_status = client
        .rpc(
            "git.status",
            json!({
                "workspaceId": workspace_id,
                "agentId": agent_id,
                "conversationId": line_id
            }),
        )
        .await;
    assert_eq!(git_status["isGit"], true);
    assert!(
        git_status["branch"]
            .as_str()
            .unwrap_or_default()
            .starts_with("fovea/"),
        "branch in worktree: {git_status}"
    );

    let mut prompt = prompt_frame(
        "p-worktree",
        &workspace_id,
        &line_id,
        &agent_id,
        "run inside worktree",
    );
    prompt["workspaceGeneration"] = bound["workspaceGeneration"].clone();
    client.send(prompt).await;
    let events = collect_terminal(&mut client).await;
    assert!(
        events.iter().any(|event| event["type"] == "done"),
        "{events:?}"
    );
    let store = Store::open(temp.join("data")).unwrap();
    assert_eq!(
        store
            .agent_session(&workspace_id, &line_id, &agent_id, &worktree)
            .unwrap()
            .as_deref(),
        Some("mock-session")
    );
    let runs = store.list_runs(&workspace_id, &line_id).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].model.as_deref(), Some("model-2"));

    let old = Path::new(&worktree);
    std::fs::write(old.join("a.txt"), "edited").unwrap();
    std::fs::write(old.join("notes.txt"), "untracked").unwrap();
    let detached = client
        .rpc(
            "conversations.bindProject",
            json!({
                "workspaceId":workspace_id, "conversationId":line_id, "projectId":project_id, "isolate":false,
                "workspaceGeneration":bound["workspaceGeneration"]
            }),
        )
        .await;
    assert!(detached["worktreePath"].is_null());
    assert_eq!(
        std::fs::read_to_string(old.join("a.txt")).unwrap(),
        "edited"
    );
    assert_eq!(
        std::fs::read_to_string(old.join("notes.txt")).unwrap(),
        "untracked"
    );
    git(
        &project_dir,
        &[
            "show-ref",
            "--verify",
            &format!("refs/heads/fovea/{line_id}"),
        ],
    );
    assert_eq!(detached["model"], "model-2");
    assert!(
        detached["workspaceGeneration"].as_u64().unwrap()
            > bound["workspaceGeneration"].as_u64().unwrap()
    );
    client
        .send(
            json!({"type":"rpc","id":"stale","method":"workspace.create","params":{
                "workspaceId":workspace_id,"conversationId":line_id,"agentId":agent_id,
                "workspaceGeneration":bound["workspaceGeneration"], "path":"stale.txt"
            }}),
        )
        .await;
    let stale = client.next().await;
    assert_eq!(stale["id"], "stale");
    assert_eq!(stale["type"], "error");
    assert!(stale.to_string().contains("SCOPE_CHANGED"), "{stale}");
    assert!(!project_dir.join("stale.txt").exists());
    let selected = client
        .rpc(
            "conversations.bindProject",
            json!({
                "workspaceId":workspace_id, "conversationId":line_id, "projectId":project_id, "isolate":false,
                "worktreePath":worktree, "worktreeBranch":format!("fovea/{line_id}"),
                "workspaceGeneration":detached["workspaceGeneration"]
            }),
        )
        .await;
    assert_eq!(
        Path::new(selected["worktreePath"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        old.canonicalize().unwrap()
    );
    assert_eq!(selected["worktreeBranch"], format!("fovea/{line_id}"));
    assert_eq!(selected["model"], "model-2");
    let rebound = client
        .rpc(
            "conversations.bindProject",
            json!({
                "workspaceId":workspace_id, "conversationId":line_id,"projectId":project_id,"isolate":true,
                "workspaceGeneration":selected["workspaceGeneration"]
            }),
        )
        .await;
    assert_ne!(rebound["worktreePath"], worktree);
    assert!(Path::new(rebound["worktreePath"].as_str().unwrap()).is_dir());
    assert!(old.join("notes.txt").exists());
}

#[tokio::test]
async fn terminal_streams_output_in_the_configured_agent_workspace() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let daemon = env
        .start(vec![AgentSpec::new("shell", &workspace_id, "basic")])
        .await;
    let mut client = daemon.connect().await;
    let started = client
        .rpc(
            "terminal.start",
            json!({
                "workspaceId": workspace_id,
                "agentId": "shell",
                "terminalId": "term-e2e",
                "cols": 80,
                "rows": 24
            }),
        )
        .await;
    assert_eq!(started, json!({"id": "term-e2e"}));

    let command = if cfg!(windows) {
        "Write-Output fovea-terminal-e2e\r\n"
    } else {
        "echo fovea-terminal-e2e\n"
    };
    client
        .rpc(
            "terminal.write",
            json!({"workspaceId": workspace_id, "agentId": "shell", "id": "term-e2e", "data": command}),
        )
        .await;

    let mut text = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    while !text.contains("fovea-terminal-e2e") {
        let frame = timeout_at(deadline, client.next())
            .await
            .expect("timed out waiting for terminal output");
        if frame["type"] != "terminal" {
            continue;
        }
        let chunk = frame["data"].as_str().unwrap_or_default();
        text.push_str(chunk);
        if chunk.contains("\u{1b}[6n") {
            client
                .send(json!({
                    "type": "rpc",
                    "id": "rpc-cpr",
                    "method": "terminal.write",
                    "params": {
                        "workspaceId": workspace_id,
                        "agentId": "shell",
                        "id": "term-e2e",
                        "data": "\u{1b}[1;1R"
                    }
                }))
                .await;
        }
    }
    assert!(text.contains("fovea-terminal-e2e"), "output: {text:?}");

    let closed = client
        .rpc(
            "terminal.close",
            json!({"workspaceId": workspace_id, "agentId": "shell", "id": "term-e2e"}),
        )
        .await;
    assert_eq!(closed, json!({"closed": true}));

    client
        .send(json!({
            "type": "rpc",
            "id": "rpc-foreign-agent",
            "method": "terminal.start",
            "params": {
                "workspaceId": workspace_id,
                "agentId": "missing",
                "terminalId": "term-foreign",
                "cols": 80,
                "rows": 24
            }
        }))
        .await;
    loop {
        let frame = client.next().await;
        if frame["id"] == "rpc-foreign-agent" {
            assert_eq!(frame["type"], "error");
            break;
        }
    }
    client.close().await;
}

#[tokio::test]
async fn permission_requests_allow_deny_cancel_and_recovery() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation_id = new_line(&env, &workspace_id, "Permission chat");
    let daemon = env
        .start(vec![AgentSpec::new("ask", &workspace_id, "permission")])
        .await;
    let mut client = daemon.connect().await;

    // Allow once after an explicit decision.
    client
        .send(prompt_frame(
            "run-allow",
            &workspace_id,
            &conversation_id,
            "ask",
            "write a file",
        ))
        .await;
    let (request_id, permission) = expect_permission(&mut client, "run-allow").await;
    assert_eq!(permission["title"], "Write a file");
    assert_eq!(
        permission["options"],
        json!([
            {"optionId":"allow","name":"Allow","kind":"allow_once"},
            {"optionId":"reject","name":"Reject","kind":"reject_once"}
        ])
    );
    client.expect_silent(Duration::from_millis(150)).await;
    // Like the native client, send a transport frame id rather than the run
    // id: fovead routes the decision by requestId.
    client
        .send(decision_frame(
            "permission-frame-allow",
            &request_id,
            Some("allow"),
        ))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"run-allow","seq":2,"text":"permission:allowed"}),
            json!({"type":"done","id":"run-allow","seq":3}),
        ]
    );

    // A wrong request id is rejected as a control error addressed to the
    // frame id and leaves the prompt alive.
    client
        .send(prompt_frame(
            "run-deny",
            &workspace_id,
            &conversation_id,
            "ask",
            "write a file",
        ))
        .await;
    let (deny_request_id, _) = expect_permission(&mut client, "run-deny").await;
    client
        .send(decision_frame(
            "permission-frame-bogus",
            "bogus",
            Some("allow"),
        ))
        .await;
    let error = client.next().await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["id"], "permission-frame-bogus");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("no pending permission request"),
        "unexpected error: {error}"
    );
    assert!(error.get("seq").is_none(), "control errors have no seq");
    // null optionId answers cancelled/denied.
    client
        .send(decision_frame(
            "permission-frame-deny",
            &deny_request_id,
            None,
        ))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"run-deny","seq":2,"text":"permission:denied"}),
            json!({"type":"done","id":"run-deny","seq":3}),
        ]
    );

    // Selecting the reject option denies too.
    client
        .send(prompt_frame(
            "run-reject",
            &workspace_id,
            &conversation_id,
            "ask",
            "write a file",
        ))
        .await;
    let (reject_request_id, _) = expect_permission(&mut client, "run-reject").await;
    client
        .send(decision_frame(
            "run-reject",
            &reject_request_id,
            Some("reject"),
        ))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"run-reject","seq":2,"text":"permission:denied"}),
            json!({"type":"done","id":"run-reject","seq":3}),
        ]
    );

    // Cancelling while waiting for permission ends the run and keeps the session usable.
    client
        .send(prompt_frame(
            "run-cancel",
            &workspace_id,
            &conversation_id,
            "ask",
            "write a file",
        ))
        .await;
    let _ = expect_permission(&mut client, "run-cancel").await;
    client
        .send(json!({"type":"cancel","id":"run-cancel"}))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"error","id":"run-cancel","seq":2,"code":"RUN_CANCELLED","message":"cancelled"})
        ]
    );
    client.expect_silent(Duration::from_millis(100)).await;

    client
        .send(prompt_frame(
            "run-after",
            &workspace_id,
            &conversation_id,
            "ask",
            "write a file",
        ))
        .await;
    let (after_request_id, _) = expect_permission(&mut client, "run-after").await;
    client
        .send(decision_frame(
            "run-after",
            &after_request_id,
            Some("allow"),
        ))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"run-after","seq":2,"text":"permission:allowed"}),
            json!({"type":"done","id":"run-after","seq":3}),
        ]
    );
}

#[tokio::test]
async fn structured_tool_plan_events_and_resume_replay() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation_id = new_line(&env, &workspace_id, "Events chat");
    let daemon = env
        .start(vec![AgentSpec::new("events", &workspace_id, "events")])
        .await;
    let mut client = daemon.connect().await;
    client
        .send(prompt_frame(
            "run-events",
            &workspace_id,
            &conversation_id,
            "events",
            "do work",
        ))
        .await;
    let events = collect_terminal(&mut client).await;
    assert_eq!(
        events,
        vec![
            json!({
                "type":"tool","id":"run-events","seq":1,
                "callId":"call-1","title":"Run command","kind":"execute","status":"pending",
                "details":"{\"command\":\"echo hi\"}"
            }),
            json!({
                "type":"tool","id":"run-events","seq":2,
                "callId":"call-1","title":"Run command","kind":"execute","status":"completed",
                "details":"hi"
            }),
            json!({
                "type":"plan","id":"run-events","seq":3,
                "entries":[
                    {"content":"Inspect repo","priority":"high","status":"completed"},
                    {"content":"Edit file","priority":"medium","status":"in_progress"}
                ]
            }),
            json!({"type":"delta","id":"run-events","seq":4,"text":"finished"}),
            json!({"type":"done","id":"run-events","seq":5}),
        ]
    );

    // Reconnect and resume after the tool events: plan, delta and done replay.
    client.close().await;
    let mut resumed = daemon.connect().await;
    resumed
        .send(json!({"type":"resume","id":"run-events","after":2}))
        .await;
    let mut replayed = Vec::new();
    for _ in 0..3 {
        replayed.push(resumed.next().await);
    }
    assert_eq!(
        replayed,
        vec![events[2].clone(), events[3].clone(), events[4].clone()]
    );
    resumed.expect_silent(Duration::from_millis(100)).await;
}

#[tokio::test]
async fn permission_request_survives_disconnect_and_resume() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation_id = new_line(&env, &workspace_id, "Resume permission");
    let daemon = env
        .start(vec![AgentSpec::new("ask", &workspace_id, "permission")])
        .await;
    let mut first = daemon.connect().await;
    first
        .send(prompt_frame(
            "run-resume",
            &workspace_id,
            &conversation_id,
            "ask",
            "write",
        ))
        .await;
    let (request_id, permission) = expect_permission(&mut first, "run-resume").await;
    first.close().await;
    tokio::time::sleep(Duration::from_millis(80)).await;

    let mut second = daemon.connect().await;
    second
        .send(json!({"type":"resume","id":"run-resume","after":0}))
        .await;
    let replayed = second.next().await;
    assert_eq!(replayed, permission);
    second.expect_silent(Duration::from_millis(100)).await;

    second
        .send(decision_frame("run-resume", &request_id, Some("allow")))
        .await;
    assert_eq!(
        collect_terminal(&mut second).await,
        vec![
            json!({"type":"delta","id":"run-resume","seq":2,"text":"permission:allowed"}),
            json!({"type":"done","id":"run-resume","seq":3}),
        ]
    );
}

#[tokio::test]
async fn selected_context_is_injected_into_agent_prompt_only() {
    let env = Env::new();
    let (workspace_id, child_id, root_id) = env.with_store(|store| {
        let home = store.default_home().unwrap();
        let parent = store.create_line(&home.id, "Parent").unwrap();
        store
            .add_message(&home.id, &parent.id, MessageRole::User, "UNSELECTED_SECRET")
            .unwrap();
        let first = store
            .add_message(&home.id, &parent.id, MessageRole::User, "CTX_FIRST")
            .unwrap();
        store
            .add_message(
                &home.id,
                &parent.id,
                MessageRole::Assistant,
                "UNSELECTED_MIDDLE",
            )
            .unwrap();
        let second = store
            .add_message(&home.id, &parent.id, MessageRole::Assistant, "CTX_SECOND")
            .unwrap();
        // Selection order is deliberate and differs from the parent's seq order.
        let child = store
            .fork_line(
                &home.id,
                &parent.id,
                "Child",
                &[second.id.clone(), first.id.clone()],
            )
            .unwrap();
        let root = store.create_line(&home.id, "Root").unwrap();
        (home.id, child.id, root.id)
    });
    let daemon = env
        .start(vec![AgentSpec::new("basic", &workspace_id, "basic")])
        .await;
    let mut client = daemon.connect().await;

    client
        .send(prompt_frame(
            "root-run",
            &workspace_id,
            &root_id,
            "basic",
            "ROOT_ORIGINAL",
        ))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"root-run","seq":1,"text":"chunk-1"}),
            json!({"type":"delta","id":"root-run","seq":2,"text":"chunk-2"}),
            json!({"type":"done","id":"root-run","seq":3}),
        ]
    );
    let prompts = daemon.prompt_texts("basic");
    assert_eq!(prompts.last().map(String::as_str), Some("ROOT_ORIGINAL"));

    client
        .send(prompt_frame(
            "child-run",
            &workspace_id,
            &child_id,
            "basic",
            "CHILD_ORIGINAL",
        ))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"child-run","seq":1,"text":"chunk-1"}),
            json!({"type":"delta","id":"child-run","seq":2,"text":"chunk-2"}),
            json!({"type":"done","id":"child-run","seq":3}),
        ]
    );
    let prompts = daemon.prompt_texts("basic");
    let expected_agent_text = "\
[Selected context]
assistant: CTX_SECOND

user: CTX_FIRST

[User message]
CHILD_ORIGINAL";
    assert_eq!(
        prompts.last().map(String::as_str),
        Some(expected_agent_text)
    );
    assert!(!expected_agent_text.contains("UNSELECTED"));

    // The stored user message stays original; only the agent text has the prefix.
    let messages = client
        .rpc(
            "messages.list",
            json!({"workspaceId":workspace_id,"conversationId":child_id}),
        )
        .await;
    let messages = messages["items"].as_array().unwrap();
    let texts: Vec<&str> = messages
        .iter()
        .map(|message| message["text"].as_str().unwrap())
        .collect();
    assert!(
        texts.contains(&"CHILD_ORIGINAL"),
        "stored messages: {texts:?}"
    );
    assert!(
        !texts.iter().any(|text| text.contains("[Selected context]")),
        "selected context prefix leaked into storage: {texts:?}"
    );
    assert!(!texts.contains(&"UNSELECTED_SECRET"));
    assert!(!texts.contains(&"UNSELECTED_MIDDLE"));
    // messages.list reports selected context first, in selection order, then the branch.
    assert_eq!(texts[0], "CTX_SECOND");
    assert_eq!(texts[1], "CTX_FIRST");
    assert_eq!(texts[2], "CHILD_ORIGINAL");
    assert_eq!(texts[3], "chunk-1chunk-2");
}

#[tokio::test]
async fn multiple_agents_run_concurrently_and_busy_or_duplicate_ids_are_rejected() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conv1 = new_line(&env, &workspace_id, "Conversation one");
    let conv2 = new_line(&env, &workspace_id, "Conversation two");
    let daemon = env
        .start(vec![
            AgentSpec::new("hold", &workspace_id, "long"),
            AgentSpec::new("basic", &workspace_id, "basic"),
        ])
        .await;
    // Concurrent writable tasks require a real Git checkout to isolate into.
    let shared = daemon.agent_dir("hold").to_path_buf();
    let git = |args: &[&str]| {
        let output = StdCommand::new("git")
            .arg("-C")
            .arg(&shared)
            .args(args)
            .output()
            .expect("run git");
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Fovea Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    std::fs::write(shared.join("README.md"), "initial\n").unwrap();
    git(&["add", "README.md"]);
    git(&["commit", "-q", "-m", "initial"]);
    let mut client = daemon.connect().await;

    // Two agents on different conversations both hold their first prompt open.
    client
        .send(prompt_frame(
            "hold-a",
            &workspace_id,
            &conv1,
            "hold",
            "hold",
        ))
        .await;
    client.expect_silent(Duration::from_millis(150)).await;
    client
        .send(prompt_frame(
            "hold-b",
            &workspace_id,
            &conv2,
            "hold",
            "hold",
        ))
        .await;
    client.expect_silent(Duration::from_millis(150)).await;

    // The second independent task was moved into its own registered worktree.
    let second_scope = timeout(Duration::from_secs(8), async {
        loop {
            let lines = client
                .rpc("conversations.list", json!({"workspaceId":workspace_id}))
                .await;
            let task = lines
                .as_array()
                .unwrap()
                .iter()
                .find(|line| line["id"] == conv2)
                .unwrap();
            if task["worktreePath"].is_string() {
                break task.clone();
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("isolated scope was not published");
    let isolated = PathBuf::from(second_scope["worktreePath"].as_str().unwrap());
    assert_ne!(
        isolated.canonicalize().unwrap(),
        shared.canonicalize().unwrap()
    );
    assert!(isolated.join(".git").is_file());

    // A different agent on the first conversation is not blocked by the held runs.
    client
        .send(prompt_frame("quick", &workspace_id, &conv1, "basic", "hi"))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"quick","seq":1,"text":"chunk-1"}),
            json!({"type":"delta","id":"quick","seq":2,"text":"chunk-2"}),
            json!({"type":"done","id":"quick","seq":3}),
        ]
    );

    // The same (home, conversation, agent) is busy.
    client
        .send(prompt_frame(
            "hold-busy",
            &workspace_id,
            &conv1,
            "hold",
            "second",
        ))
        .await;
    let busy = client.next().await;
    assert_eq!(busy["type"], "error");
    assert_eq!(busy["id"], "hold-busy");
    assert!(
        busy["message"].as_str().unwrap().contains("busy"),
        "unexpected busy error: {busy}"
    );
    assert!(busy.get("seq").is_none());

    // A duplicate run id is rejected even on an idle key.
    let mut duplicate_prompt = prompt_frame("hold-a", &workspace_id, &conv2, "basic", "duplicate");
    duplicate_prompt["workspaceGeneration"] = second_scope["workspaceGeneration"].clone();
    client.send(duplicate_prompt).await;
    let duplicate = client.next().await;
    assert_eq!(duplicate["type"], "error");
    assert_eq!(duplicate["id"], "hold-a");
    assert!(
        duplicate["message"]
            .as_str()
            .unwrap()
            .contains("already exists"),
        "unexpected duplicate error: {duplicate}"
    );
    assert!(duplicate.get("seq").is_none());

    // Cancelling one held run does not affect the other.
    client.send(json!({"type":"cancel","id":"hold-a"})).await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"error","id":"hold-a","seq":1,"code":"RUN_CANCELLED","message":"cancelled"})
        ]
    );
    client.expect_silent(Duration::from_millis(100)).await;

    // The cancelled session can run another prompt; this mock replies to the
    // second prompt with chunk-2 right away.
    client
        .send(prompt_frame(
            "hold-a2",
            &workspace_id,
            &conv1,
            "hold",
            "again",
        ))
        .await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"delta","id":"hold-a2","seq":1,"text":"chunk-2"}),
            json!({"type":"done","id":"hold-a2","seq":2}),
        ]
    );

    client.send(json!({"type":"cancel","id":"hold-b"})).await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"error","id":"hold-b","seq":1,"code":"RUN_CANCELLED","message":"cancelled"})
        ]
    );
}

#[tokio::test]
async fn rejected_prompts_do_not_persist_phantom_user_messages() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation = new_line(&env, &workspace_id, "Conversation");
    let daemon = env
        .start(vec![AgentSpec::new("hold", &workspace_id, "long")])
        .await;
    let mut client = daemon.connect().await;

    client
        .send(prompt_frame(
            "held",
            &workspace_id,
            &conversation,
            "hold",
            "first prompt",
        ))
        .await;
    client.expect_silent(Duration::from_millis(150)).await;

    // Both busy and duplicate-id rejections happen before the prompt is accepted.
    client
        .send(prompt_frame(
            "busy-run",
            &workspace_id,
            &conversation,
            "hold",
            "BUSY_REJECTED",
        ))
        .await;
    let busy = client.next().await;
    assert_eq!(busy["type"], "error");
    assert!(
        busy["message"].as_str().unwrap().contains("busy"),
        "unexpected busy error: {busy}"
    );
    client
        .send(prompt_frame(
            "held",
            &workspace_id,
            &conversation,
            "hold",
            "DUPLICATE_REJECTED",
        ))
        .await;
    let duplicate = client.next().await;
    assert_eq!(duplicate["type"], "error");
    assert!(
        duplicate["message"]
            .as_str()
            .unwrap()
            .contains("already exists"),
        "unexpected duplicate error: {duplicate}"
    );

    let messages = client
        .rpc(
            "messages.list",
            json!({"workspaceId":workspace_id,"conversationId":conversation}),
        )
        .await;
    let texts: Vec<&str> = messages["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["text"].as_str().unwrap())
        .collect();
    assert_eq!(texts, vec!["first prompt"]);

    client.send(json!({"type":"cancel","id":"held"})).await;
    assert_eq!(
        collect_terminal(&mut client).await,
        vec![
            json!({"type":"error","id":"held","seq":1,"code":"RUN_CANCELLED","message":"cancelled"})
        ]
    );
}

#[tokio::test]
async fn prompt_applies_model_config_and_mode_before_running() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation_id = new_line(&env, &workspace_id, "Tuned chat");
    let daemon = env
        .start(vec![AgentSpec::new("tuned", &workspace_id, "model_config")])
        .await;
    let mut client = daemon.connect().await;
    let catalog = client
        .rpc(
            "agents.models",
            json!({"workspaceId":workspace_id,"agentId":"tuned","conversationId":conversation_id}),
        )
        .await;
    assert!(
        catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["value"] == "model-2")
    );
    assert!(daemon.prompt_texts("tuned").is_empty());
    let history = client
        .rpc(
            "runs.list",
            json!({"workspaceId":workspace_id,"conversationId":conversation_id}),
        )
        .await;
    assert_eq!(history["items"], json!([]));
    let mut frame = prompt_frame(
        "run-tuned",
        &workspace_id,
        &conversation_id,
        "tuned",
        "hello",
    );
    frame["model"] = json!("model-2");
    frame["config"] = json!([{"id":"thought_level","value":"high"}]);
    frame["mode"] = json!("plan");
    client.send(frame).await;
    let events = collect_terminal(&mut client).await;
    let configs: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "config")
        .collect();
    assert_eq!(configs.len(), 2, "events: {events:?}");
    assert_eq!(configs[0]["current"], "model-1");
    assert_eq!(configs[0]["mode"], "default");
    assert_eq!(configs[1]["current"], "model-2");
    assert_eq!(configs[1]["configs"][0]["id"], "thought_level");
    assert_eq!(configs[1]["configs"][0]["current"], "high");
    assert_eq!(configs[1]["mode"], "plan");
    assert!(
        events
            .iter()
            .any(|event| event["type"] == "delta" && event["text"] == "model-2")
    );
    assert_eq!(events.last().unwrap()["type"], "done");
}

#[tokio::test]
async fn reset_session_clears_stored_acp_session_and_next_prompt_starts_fresh() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation_id = new_line(&env, &workspace_id, "Reset chat");
    let daemon = env
        .start(vec![AgentSpec::new("fresh", &workspace_id, "basic")])
        .await;
    let mut client = daemon.connect().await;
    client
        .send(prompt_frame(
            "run-before-reset",
            &workspace_id,
            &conversation_id,
            "fresh",
            "first",
        ))
        .await;
    let events = collect_terminal(&mut client).await;
    assert_eq!(events.last().unwrap()["type"], "done");

    let data_dir = daemon.config_path.parent().unwrap().join("data");
    let cwd = daemon.agent_dir("fresh").to_string_lossy().into_owned();
    {
        let store = Store::open(&data_dir).expect("open store to inspect session id");
        assert_eq!(
            store
                .agent_session(&workspace_id, &conversation_id, "fresh", &cwd)
                .unwrap()
                .as_deref(),
            Some("mock-session")
        );
    }

    let result = client
        .rpc(
            "conversations.resetSession",
            json!({
                "workspaceId": workspace_id,
                "conversationId": conversation_id,
                "agentId": "fresh"
            }),
        )
        .await;
    assert_eq!(result, json!({"cleared": 1}));
    {
        let store = Store::open(&data_dir).expect("open store after reset");
        assert_eq!(
            store
                .agent_session(&workspace_id, &conversation_id, "fresh", &cwd)
                .unwrap(),
            None
        );
    }

    client
        .send(prompt_frame(
            "run-after-reset",
            &workspace_id,
            &conversation_id,
            "fresh",
            "second",
        ))
        .await;
    let events = collect_terminal(&mut client).await;
    assert_eq!(events.last().unwrap()["type"], "done");
    assert_eq!(daemon.prompt_texts("fresh"), vec!["first", "second"]);
}

#[tokio::test]
async fn durable_queue_runs_after_the_client_disconnects_and_pauses_on_scope_drift() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation = new_line(&env, &workspace_id, "Queue without client");
    let daemon = env
        .start(vec![AgentSpec::new("basic", &workspace_id, "basic")])
        .await;
    let mut client = daemon.connect().await;
    let queued = client
        .rpc(
            "queue.enqueue",
            json!({
                "id": "queued-follow-up",
                "workspaceId": workspace_id,
                "conversationId": conversation,
                "agentId": "basic",
                "text": "run while detached",
                "workspaceGeneration": 0
            }),
        )
        .await;
    assert_eq!(queued["id"], "queued-follow-up");
    // Enqueue is durable; no client prompt or completion is needed to start it.
    drop(client);
    timeout(Duration::from_secs(5), async {
        loop {
            if daemon
                .prompt_texts("basic")
                .iter()
                .any(|text| text == "run while detached")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("daemon-owned queued prompt did not execute after client departure");
    let mut client = daemon.connect().await;
    timeout(Duration::from_secs(3), async {
        loop {
            let remaining = client
                .rpc("queue.list", json!({"workspaceId": workspace_id}))
                .await;
            if remaining["items"] == json!([]) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("completed queued prompt was not removed from durable queue");
    let drift = client
        .rpc(
            "queue.enqueue",
            json!({
                "id": "drifted-queued",
                "workspaceId": workspace_id,
                "conversationId": conversation,
                "agentId": "basic",
                "text": "must pause",
                "workspaceGeneration": 99
            }),
        )
        .await;
    assert_eq!(drift["id"], "drifted-queued");
    timeout(Duration::from_secs(3), async {
        loop {
            let listed = client
                .rpc("queue.list", json!({"workspaceId": workspace_id}))
                .await;
            if listed["items"][0]["paused"] == true {
                assert!(
                    listed["items"][0]["reason"]
                        .as_str()
                        .unwrap_or_default()
                        .contains("workspaceGeneration")
                );
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("drifted queued prompt was not paused");
    assert!(
        !daemon
            .prompt_texts("basic")
            .iter()
            .any(|text| text == "must pause")
    );
}

#[tokio::test]
async fn horizon_rpc_persists_and_direct_prompt_clears_it() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation = new_line(&env, &workspace_id, "Horizon chat");
    let daemon = env
        .start(vec![AgentSpec::new("basic", &workspace_id, "basic")])
        .await;
    let mut client = daemon.connect().await;
    let horizon = client
        .rpc(
            "attention.horizon.set",
            json!({
                "workspaceId": workspace_id,
                "returnAt": "2099-01-01T00:00:00Z",
                "reserveSeconds": 180,
                "intent": "先看发布清单"
            }),
        )
        .await;
    assert_eq!(horizon["workspaceId"], workspace_id);
    assert_eq!(horizon["returnAt"], "2099-01-01T00:00:00.000Z");
    assert_eq!(horizon["reserveSeconds"], 180);
    assert_eq!(horizon["intent"], "先看发布清单");
    let listed = client
        .rpc("attention.list", json!({"workspaceId": workspace_id}))
        .await;
    assert_eq!(listed["horizon"], horizon);
    drop(client);

    let daemon = daemon.restart().await;
    let mut client = daemon.connect().await;
    let listed = client
        .rpc("attention.list", json!({"workspaceId": workspace_id}))
        .await;
    assert_eq!(listed["horizon"]["intent"], "先看发布清单");

    client
        .send(prompt_frame(
            "p-clear",
            &workspace_id,
            &conversation,
            "basic",
            "early return",
        ))
        .await;
    let events = collect_terminal(&mut client).await;
    assert_eq!(events.last().unwrap()["type"], "done");
    assert_eq!(daemon.prompt_texts("basic"), vec!["early return"]);
    let listed = client
        .rpc("attention.list", json!({"workspaceId": workspace_id}))
        .await;
    assert!(listed["horizon"].is_null());
    let cleared = client
        .rpc(
            "attention.horizon.clear",
            json!({"workspaceId": workspace_id}),
        )
        .await;
    assert_eq!(cleared["cleared"], false);
}

#[tokio::test]
async fn queued_prompt_started_inside_horizon_carries_time_context() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation = new_line(&env, &workspace_id, "Queued horizon");
    let daemon = env
        .start(vec![AgentSpec::new("queue", &workspace_id, "basic")])
        .await;
    let mut client = daemon.connect().await;
    client
        .rpc(
            "attention.horizon.set",
            json!({
                "workspaceId": workspace_id,
                "returnAt": "2099-01-01T00:00:00Z",
                "reserveSeconds": 180
            }),
        )
        .await;
    let queued = client
        .rpc(
            "queue.enqueue",
            json!({
                "id": "queued-horizon",
                "workspaceId": workspace_id,
                "conversationId": conversation,
                "agentId": "queue",
                "text": "queued inside horizon",
                "workspaceGeneration": 0
            }),
        )
        .await;
    assert_eq!(queued["id"], "queued-horizon");
    timeout(Duration::from_secs(5), async {
        loop {
            if daemon
                .prompt_texts("queue")
                .iter()
                .any(|text| text.contains("queued inside horizon"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("queued prompt did not start inside horizon");
    let texts = daemon.prompt_texts("queue");
    assert_eq!(texts.len(), 1);
    assert!(
        texts[0].contains("[Attention horizon]"),
        "prompt: {}",
        texts[0]
    );
    assert!(
        texts[0].contains("The person returns at"),
        "prompt: {}",
        texts[0]
    );
    assert!(
        texts[0].contains("queued inside horizon"),
        "prompt: {}",
        texts[0]
    );
    let listed = client
        .rpc("attention.list", json!({"workspaceId": workspace_id}))
        .await;
    assert_eq!(listed["horizon"]["intent"], Value::Null);
}

#[tokio::test]
async fn horizon_wrap_pauses_queued_prompts_without_killing_active_runs() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation = new_line(&env, &workspace_id, "Wrap gate");
    let daemon = env
        .start(vec![AgentSpec::new("long", &workspace_id, "long")])
        .await;
    let mut client = daemon.connect().await;
    client
        .send(prompt_frame(
            "active-run",
            &workspace_id,
            &conversation,
            "long",
            "hold the run",
        ))
        .await;
    timeout(Duration::from_secs(5), async {
        loop {
            if daemon
                .prompt_texts("long")
                .iter()
                .any(|text| text == "hold the run")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("active prompt did not start");
    client
        .rpc(
            "queue.enqueue",
            json!({
                "id": "wrapped-queued",
                "workspaceId": workspace_id,
                "conversationId": conversation,
                "agentId": "long",
                "text": "must stay paused",
                "workspaceGeneration": 0
            }),
        )
        .await;
    let horizon = client
        .rpc(
            "attention.horizon.set",
            json!({
                "workspaceId": workspace_id,
                "returnAt": "2000-01-01T00:00:00Z",
                "reserveSeconds": 0
            }),
        )
        .await;
    assert_eq!(horizon["returnAt"], "2000-01-01T00:00:00.000Z");
    timeout(Duration::from_secs(5), async {
        loop {
            let listed = client
                .rpc("queue.list", json!({"workspaceId": workspace_id}))
                .await;
            if listed["items"][0]["paused"] == true {
                assert_eq!(listed["items"][0]["reason"], "horizon-wrap");
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("queued prompt was not paused at wrapAt");
    let active = client
        .rpc(
            "runs.active",
            json!({"workspaceId": workspace_id, "conversationId": conversation}),
        )
        .await;
    assert!(
        active
            .as_array()
            .unwrap()
            .iter()
            .any(|run| run["id"] == "active-run"),
        "active run was killed or dropped: {active}"
    );
    assert_eq!(daemon.prompt_texts("long"), vec!["hold the run"]);

    let cleared = client
        .rpc(
            "attention.horizon.clear",
            json!({"workspaceId": workspace_id}),
        )
        .await;
    assert_eq!(cleared["cleared"], true);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(daemon.prompt_texts("long"), vec!["hold the run"]);

    client
        .send(json!({"type":"cancel","id":"active-run"}))
        .await;
    let events = collect_terminal(&mut client).await;
    assert_eq!(events.last().unwrap()["type"], "error");
    tokio::time::sleep(Duration::from_millis(400)).await;
    let listed = client
        .rpc("queue.list", json!({"workspaceId": workspace_id}))
        .await;
    assert_eq!(listed["items"][0]["paused"], true);
    assert_eq!(daemon.prompt_texts("long"), vec!["hold the run"]);

    client
        .rpc(
            "queue.resume",
            json!({
                "id": "wrapped-queued",
                "workspaceId": workspace_id,
                "conversationId": conversation,
                "agentId": "long",
                "text": "must stay paused",
                "workspaceGeneration": 0
            }),
        )
        .await;
    timeout(Duration::from_secs(5), async {
        loop {
            if daemon
                .prompt_texts("long")
                .iter()
                .any(|text| text == "must stay paused")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("manually resumed prompt did not start");
}

#[tokio::test]
async fn horizon_wrap_aligns_after_restart_by_wall_clock() {
    let env = Env::new();
    let workspace_id = env.with_store(|store| store.default_home().unwrap().id);
    let conversation = new_line(&env, &workspace_id, "Restart wrap");
    let daemon = env
        .start(vec![AgentSpec::new("basic", &workspace_id, "basic")])
        .await;
    let mut client = daemon.connect().await;
    client
        .rpc(
            "attention.horizon.set",
            json!({
                "workspaceId": workspace_id,
                "returnAt": "2000-01-01T00:00:00Z",
                "reserveSeconds": 0
            }),
        )
        .await;
    drop(client);

    let daemon = daemon.restart().await;
    let mut client = daemon.connect().await;
    let listed = client
        .rpc("attention.list", json!({"workspaceId": workspace_id}))
        .await;
    assert_eq!(listed["horizon"]["returnAt"], "2000-01-01T00:00:00.000Z");
    let queued = client
        .rpc(
            "queue.enqueue",
            json!({
                "id": "after-restart",
                "workspaceId": workspace_id,
                "conversationId": conversation,
                "agentId": "basic",
                "text": "should pause after restart",
                "workspaceGeneration": 0
            }),
        )
        .await;
    assert_eq!(queued["id"], "after-restart");
    timeout(Duration::from_secs(5), async {
        loop {
            let listed = client
                .rpc("queue.list", json!({"workspaceId": workspace_id}))
                .await;
            if listed["items"][0]["paused"] == true {
                assert_eq!(listed["items"][0]["reason"], "horizon-wrap");
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("wall-clock wrap was not applied after restart");
    assert!(daemon.prompt_texts("basic").is_empty());
}
