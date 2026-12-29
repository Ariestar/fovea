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
    let home = rpc("homes.list", json!({})).unwrap()[0]["id"].clone();
    let line = rpc(
        "conversations.create",
        json!({"homeId":home,"title":"原始想法"}),
    )
    .unwrap();
    let add = |text| json!({"homeId":home,"conversationId":line["id"],"text":text});
    rpc("messages.add", add("无关记录")).unwrap();
    let selected = rpc("messages.add", add("只带走这个")).unwrap();
    let child = rpc(
        "conversations.create",
        json!({"homeId":home,"title":"新方向","parentId":line["id"],"messageIds":[selected["id"]]}),
    )
    .unwrap();
    let messages = rpc(
        "messages.list",
        json!({"homeId":home,"conversationId":child["id"]}),
    )
    .unwrap();
    assert_eq!(messages.as_array().unwrap().len(), 1);
    assert_eq!(messages[0]["text"], "只带走这个");
    let other = rpc("homes.create", json!({"name":"Work"})).unwrap();
    assert!(
        rpc(
            "messages.list",
            json!({"homeId":other["id"],"conversationId":child["id"]})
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
        json!({"type":"rpc","id":"r1","method":"homes.list","params":{}}).to_string(),
    );
    timeout(Duration::from_secs(5), async {
        let (mut bad, _) = connect_async(&url).await.unwrap();
        bad.send(request.clone()).await.unwrap();
        assert!(!matches!(bad.next().await, Some(Ok(Message::Text(_)))));
        assert!(rx.try_recv().is_err());
        let (mut client, _) = connect_async(&url).await.unwrap();
        client
            .send(Message::text(
                json!({"type":"auth","token":token}).to_string(),
            ))
            .await
            .unwrap();
        let ready = client.next().await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&ready.into_data()).unwrap(),
            json!({"type":"ready"})
        );
        client.send(request).await.unwrap();
        let incoming = rx.recv().await.unwrap();
        assert!(matches!(incoming.request,Request::Rpc{id,..} if id=="r1"));
    })
    .await
    .unwrap();
    server.abort();
}
