use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use fovea_acp::PermissionMode;
use serde::{Deserialize, Deserializer, de};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::time::timeout;

const PERMISSION_MODE_ERROR: &str = "permissionMode must be \"ask\" or \"full_access\"";

pub fn deserialize_permission_mode<'de, D>(deserializer: D) -> Result<PermissionMode, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    PermissionMode::parse(&raw).ok_or_else(|| de::Error::custom(PERMISSION_MODE_ERROR))
}

pub fn deserialize_optional_permission_mode<'de, D>(
    deserializer: D,
) -> Result<Option<PermissionMode>, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    raw.map(|raw| {
        PermissionMode::parse(&raw).ok_or_else(|| de::Error::custom(PERMISSION_MODE_ERROR))
    })
    .transpose()
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromptConfig {
    pub id: String,
    pub value: String,
}

fn deserialize_option_id<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer)
}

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
        #[serde(default, deserialize_with = "deserialize_optional_permission_mode")]
        permission_mode: Option<PermissionMode>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        config: Vec<PromptConfig>,
        #[serde(default)]
        mode: Option<String>,
    },
    Cancel {
        id: String,
    },
    PermissionDecision {
        id: String,
        request_id: String,
        #[serde(deserialize_with = "deserialize_option_id")]
        option_id: Option<String>,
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
            | Self::PermissionDecision { id, .. }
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

    #[test]
    fn prompt_parses_optional_permission_mode_strictly() {
        let mut frame = json!({"type":"prompt", "id":"1", "homeId":"h", "conversationId":"c", "agentId":"a", "text":"hi"});
        assert!(matches!(
            serde_json::from_value::<Request>(frame.clone()).unwrap(),
            Request::Prompt {
                permission_mode: None,
                ..
            }
        ));
        frame["permissionMode"] = json!("ask");
        assert!(matches!(
            serde_json::from_value::<Request>(frame.clone()).unwrap(),
            Request::Prompt {
                permission_mode: Some(PermissionMode::Ask),
                ..
            }
        ));
        frame["permissionMode"] = json!("full_access");
        assert!(matches!(
            serde_json::from_value::<Request>(frame.clone()).unwrap(),
            Request::Prompt {
                permission_mode: Some(PermissionMode::FullAccess),
                ..
            }
        ));
        frame["permissionMode"] = json!("fullAccess");
        assert!(serde_json::from_value::<Request>(frame.clone()).is_err());

        frame["permissionMode"] = json!("ask");
        frame["model"] = json!("model-2");
        frame["config"] = json!([{"id":"thought_level","value":"high"}]);
        match serde_json::from_value::<Request>(frame.clone()).unwrap() {
            Request::Prompt { model, config, .. } => {
                assert_eq!(model.as_deref(), Some("model-2"));
                assert_eq!(
                    config,
                    vec![PromptConfig {
                        id: "thought_level".to_owned(),
                        value: "high".to_owned()
                    }]
                );
            }
            _ => panic!("expected prompt"),
        }
        frame["config"] = json!([{"id":"thought_level","value":"high","extra":true}]);
        assert!(serde_json::from_value::<Request>(frame).is_err());
    }

    #[test]
    fn permission_decision_accepts_option_or_null() {
        let request: Request = serde_json::from_value(json!({
            "type":"permissionDecision",
            "id":"run-1",
            "requestId":"run-1:perm-1",
            "optionId":"allow"
        }))
        .unwrap();
        assert_eq!(request.id(), "run-1");
        match request {
            Request::PermissionDecision {
                request_id,
                option_id,
                ..
            } => {
                assert_eq!(request_id, "run-1:perm-1");
                assert_eq!(option_id.as_deref(), Some("allow"));
            }
            _ => panic!("expected permissionDecision"),
        }
        let request: Request = serde_json::from_value(json!({
            "type":"permissionDecision",
            "id":"run-1",
            "requestId":"run-1:perm-1",
            "optionId":null
        }))
        .unwrap();
        assert!(matches!(
            request,
            Request::PermissionDecision {
                option_id: None,
                ..
            }
        ));
        // optionId must be present (string or null); requestId cannot be omitted.
        assert!(
            serde_json::from_value::<Request>(json!({
                "type":"permissionDecision",
                "id":"run-1",
                "requestId":"run-1:perm-1"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<Request>(json!({
                "type":"permissionDecision",
                "id":"run-1",
                "optionId":null
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<Request>(json!({
                "type":"permissionDecision",
                "id":"run-1",
                "requestId":"run-1:perm-1",
                "optionId":"allow",
                "cwd":"/"
            }))
            .is_err()
        );
    }
}
