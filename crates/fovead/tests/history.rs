//! Real-daemon regressions for bounded history paging and batched conversation scopes.

use std::path::PathBuf;
use std::time::Duration;

use fovea_store::{ConversationScope, MessageRole, RunStatus, Store};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct Daemon {
    child: Child,
    url: String,
    _temp: TempDir,
}

impl Daemon {
    async fn start(temp: TempDir, data_dir: PathBuf) -> Self {
        let config = json!({
            "dataDir": data_dir.to_string_lossy().into_owned(),
            "port": 0,
            "token": TOKEN,
        });
        let config_path = temp.path().join("fovead.json");
        std::fs::write(&config_path, serde_json::to_vec(&config).unwrap()).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_fovead"))
            .arg(&config_path)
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
        .expect("timed out waiting for fovead");
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        Self {
            child,
            url,
            _temp: temp,
        }
    }

    async fn stop(mut self) {
        let _ = self.child.kill().await;
    }
}

struct RpcClient {
    stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_id: usize,
    max_frame_bytes: usize,
}

impl RpcClient {
    async fn connect(url: &str) -> Self {
        let (mut stream, _) = connect_async(url).await.expect("connect websocket");
        stream
            .send(WsMessage::text(
                json!({"type": "auth", "token": TOKEN, "protocolVersion": 2, "capabilities": []})
                    .to_string(),
            ))
            .await
            .expect("send auth");
        let mut client = Self {
            stream,
            next_id: 1,
            max_frame_bytes: 0,
        };
        let ready = client.recv().await;
        assert_eq!(
            ready,
            json!({"type": "ready", "protocolVersion": 2, "capabilities": []})
        );
        client
    }

    async fn recv(&mut self) -> Value {
        loop {
            let frame = timeout(Duration::from_secs(20), self.stream.next())
                .await
                .expect("timed out waiting for fovead frame")
                .expect("fovead websocket closed unexpectedly")
                .expect("fovead websocket error");
            match frame {
                WsMessage::Text(text) => {
                    let raw = text.as_str();
                    self.max_frame_bytes = self.max_frame_bytes.max(raw.len());
                    return serde_json::from_str(raw).expect("parse fovead frame");
                }
                WsMessage::Ping(_) | WsMessage::Pong(_) => continue,
                other => panic!("unexpected websocket frame: {other:?}"),
            }
        }
    }

    async fn rpc(&mut self, method: &str, params: Value) -> Value {
        let id = format!("rpc-{}", self.next_id);
        self.next_id += 1;
        self.stream
            .send(WsMessage::text(
                json!({"type": "rpc", "id": id, "method": method, "params": params}).to_string(),
            ))
            .await
            .expect("send rpc");
        loop {
            let frame = self.recv().await;
            if frame.get("id").and_then(Value::as_str) == Some(id.as_str()) {
                match frame.get("type").and_then(Value::as_str) {
                    Some("result") => return frame["value"].clone(),
                    Some("error") => panic!("rpc {method} failed: {frame}"),
                    _ => {}
                }
            }
        }
    }
}

async fn fetch_message_text(
    client: &mut RpcClient,
    workspace_id: &str,
    conversation_id: &str,
    message_id: &str,
) -> String {
    let mut offset = 0u64;
    let mut text = String::new();
    for _ in 0..1000 {
        let chunk = client
            .rpc(
                "messages.content",
                json!({
                    "workspaceId": workspace_id,
                    "conversationId": conversation_id,
                    "messageId": message_id,
                    "offset": offset,
                }),
            )
            .await;
        assert_eq!(chunk["id"], message_id);
        text.push_str(chunk["text"].as_str().expect("chunk text"));
        match chunk["nextOffset"].as_u64() {
            Some(next) => {
                assert!(next > offset, "chunk cursor must advance");
                offset = next;
            }
            None => return text,
        }
    }
    panic!("message content chunk loop exceeded");
}

async fn fetch_run_json(
    client: &mut RpcClient,
    workspace_id: &str,
    conversation_id: &str,
    run_id: &str,
) -> Value {
    let mut offset = 0u64;
    let mut serialized = String::new();
    for _ in 0..1000 {
        let chunk = client
            .rpc(
                "runs.content",
                json!({
                    "workspaceId": workspace_id,
                    "conversationId": conversation_id,
                    "runId": run_id,
                    "offset": offset,
                }),
            )
            .await;
        assert_eq!(chunk["runId"], run_id);
        serialized.push_str(chunk["text"].as_str().expect("chunk text"));
        match chunk["nextOffset"].as_u64() {
            Some(next) => {
                assert!(next > offset, "chunk cursor must advance");
                offset = next;
            }
            None => return serde_json::from_str(&serialized).expect("run JSON"),
        }
    }
    panic!("run content chunk loop exceeded");
}

#[tokio::test]
async fn long_message_history_pages_under_frame_limit_without_disconnecting() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let (workspace_id, conversation_id) = {
        let store = Store::open(&data_dir).unwrap();
        let home = store.default_home().unwrap();
        let line = store.create_line(&home.id, "Long history").unwrap();
        for index in 0..16usize {
            let content = format!("{index:02}:{}", "x".repeat(64 * 1024));
            let role = if index % 2 == 0 {
                MessageRole::User
            } else {
                MessageRole::Assistant
            };
            store
                .add_message(&home.id, &line.id, role, &content)
                .unwrap();
        }
        (home.id, line.id)
    };

    let daemon = Daemon::start(temp, data_dir).await;
    let mut client = RpcClient::connect(&daemon.url).await;
    let mut pages: Vec<Vec<Value>> = Vec::new();
    let mut before: Option<String> = None;
    loop {
        let mut params = json!({
            "workspaceId": workspace_id,
            "conversationId": conversation_id,
        });
        if let Some(cursor) = &before {
            params["before"] = json!(cursor);
        }
        let page = client.rpc("messages.list", params).await;
        let items = page["items"].as_array().expect("page items").clone();
        assert!(items.len() <= 50, "page exceeded count budget");
        pages.push(items);
        if page["hasMore"] == json!(false) {
            assert!(page["before"].is_null());
            break;
        }
        let cursor = page["before"].as_str().expect("hasMore requires a cursor");
        before = Some(cursor.to_owned());
        assert!(pages.len() < 20, "pagination did not converge");
    }
    assert!(
        pages.len() > 1,
        "16 x 64 KiB messages must span multiple bounded pages"
    );
    let mut texts = Vec::new();
    for page in pages.into_iter().rev() {
        for item in page {
            texts.push(item["text"].as_str().expect("message text").to_owned());
        }
    }
    assert_eq!(texts.len(), 16);
    for (index, text) in texts.iter().enumerate() {
        assert!(text.starts_with(&format!("{index:02}:")), "out of order");
        assert_eq!(text.chars().count(), 3 + 64 * 1024);
    }
    assert!(
        client.max_frame_bytes < 1024 * 1024,
        "received frame of {} bytes",
        client.max_frame_bytes
    );
    let homes = client.rpc("session.workspace", json!({})).await;
    assert_eq!(homes["id"], workspace_id);
    daemon.stop().await;
}

#[tokio::test]
async fn oversized_single_message_is_referenced_and_reassembled_in_chunks() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let original = "汉".repeat(400_000);
    let (workspace_id, conversation_id, message_id) = {
        let store = Store::open(&data_dir).unwrap();
        let home = store.default_home().unwrap();
        let line = store.create_line(&home.id, "Huge message").unwrap();
        let message = store
            .add_message(&home.id, &line.id, MessageRole::User, &original)
            .unwrap();
        (home.id, line.id, message.id)
    };

    let daemon = Daemon::start(temp, data_dir).await;
    let mut client = RpcClient::connect(&daemon.url).await;
    let page = client
        .rpc(
            "messages.list",
            json!({"workspaceId": workspace_id, "conversationId": conversation_id}),
        )
        .await;
    let item = &page["items"][0];
    assert_eq!(item["id"], message_id);
    assert_eq!(item["truncated"], true);
    assert_eq!(item["text"], "");
    assert_eq!(item["contentRef"]["kind"], "message");
    assert_eq!(
        item["contentRef"]["totalChars"].as_u64().unwrap(),
        original.chars().count() as u64
    );
    assert!(
        client.max_frame_bytes < 64 * 1024,
        "reference page should stay small, got {} bytes",
        client.max_frame_bytes
    );

    let reassembled =
        fetch_message_text(&mut client, &workspace_id, &conversation_id, &message_id).await;
    assert_eq!(reassembled, original);
    assert!(client.max_frame_bytes < 1024 * 1024);
    daemon.stop().await;
}

#[tokio::test]
async fn run_history_pages_and_oversized_runs_round_trip() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let big_text = "语".repeat(120_000);
    let big_details = "d".repeat(240_000);
    let (workspace_id, conversation_id) = {
        let store = Store::open(&data_dir).unwrap();
        let home = store.default_home().unwrap();
        let line = store.create_line(&home.id, "Runs").unwrap();
        for index in 0..4usize {
            let run_id = format!("run-{index}");
            let text = if index == 2 {
                big_text.clone()
            } else {
                format!("reply-{index}")
            };
            let tools = if index == 2 {
                json!([{
                    "callId": "big-call",
                    "title": "Big output",
                    "kind": "execute",
                    "status": "completed",
                    "details": big_details.clone(),
                }])
                .to_string()
            } else {
                "[]".to_owned()
            };
            let plan = if index == 2 {
                Some(json!([{"content": "Inspect", "status": "completed"}]).to_string())
            } else {
                None
            };
            store
                .create_run(
                    &home.id,
                    &run_id,
                    &line.id,
                    &format!("user-{index}"),
                    "agent-1",
                    Some("model-1"),
                )
                .unwrap();
            store
                .update_run(
                    &home.id,
                    &run_id,
                    RunStatus::Completed,
                    None,
                    &text,
                    &tools,
                    plan.as_deref(),
                    None,
                )
                .unwrap();
        }
        (home.id, line.id)
    };

    let daemon = Daemon::start(temp, data_dir).await;
    let mut client = RpcClient::connect(&daemon.url).await;
    let newest = client
        .rpc(
            "runs.list",
            json!({
                "workspaceId": workspace_id,
                "conversationId": conversation_id,
                "limit": 2,
            }),
        )
        .await;
    assert_eq!(newest["hasMore"], true);
    let newest_items = newest["items"].as_array().unwrap().clone();
    assert_eq!(newest_items.len(), 2);
    let cursor = newest["before"]
        .as_str()
        .expect("run page cursor")
        .to_owned();
    let older = client
        .rpc(
            "runs.list",
            json!({
                "workspaceId": workspace_id,
                "conversationId": conversation_id,
                "limit": 2,
                "before": cursor,
            }),
        )
        .await;
    assert_eq!(older["hasMore"], false);
    assert!(older["before"].is_null());
    let older_items = older["items"].as_array().unwrap().clone();
    assert_eq!(older_items.len(), 2);
    let mut combined = older_items;
    combined.extend(newest_items);
    let ids: Vec<&str> = combined
        .iter()
        .map(|run| run["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["run-0", "run-1", "run-2", "run-3"]);

    let big = &combined[2];
    assert_eq!(big["id"], "run-2");
    assert_eq!(big["truncated"], true);
    assert_eq!(big["contentRef"]["kind"], "run");
    assert_eq!(big["text"], "");
    assert_eq!(big["tools"], json!([]));
    let full = fetch_run_json(&mut client, &workspace_id, &conversation_id, "run-2").await;
    assert_eq!(full["id"], "run-2");
    assert_eq!(full["status"], "completed");
    assert_eq!(full["text"].as_str().unwrap().chars().count(), 120_000);
    assert_eq!(full["tools"][0]["details"].as_str().unwrap(), big_details);
    assert_eq!(full["plan"][0]["content"], "Inspect");
    assert!(client.max_frame_bytes < 1024 * 1024);
    daemon.stop().await;
}

#[tokio::test]
async fn conversations_list_batches_scopes_and_reports_workspace_generation() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let (workspace_id, bound_id, generation) = {
        let store = Store::open(&data_dir).unwrap();
        let home = store.default_home().unwrap();
        let project = store
            .create_project(&home.id, "Demo", project_dir.to_str().unwrap())
            .unwrap();
        let bound = store.create_line(&home.id, "Bound").unwrap();
        let saved = store
            .set_scope(
                &home.id,
                &ConversationScope {
                    line_id: bound.id.clone(),
                    project_id: Some(project.id.clone()),
                    workspace_generation: 0,
                    ..ConversationScope::default()
                },
            )
            .unwrap();
        assert!(saved.workspace_generation > 0);
        for index in 0..300 {
            store
                .create_line(&home.id, &format!("Line {index}"))
                .unwrap();
        }
        (home.id, bound.id, saved.workspace_generation)
    };

    let daemon = Daemon::start(temp, data_dir).await;
    let mut client = RpcClient::connect(&daemon.url).await;
    let listed = client
        .rpc("conversations.list", json!({"workspaceId": workspace_id}))
        .await;
    let lines = listed.as_array().expect("conversation array");
    assert_eq!(lines.len(), 301);
    let bound = lines
        .iter()
        .find(|line| line["id"] == bound_id)
        .expect("bound line");
    assert_eq!(
        bound["workspaceGeneration"].as_u64().unwrap(),
        u64::from(generation)
    );
    let unbound = lines
        .iter()
        .find(|line| line["id"] != bound_id)
        .expect("unbound line");
    assert_eq!(unbound["workspaceGeneration"].as_u64().unwrap(), 0);
    daemon.stop().await;
}
