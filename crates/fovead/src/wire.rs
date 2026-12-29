use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use serde::Deserialize;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::time::timeout;

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    Prompt {
        id: String,
        home_id: String,
        conversation_id: String,
        agent_id: String,
        text: String,
    },
    Cancel {
        id: String,
    },
    Resume {
        id: String,
        after: u64,
    },
    Rpc {
        id: String,
        method: String,
        params: Value,
    },
}

impl Request {
    pub fn id(&self) -> &str {
        match self {
            Self::Prompt { id, .. }
            | Self::Cancel { id }
            | Self::Resume { id, .. }
            | Self::Rpc { id, .. } => id,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Handshake {
    Auth { token: String },
}

fn authorized(frame: &str, token: &str) -> bool {
    if frame.len() > 4096 || token.len() < 32 {
        return false;
    }
    match serde_json::from_str(frame) {
        Ok(Handshake::Auth { token: supplied }) => {
            supplied.as_bytes().ct_eq(token.as_bytes()).into()
        }
        Err(_) => false,
    }
}

pub async fn authenticate(socket: &mut WebSocket, token: &str) -> bool {
    let Ok(Some(Ok(Message::Text(frame)))) = timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return false;
    };
    authorized(&frame, token)
        && socket
            .send(Message::Text(json!({"type":"ready"}).to_string().into()))
            .await
            .is_ok()
}

pub fn error(id: &str, message: &str) -> Value {
    json!({"type":"error", "id":id, "message":message})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_auth_opens_a_connection() {
        let token = "a".repeat(64);
        let frame = json!({"type":"auth", "token":token}).to_string();
        assert!(authorized(&frame, &token));
        assert!(!authorized(&frame, &"b".repeat(64)));
        assert!(!authorized(&frame, ""));
        assert!(!authorized(&frame.replace("auth", "prompt"), &token));
    }

    #[test]
    fn prompt_cannot_supply_a_command_or_working_directory() {
        let mut frame = json!({"type":"prompt", "id":"1", "homeId":"h", "conversationId":"c", "agentId":"a", "text":"你好"});
        assert_eq!(
            serde_json::from_value::<Request>(frame.clone())
                .unwrap()
                .id(),
            "1"
        );
        frame["cwd"] = json!("/");
        assert!(serde_json::from_value::<Request>(frame).is_err());
    }
}
