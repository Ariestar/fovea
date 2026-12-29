use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header::ORIGIN},
    response::Response,
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::{
    sync::{Semaphore, mpsc},
    time::timeout,
};

use crate::wire::{Request, authenticate, error};

pub struct Incoming {
    pub request: Request,
    pub reply: mpsc::Sender<Value>,
}

#[derive(Clone)]
struct Gateway {
    token: Arc<str>,
    clients: Arc<Semaphore>,
    inbox: mpsc::Sender<Incoming>,
}

pub fn router(token: String, inbox: mpsc::Sender<Incoming>) -> Router {
    Router::new()
        .route("/ws", get(upgrade))
        .with_state(Gateway {
            token: token.into(),
            clients: Arc::new(Semaphore::new(64)),
            inbox,
        })
}

async fn upgrade(
    State(gateway): State<Gateway>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    // Only native clients. Never let arbitrary web pages drive a local agent.
    if headers.contains_key(ORIGIN) {
        return Err(StatusCode::FORBIDDEN);
    }
    let permit = gateway
        .clients
        .clone()
        .try_acquire_owned()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(ws
        .max_message_size(1024 * 1024)
        .max_frame_size(1024 * 1024)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            serve(socket, gateway).await;
        }))
}

async fn serve(mut socket: WebSocket, gateway: Gateway) {
    if !authenticate(&mut socket, &gateway.token).await {
        return;
    }
    let (mut sink, mut stream) = socket.split();
    let (reply, mut out) = mpsc::channel::<Value>(128);
    let send = async {
        while let Some(value) = out.recv().await {
            let message = Message::Text(value.to_string().into());
            if !matches!(
                timeout(Duration::from_secs(10), sink.send(message)).await,
                Ok(Ok(()))
            ) {
                break;
            }
        }
    };
    let receive = async {
        while let Some(Ok(frame)) = stream.next().await {
            let text = match frame {
                Message::Text(text) => text,
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => break,
            };
            let request = match serde_json::from_str::<Request>(&text) {
                Ok(req) if !req.id().is_empty() && req.id().len() <= 128 => req,
                _ => {
                    let id = serde_json::from_str::<Value>(&text)
                        .ok()
                        .and_then(|v| {
                            v.get("id")?
                                .as_str()
                                .filter(|id| id.len() <= 128)
                                .map(str::to_owned)
                        })
                        .unwrap_or_default();
                    if reply.send(error(&id, "invalid request")).await.is_err() {
                        break;
                    }
                    continue;
                }
            };
            if gateway
                .inbox
                .send(Incoming {
                    request,
                    reply: reply.clone(),
                })
                .await
                .is_err()
            {
                break;
            }
        }
    };
    // The client owns only the subscription. Dropping it cannot cancel a run.
    tokio::select! { _=send=>{}, _=receive=>{} }
}
