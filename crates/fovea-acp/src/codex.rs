//! Codex app-server v2 uses newline-delimited JSON without the JSON-RPC version field.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::Command as ProcessCommand;
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until, timeout};

use crate::{AgentMode, Command, Event, ModelChoice, PermissionOption, PlanEntry, SessionNotice};

const MAX_FRAME: usize = 8 * 1024 * 1024;
const MAX_APPROVALS: usize = 64;
const CANCEL_GRACE: Duration = Duration::from_secs(5);
const READ_ONLY_MODE: &str = "read-only";
const FULL_ACCESS_MODE: &str = "full-access";

fn codex_modes() -> Vec<AgentMode> {
    vec![
        AgentMode {
            id: READ_ONLY_MODE.into(),
            name: "Read only".into(),
            description: "Inspect files without making changes".into(),
        },
        AgentMode {
            id: FULL_ACCESS_MODE.into(),
            name: "Full access".into(),
            description: "Run tools and change files without asking".into(),
        },
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CodexAccess {
    ReadOnly,
    FullAccess,
}

fn codex_access(mode: &str) -> Result<CodexAccess> {
    match mode {
        READ_ONLY_MODE => Ok(CodexAccess::ReadOnly),
        FULL_ACCESS_MODE => Ok(CodexAccess::FullAccess),
        other => bail!("unsupported Codex mode: {other}"),
    }
}

pub(super) fn matches(executable: &Path, args: &[String]) -> bool {
    args == ["app-server"]
        && executable
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("codex") || s.eq_ignore_ascii_case("codex.exe"))
}

pub(super) async fn run(
    executable: PathBuf,
    cwd: PathBuf,
    resume: Option<String>,
    notice: Option<SessionNotice>,
    commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
    inspect: bool,
) -> Result<()> {
    ensure!(
        cwd.is_absolute() && cwd.is_dir(),
        "invalid Codex working directory"
    );
    let cwd = cwd.to_str().context("Codex cwd is not UTF-8")?;
    let mut child = ProcessCommand::new(executable)
        .arg("app-server")
        .current_dir(cwd)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("failed to start Codex app-server")?;
    let mut reader = BufReader::new(child.stdout.take().context("missing Codex stdout")?);
    let mut writer = child.stdin.take().context("missing Codex stdin")?;
    let result = if inspect {
        let catalog = initialize(&mut reader, &mut writer, cwd, None, true).await?;
        events
            .send(Event::Config {
                id: "catalog".into(),
                current: catalog.model,
                models: catalog.models,
                configs: vec![],
                mode: Some(READ_ONLY_MODE.into()),
                modes: codex_modes(),
            })
            .await?;
        drop(writer);
        Ok(())
    } else {
        session(reader, writer, cwd, resume, notice, commands, events).await
    };
    match timeout(Duration::from_secs(2), child.wait()).await {
        Ok(status) => {
            status.context("failed to reap Codex app-server")?;
        }
        Err(_) => timeout(CANCEL_GRACE, child.kill())
            .await
            .context("Codex shutdown timed out")??,
    }
    result
}

// Keep partial bytes across select! cancellation when a command wins the race.
async fn read(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    buf: &mut Vec<u8>,
) -> Result<Value> {
    let remaining = MAX_FRAME - buf.len();
    let n = reader.take(remaining as u64).read_until(b'\n', buf).await?;
    ensure!(n != 0, "Codex closed stdout");
    ensure!(buf.ends_with(b"\n"), "oversized or incomplete Codex frame");
    let value = serde_json::from_slice(buf).context("invalid Codex frame")?;
    buf.clear();
    Ok(value)
}

async fn send(writer: &mut (impl AsyncWrite + Unpin), msg: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&msg)?;
    ensure!(bytes.len() < MAX_FRAME, "Codex request too large");
    bytes.push(b'\n');
    timeout(Duration::from_secs(5), writer.write_all(&bytes))
        .await
        .context("Codex write timed out")??;
    Ok(())
}

fn unsupported(msg: &Value) -> Value {
    json!({"id":msg["id"],"error":{"code":-32601,"message":"Unsupported client request"}})
}

fn diagnostic(error: &Value) -> String {
    error["message"]
        .as_str()
        .unwrap_or("Codex request failed")
        .chars()
        .take(2048)
        .collect()
}

struct Thread {
    id: String,
    model: Option<String>,
    models: Vec<ModelChoice>,
    mode: String,
}

async fn initialize(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
    cwd: &str,
    resume: Option<String>,
    inspect: bool,
) -> Result<Thread> {
    let mut params = json!({"cwd":cwd,"approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":"read-only"});
    let method = if let Some(id) = resume {
        params["threadId"] = Value::String(id);
        params["excludeTurns"] = json!(true);
        "thread/resume"
    } else {
        "thread/start"
    };
    let mut buf = Vec::new();
    let mut thread = None;
    let mut cursors = HashSet::new();
    let mut seen = HashSet::new();
    let mut requests = std::collections::VecDeque::from([
        (
            1,
            "initialize",
            json!({"clientInfo":{"name":"fovea","version":env!("CARGO_PKG_VERSION")}}),
        ),
        (2, method, params),
        (3, "model/list", json!({"limit":100})),
    ]);
    while let Some((id, method, params)) = requests.pop_front() {
        if inspect && id == 2 {
            continue;
        }
        send(writer, json!({"id":id,"method":method,"params":params})).await?;
        let reply = loop {
            let msg = read(reader, &mut buf).await?;
            if msg.get("method").is_some() {
                if msg.get("id").is_some() {
                    send(writer, unsupported(&msg)).await?;
                }
            } else if msg["id"] == id {
                break msg;
            }
        };
        if let Some(error) = reply.get("error") {
            bail!("Codex {method}: {}", diagnostic(error));
        }
        let result = &reply["result"];
        match id {
            1 => send(writer, json!({"method":"initialized","params":{}})).await?,
            2 => {
                thread = Some(Thread {
                    id: result["thread"]["id"]
                        .as_str()
                        .context("missing Codex thread id")?
                        .to_owned(),
                    model: result["model"].as_str().map(str::to_owned),
                    models: Vec::new(),
                    mode: READ_ONLY_MODE.into(),
                })
            }
            _ => {
                if inspect && thread.is_none() {
                    thread = Some(Thread {
                        id: String::new(),
                        model: None,
                        models: Vec::new(),
                        mode: READ_ONLY_MODE.into(),
                    });
                }
                let catalog = thread.as_mut().context("missing Codex thread")?;
                for item in result["data"].as_array().context("missing Codex models")? {
                    let value = item["model"]
                        .as_str()
                        .or_else(|| item["id"].as_str())
                        .context("missing Codex model id")?;
                    if inspect && item["isDefault"] == true {
                        catalog.model = Some(value.to_owned());
                    }
                    if seen.insert(value.to_owned()) {
                        catalog.models.push(ModelChoice {
                            value: value.to_owned(),
                            name: item["displayName"].as_str().unwrap_or(value).to_owned(),
                        });
                    }
                }
                if let Some(cursor) = result["nextCursor"].as_str().filter(|s| !s.is_empty()) {
                    ensure!(
                        cursors.len() < 64 && cursors.insert(cursor.to_owned()),
                        "invalid Codex model pagination"
                    );
                    requests.push_back((
                        id + 1,
                        "model/list",
                        json!({"cursor":cursor,"limit":100}),
                    ));
                } else {
                    return thread.context("missing Codex catalog");
                }
            }
        }
    }
    unreachable!("model/list is the last handshake request")
}

fn codex_approval_paths(value: &Value) -> Vec<String> {
    let mut paths = Vec::new();
    fn walk(value: &Value, paths: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                for (key, item) in map {
                    if matches!(key.as_str(), "path" | "filePath" | "file_path" | "cwd")
                        && let Some(path) = item.as_str()
                    {
                        paths.push(path.to_owned());
                    } else {
                        walk(item, paths);
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    walk(item, paths);
                }
            }
            _ => {}
        }
    }
    walk(value, &mut paths);
    paths
}

struct Turn {
    id: String,
    rpc: u64,
    native: Option<String>,
    full_access: bool,
    read_only_roots: Vec<PathBuf>,
    pending: HashMap<String, Value>,
    streamed: HashSet<String>,
    cancelled: bool,
    deadline: Instant,
}

impl Turn {
    fn interrupt(&self, thread: &str) -> Value {
        json!({"id":self.rpc+1,"method":"turn/interrupt","params":{"threadId":thread,"turnId":self.native}})
    }

    fn accepts(&self, thread: &str, params: &Value) -> bool {
        params["threadId"] == thread
            && self.native.as_deref().is_some_and(|id| {
                params["turnId"]
                    .as_str()
                    .or_else(|| params["turn"]["id"].as_str())
                    == Some(id)
            })
    }

    fn update(&mut self, method: &str, p: &Value) -> Option<Event> {
        let id = self.id.clone();
        let item = &p["item"];
        match method {
            "item/agentMessage/delta" => {
                let text = p["delta"].as_str()?.to_owned();
                self.streamed.insert(p["itemId"].as_str()?.to_owned());
                Some(Event::Delta { id, text })
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                Some(Event::Thought {
                    id,
                    text: p["delta"].as_str()?.to_owned(),
                })
            }
            "turn/plan/updated" => Some(Event::Plan {
                id,
                entries: p["plan"]
                    .as_array()?
                    .iter()
                    .filter_map(|e| {
                        Some(PlanEntry {
                            content: e["step"].as_str()?.to_owned(),
                            priority: "medium".into(),
                            status: match e["status"].as_str()? {
                                "inProgress" => "in_progress",
                                status => status,
                            }
                            .into(),
                        })
                    })
                    .collect(),
            }),
            "item/started" | "item/completed" => {
                let call_id = item["id"].as_str()?.to_owned();
                let kind = item["type"].as_str()?;
                let title = match kind {
                    "agentMessage"
                        if method == "item/completed" && !self.streamed.remove(&call_id) =>
                    {
                        return Some(Event::Delta {
                            id,
                            text: item["text"].as_str()?.to_owned(),
                        });
                    }
                    "commandExecution" => item["command"].as_str()?,
                    "fileChange" => "File changes",
                    "mcpToolCall" | "dynamicToolCall" => item["tool"].as_str()?,
                    "webSearch" => item["query"].as_str().unwrap_or("Web search"),
                    "collabAgentToolCall" => item["tool"].as_str().unwrap_or("Agent"),
                    _ => return None,
                };
                let status = match item["status"].as_str() {
                    Some("failed" | "declined") => "failed",
                    _ if method == "item/started" => "in_progress",
                    _ => "completed",
                };
                let details = [
                    "aggregatedOutput",
                    "changes",
                    "error",
                    "result",
                    "arguments",
                ]
                .iter()
                .map(|key| &item[*key])
                .find(|v| !v.is_null())
                .map(bounded);
                Some(Event::Tool {
                    id,
                    call_id,
                    title: title.chars().take(512).collect(),
                    kind: Some(kind.into()),
                    status: Some(status.into()),
                    details,
                })
            }
            "error" if p["willRetry"] == false => Some(Event::Error {
                id,
                message: diagnostic(&p["error"]),
            }),
            "turn/completed" => Some(match p["turn"]["status"].as_str() {
                Some("completed") => Event::Done { id },
                Some("interrupted") => Event::Error {
                    id,
                    message: "cancelled".into(),
                },
                _ => Event::Error {
                    id,
                    message: diagnostic(&p["turn"]["error"]),
                },
            }),
            _ => None,
        }
    }
}

fn bounded(value: &Value) -> String {
    match value.as_str() {
        Some(s) => s.chars().take(2048).collect(),
        None => value.to_string().chars().take(2048).collect(),
    }
}

fn decision(id: &Value, option: Option<&str>) -> Value {
    let decision = match option {
        Some("accept") => "accept",
        Some("decline") => "decline",
        _ => "cancel",
    };
    json!({"id":id,"result":{"decision":decision}})
}

async fn session(
    mut reader: BufReader<impl AsyncRead + Unpin>,
    mut writer: impl AsyncWrite + Unpin,
    cwd: &str,
    resume: Option<String>,
    notice: Option<SessionNotice>,
    mut commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
) -> Result<()> {
    let mut thread = timeout(
        Duration::from_secs(30),
        initialize(&mut reader, &mut writer, cwd, resume, false),
    )
    .await
    .context("Codex initialization timed out")??;
    if let Some(notice) = notice {
        notice(thread.id.clone());
    }
    let mut buf = Vec::new();
    let mut rpc = 4;
    let mut seq = 0_u64;
    let mut active: Option<Turn> = None;
    loop {
        let deadline = active.as_ref().map(|t| t.deadline);
        enum Input {
            Command(Command),
            Frame(Value),
            Deadline,
        }
        let input = tokio::select! {
            _ = events.closed() => return Ok(()),
            _ = async { if let Some(at) = deadline { sleep_until(at).await } }, if deadline.is_some() => Input::Deadline,
            cmd = commands.recv() => match cmd { Some(cmd) => Input::Command(cmd), None => return Ok(()) },
            msg = read(&mut reader,&mut buf) => Input::Frame(msg?),
        };
        match input {
            Input::Deadline => {
                let turn = active.take().context("missing active Codex turn")?;
                let message = if turn.cancelled {
                    "cancelled"
                } else {
                    "Codex prompt timed out"
                };
                events
                    .send(Event::Error {
                        id: turn.id,
                        message: message.into(),
                    })
                    .await?;
                bail!("Codex turn did not finish before deadline");
            }
            Input::Command(Command::Prompt {
                id,
                text,
                model,
                configs,
                mode,
                read_only_roots,
            }) => {
                if active.is_some() {
                    events
                        .send(Event::Error {
                            id,
                            message: "busy".into(),
                        })
                        .await?;
                    continue;
                }
                if !configs.is_empty() {
                    events
                        .send(Event::Error {
                            id,
                            message: "Codex does not support ACP configs".into(),
                        })
                        .await?;
                    continue;
                }
                let access = match mode.as_deref() {
                    Some(requested) => match codex_access(requested) {
                        Ok(access) => access,
                        Err(error) => {
                            events
                                .send(Event::Error {
                                    id,
                                    message: error.to_string(),
                                })
                                .await?;
                            continue;
                        }
                    },
                    None => CodexAccess::ReadOnly,
                };
                thread.mode = match access {
                    CodexAccess::ReadOnly => READ_ONLY_MODE,
                    CodexAccess::FullAccess => FULL_ACCESS_MODE,
                }
                .into();
                let (policy, sandbox) = match access {
                    CodexAccess::ReadOnly => ("on-request", "readOnly"),
                    CodexAccess::FullAccess if read_only_roots.is_empty() => {
                        ("never", "dangerFullAccess")
                    }
                    // Keep approval round-trips when references are protected so
                    // the bridge can decline writes outside the writable scope.
                    CodexAccess::FullAccess => ("on-request", "dangerFullAccess"),
                };
                let model = model.or_else(|| thread.model.clone());
                let params = json!({"threadId":thread.id,"input":[{"type":"text","text":text,"text_elements":[]}],
                        "model":model,"approvalPolicy":policy,"approvalsReviewer":"user","sandboxPolicy":{"type":sandbox}});
                send(
                    &mut writer,
                    json!({"id":rpc,"method":"turn/start","params":params}),
                )
                .await?;
                thread.model = model;
                events
                    .send(Event::Config {
                        id: id.clone(),
                        current: thread.model.clone(),
                        models: thread.models.clone(),
                        configs: vec![],
                        mode: Some(thread.mode.clone()),
                        modes: codex_modes(),
                    })
                    .await?;
                active = Some(Turn {
                    id,
                    rpc,
                    native: None,
                    full_access: access == CodexAccess::FullAccess,
                    read_only_roots,
                    pending: HashMap::new(),
                    streamed: HashSet::new(),
                    cancelled: false,
                    deadline: Instant::now() + Duration::from_secs(300),
                });
                rpc += 2;
            }
            Input::Command(Command::Cancel { id }) => {
                if let Some(t) = active.as_mut().filter(|t| t.id == id && !t.cancelled) {
                    t.cancelled = true;
                    t.deadline = Instant::now() + CANCEL_GRACE;
                    for (_, request) in t.pending.drain() {
                        send(&mut writer, decision(&request, None)).await?;
                    }
                    if t.native.is_some() {
                        send(&mut writer, t.interrupt(&thread.id)).await?;
                    }
                }
            }
            Input::Command(Command::PermissionDecision {
                request_id,
                option_id,
            }) => {
                if let Some(request) = active.as_mut().and_then(|t| t.pending.remove(&request_id)) {
                    send(&mut writer, decision(&request, option_id.as_deref())).await?;
                }
            }
            Input::Frame(msg) => {
                let p = &msg["params"];
                let method = msg["method"].as_str();
                if let (Some(method), Some(request)) = (method, msg.get("id")) {
                    let kind = match method {
                        "item/commandExecution/requestApproval" => "execute",
                        "item/fileChange/requestApproval" => "edit",
                        _ => {
                            send(&mut writer, unsupported(&msg)).await?;
                            continue;
                        }
                    };
                    let Some(t) = active
                        .as_mut()
                        .filter(|t| !t.cancelled && t.accepts(&thread.id, p))
                    else {
                        send(&mut writer, decision(request, None)).await?;
                        continue;
                    };
                    let approval_paths = codex_approval_paths(p);
                    if crate::targets_read_only(
                        std::path::Path::new(cwd),
                        &t.read_only_roots,
                        approval_paths,
                        p,
                    ) {
                        send(&mut writer, decision(request, Some("decline"))).await?;
                        continue;
                    }
                    if t.full_access {
                        send(&mut writer, decision(request, Some("accept"))).await?;
                        continue;
                    }
                    ensure!(
                        t.pending.len() < MAX_APPROVALS,
                        "too many Codex approval requests"
                    );
                    seq += 1;
                    let request_id = format!("{}:perm-{seq}", t.id);
                    t.pending.insert(request_id.clone(), request.clone());
                    let title = p["command"].as_str().unwrap_or(if kind == "edit" {
                        "Apply file changes"
                    } else {
                        "Run command"
                    });
                    let options = [
                        ("accept", "Allow once", "allow_once"),
                        ("decline", "Reject", "reject_once"),
                    ]
                    .into_iter()
                    .map(|(option_id, name, kind)| PermissionOption {
                        option_id: option_id.into(),
                        name: name.into(),
                        kind: kind.into(),
                    })
                    .collect();
                    events
                        .send(Event::PermissionRequest {
                            id: t.id.clone(),
                            request_id,
                            title: title.chars().take(512).collect(),
                            kind: Some(kind.into()),
                            details: Some(bounded(p)),
                            diffs: vec![],
                            locations: vec![],
                            options,
                        })
                        .await?;
                    continue;
                }
                let Some(t) = active.as_mut() else {
                    continue;
                };
                let event = if method.is_none() && msg["id"] == t.rpc {
                    if let Some(error) = msg.get("error") {
                        Some(Event::Error {
                            id: t.id.clone(),
                            message: diagnostic(error),
                        })
                    } else {
                        t.native = Some(
                            msg["result"]["turn"]["id"]
                                .as_str()
                                .context("missing Codex turn id")?
                                .to_owned(),
                        );
                        if t.cancelled {
                            send(&mut writer, t.interrupt(&thread.id)).await?;
                        }
                        None
                    }
                } else if let Some(method) = method.filter(|_| t.accepts(&thread.id, p)) {
                    t.update(method, p)
                } else {
                    None
                };
                if let Some(mut event) = event {
                    if matches!(event, Event::Error { .. } | Event::Done { .. }) {
                        if t.cancelled {
                            event = Event::Error {
                                id: t.id.clone(),
                                message: "cancelled".into(),
                            };
                        }
                        active = None;
                    } else if t.cancelled {
                        continue;
                    }
                    events.send(event).await?;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_requires_native_command() {
        let args = ["app-server".to_owned()];
        assert!(matches(Path::new("bin/Codex.EXE"), &args));
        assert!(matches(Path::new("codex"), &args));
        assert!(!matches(Path::new("codex-acp"), &args));
        assert!(!matches(Path::new("codex"), &[]));
    }

    #[tokio::test]
    async fn rejects_unterminated_frames() {
        let mut buf = vec![b' '; MAX_FRAME - 1];
        let mut reader = &b"{}\n"[..];
        assert!(read(&mut reader, &mut buf).await.is_err());
        assert_eq!(buf.len(), MAX_FRAME);
    }

    #[tokio::test]
    async fn resumes_streams_routes_approvals_and_interrupts() -> Result<()> {
        let (client, server) = tokio::io::duplex(4096);
        let (rx, tx) = tokio::io::split(client);
        let (input, output) = mpsc::channel(8);
        let (events, mut received) = mpsc::channel(8);
        let task = tokio::spawn(async move {
            session(
                BufReader::new(rx),
                tx,
                "/workspace",
                Some("thread".into()),
                None,
                output,
                events,
            )
            .await
        });
        let (reader, mut writer) = tokio::io::split(server);
        let mut reader = BufReader::new(reader);
        let mut buf = Vec::new();
        timeout(Duration::from_secs(5),async {
            for (method,result) in [
                ("initialize",json!({})),
                ("initialized",Value::Null),
                ("thread/resume",json!({"thread":{"id":"thread"},"model":"auto"})),
                ("model/list",json!({"data":[{"model":"selected","displayName":"Selected"}]})),
            ] {
                let msg = read(&mut reader,&mut buf).await?;
                assert_eq!(msg["method"],method);
                if method == "thread/resume" { assert_eq!(msg["params"]["threadId"],"thread"); }
                if !result.is_null() { send(&mut writer,json!({"id":msg["id"],"result":result})).await?; }
            }
            for (id,requested_mode) in [
                ("one",None),
                ("two",Some("full-access")),
                ("three",Some("read-only")),
                ("four",Some("full-access")),
            ] {
                let full_access = requested_mode == Some("full-access");
                input.send(Command::Prompt{id:id.into(),text:"hello".into(),model:Some("selected".into()),mode:requested_mode.map(str::to_owned),configs:vec![],read_only_roots:vec![]}).await?;
                let msg = read(&mut reader,&mut buf).await?;
                assert_eq!(msg["method"],"turn/start");
                assert_eq!(msg["params"]["model"],"selected");
                assert_eq!(msg["params"]["approvalPolicy"],if full_access {"never"} else {"on-request"});
                assert_eq!(msg["params"]["sandboxPolicy"]["type"],if full_access {"dangerFullAccess"} else {"readOnly"});
                let Some(Event::Config{models,modes,mode,..}) = received.recv().await else { bail!("expected config"); };
                assert_eq!(models[0].name,"Selected");
                assert_eq!(modes.len(),2);
                assert_eq!(mode.as_deref(),Some(if full_access {"full-access"} else {"read-only"}));
                send(&mut writer,json!({"id":msg["id"],"result":{"turn":{"id":id}}})).await?;
                send(&mut writer,json!({"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":id,"itemId":"m","delta":"ok"}})).await?;
                send(&mut writer,json!({"method":"item/completed","params":{"threadId":"thread","turnId":id,"item":{"type":"agentMessage","id":"m","text":"ok"}}})).await?;
                assert!(matches!(received.recv().await,Some(Event::Delta{text,..}) if text=="ok"));
                send(&mut writer,json!({"id":"approval","method":"item/commandExecution/requestApproval","params":{"threadId":"thread","turnId":id,"command":"pwd"}})).await?;
                if !full_access {
                    let Some(Event::PermissionRequest{request_id,..}) = received.recv().await else { bail!("expected approval"); };
                    input.send(Command::PermissionDecision{request_id,option_id:Some("decline".into())}).await?;
                    assert_eq!(read(&mut reader,&mut buf).await?["result"]["decision"],"decline");
                } else {
                    assert_eq!(read(&mut reader,&mut buf).await?["result"]["decision"],"accept");
                    input.send(Command::Cancel{id:id.into()}).await?;
                    let interrupt = read(&mut reader,&mut buf).await?;
                    assert_eq!(interrupt["method"],"turn/interrupt");
                    assert_eq!(interrupt["params"]["turnId"],id);
                }
                send(&mut writer,json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":id,"status":"completed"}}})).await?;
                let terminal = if !full_access { Event::Done{id:id.into()} } else { Event::Error{id:id.into(),message:"cancelled".into()} };
                assert_eq!(received.recv().await,Some(terminal));
            }
            drop(input);
            task.await?
        }).await?
    }
}
