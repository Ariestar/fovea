use std::time::Duration;

use fovea_store::Store;
use fovead::{rpc::call, server::router, wire::Request};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc, time::timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[test]
fn branch_carries_only_selected_messages_and_cannot_cross_homes() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let mut rpc = |method, params| call(&mut store, method, params);
    let home = rpc("session.workspace", json!({})).unwrap()["id"].clone();
    let line = rpc(
        "conversations.create",
        json!({"workspaceId":home,"title":"原始想法"}),
    )
    .unwrap();
    let add = |text| json!({"workspaceId":home,"conversationId":line["id"],"text":text});
    rpc("messages.add", add("无关记录")).unwrap();
    let selected = rpc("messages.add", add("只带走这个")).unwrap();
    let child = rpc(
        "conversations.create",
        json!({"workspaceId":home,"title":"新方向","parentId":line["id"],"messageIds":[selected["id"]]}),
    )
    .unwrap();
    let messages = rpc(
        "messages.list",
        json!({"workspaceId":home,"conversationId":child["id"]}),
    )
    .unwrap();
    assert_eq!(messages["items"].as_array().unwrap().len(), 1);
    assert_eq!(messages["items"][0]["text"], "只带走这个");
    assert!(rpc("homes.create", json!({"name":"Work"})).is_err());
    let other = json!({"id":"unknown"});
    assert!(
        rpc(
            "messages.list",
            json!({"workspaceId":other["id"],"conversationId":child["id"]})
        )
        .is_err()
    );
}

#[tokio::test]
async fn native_client_must_authenticate_before_rpc() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let (tx, mut rx) = mpsc::channel(2);
    let token = "t".repeat(64);
    let app = router(token.clone(), tx);
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let request = Message::text(
        json!({"type":"rpc","id":"r1","method":"session.workspace","params":{}}).to_string(),
    );
    timeout(Duration::from_secs(5), async {
        let (mut bad, _) = connect_async(&url).await.unwrap();
        bad.send(request.clone()).await.unwrap();
        assert!(!matches!(bad.next().await, Some(Ok(Message::Text(_)))));
        assert!(rx.try_recv().is_err());
        let (mut client, _) = connect_async(&url).await.unwrap();
        client
            .send(Message::text(
                json!({"type":"auth","token":token,"protocolVersion":2,"capabilities":[]})
                    .to_string(),
            ))
            .await
            .unwrap();
        let ready = client.next().await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&ready.into_data()).unwrap(),
            json!({"type":"ready","protocolVersion":2,"capabilities":[]})
        );
        client.send(request).await.unwrap();
        let incoming = rx.recv().await.unwrap();
        assert!(matches!(incoming.request,Request::Rpc{id,..} if id=="r1"));
    })
    .await
    .unwrap();
    server.abort();
}

#[test]
fn project_probe_reports_missing_directories_without_mutating_config() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path().join("data")).unwrap();
    let home = store.default_home().unwrap().id;
    let project_dir = dir.path().join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let project = call(
        &mut store,
        "projects.create",
        json!({"workspaceId": home, "name": "Demo", "path": project_dir.to_string_lossy()}),
    )
    .unwrap();
    let ok = call(
        &mut store,
        "projects.probe",
        json!({"workspaceId": home, "projectId": project["id"]}),
    )
    .unwrap();
    assert_eq!(ok["ok"], true);
    assert_eq!(ok["exists"], true);
    assert!(ok["detail"].is_null());

    std::fs::remove_dir_all(&project_dir).unwrap();
    let missing = call(
        &mut store,
        "projects.probe",
        json!({"workspaceId": home, "projectId": project["id"]}),
    )
    .unwrap();
    assert_eq!(missing["ok"], false);
    assert_eq!(missing["exists"], false);
    assert!(missing["detail"].as_str().unwrap().contains("not found"));
    let listed = call(&mut store, "projects.list", json!({"workspaceId": home})).unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
}

#[test]
fn local_mode_prints_a_private_ephemeral_handshake() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let dir = tempfile::tempdir().unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_fovead"));
    command
        .arg("--local")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    command.env("LOCALAPPDATA", dir.path());
    #[cfg(not(target_os = "windows"))]
    command
        .env("XDG_DATA_HOME", dir.path())
        .env("HOME", dir.path());
    let mut child = command.spawn().expect("spawn local fovead");
    let stdout = child.stdout.take().unwrap();
    let mut line = String::new();
    BufReader::new(stdout).read_line(&mut line).unwrap();
    let handshake: Value = serde_json::from_str(line.trim()).expect("handshake JSON");
    assert_eq!(handshake["type"], "local");
    let url = handshake["url"].as_str().unwrap();
    assert!(url.starts_with("ws://127.0.0.1:"), "{url}");
    assert!(url.ends_with("/ws"), "{url}");
    assert_eq!(handshake["token"].as_str().unwrap().len(), 64);
    let data_root = dir.path().join("Fovea").join("daemon");
    assert!(data_root.join("catalog.json").is_file());
    let _ = child.kill();
    let _ = child.wait();
}
