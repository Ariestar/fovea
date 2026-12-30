use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use fovea_acp::PermissionMode;
use serde::{Deserialize, Deserializer, de};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::time::timeout;

const PERMISSION_MODE_ERROR: &str = "permissionMode must be \"ask\" or \"full_access\"";

pub const PROTOCOL_VERSION: u32 = 1;
pub const SUPPORTED_PROTOCOL_VERSIONS: &[u32] = &[PROTOCOL_VERSION];
pub const CLIENT_CAPABILITIES: &[&str] = &["structuredErrors", "workspaceGeneration"];
pub const SERVER_CAPABILITIES: &[&str] = &[
    "structuredErrors",
    "workspaceGeneration",
    "replay",
    "terminals",
];

pub mod error_codes {
    pub const SUBSCRIBER_LAGGED: &str = "SUBSCRIBER_LAGGED";
    pub const REPLAY_EXPIRED: &str = "REPLAY_EXPIRED";
    pub const RUN_FAILED: &str = "RUN_FAILED";
    pub const RUN_CANCELLED: &str = "RUN_CANCELLED";
    pub const SCOPE_CHANGED: &str = "SCOPE_CHANGED";
    pub const ALL: &[&str] = &[
        SUBSCRIBER_LAGGED,
        REPLAY_EXPIRED,
        RUN_FAILED,
        RUN_CANCELLED,
        SCOPE_CHANGED,
    ];
}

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
        #[serde(default)]
        workspace_generation: Option<u64>,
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

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Handshake {
    Auth {
        token: String,
        #[serde(default)]
        protocol_version: Option<u32>,
        #[serde(default)]
        capabilities: Option<Vec<String>>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AuthHello {
    Legacy,
    Versioned { capabilities: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AuthResult {
    Accepted(AuthHello),
    UnsupportedVersion(u32),
    Rejected,
}

fn authorize(frame: &str, token: &str) -> AuthResult {
    if frame.len() > 4096 || token.len() < 32 {
        return AuthResult::Rejected;
    }
    let Ok(Handshake::Auth {
        token: supplied,
        protocol_version,
        capabilities,
    }) = serde_json::from_str(frame)
    else {
        return AuthResult::Rejected;
    };
    if !bool::from(supplied.as_bytes().ct_eq(token.as_bytes())) {
        return AuthResult::Rejected;
    }
    let Some(version) = protocol_version else {
        return AuthResult::Accepted(AuthHello::Legacy);
    };
    if !SUPPORTED_PROTOCOL_VERSIONS.contains(&version) {
        return AuthResult::UnsupportedVersion(version);
    }
    let requested = capabilities.unwrap_or_default();
    let mut negotiated = Vec::new();
    for capability in SERVER_CAPABILITIES {
        if requested.iter().any(|item| item.as_str() == *capability) {
            negotiated.push((*capability).to_owned());
        }
    }
    AuthResult::Accepted(AuthHello::Versioned {
        capabilities: negotiated,
    })
}

#[cfg(test)]
fn authorized(frame: &str, token: &str) -> bool {
    matches!(authorize(frame, token), AuthResult::Accepted(_))
}

fn ready_frame(result: AuthResult) -> Option<Value> {
    match result {
        AuthResult::Accepted(AuthHello::Legacy) => Some(json!({"type":"ready"})),
        AuthResult::Accepted(AuthHello::Versioned { capabilities }) => Some(json!({
            "type": "ready",
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": capabilities,
        })),
        AuthResult::UnsupportedVersion(_) | AuthResult::Rejected => None,
    }
}

pub async fn authenticate(socket: &mut WebSocket, token: &str) -> bool {
    let Ok(Some(Ok(Message::Text(frame)))) = timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return false;
    };
    let Some(ready) = ready_frame(authorize(&frame, token)) else {
        return false;
    };
    socket
        .send(Message::Text(ready.to_string().into()))
        .await
        .is_ok()
}

pub fn error(id: &str, message: &str) -> Value {
    json!({"type":"error", "id":id, "message":message})
}

pub fn error_with_code(id: &str, code: &str, message: &str) -> Value {
    json!({"type":"error", "id":id, "code":code, "message":message})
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

    #[test]
    fn legacy_and_versioned_handshakes_negotiate_ready() {
        let token = "a".repeat(64);
        let legacy = json!({"type":"auth", "token":token}).to_string();
        assert_eq!(
            ready_frame(authorize(&legacy, &token)),
            Some(json!({"type":"ready"}))
        );
        assert!(authorized(&legacy, &token));

        let versioned = json!({
            "type":"auth",
            "token":token,
            "protocolVersion":PROTOCOL_VERSION,
            "capabilities":["workspaceGeneration", "structuredErrors", "unknown"]
        })
        .to_string();
        assert!(authorized(&versioned, &token));
        assert_eq!(
            ready_frame(authorize(&versioned, &token)),
            Some(json!({
                "type":"ready",
                "protocolVersion":PROTOCOL_VERSION,
                "capabilities":["structuredErrors", "workspaceGeneration"]
            }))
        );

        let future = json!({
            "type":"auth",
            "token":token,
            "protocolVersion":PROTOCOL_VERSION + 1
        })
        .to_string();
        assert_eq!(
            authorize(&future, &token),
            AuthResult::UnsupportedVersion(PROTOCOL_VERSION + 1)
        );
        assert!(ready_frame(authorize(&future, &token)).is_none());
    }

    #[test]
    fn prompt_passes_workspace_generation() {
        let frame = json!({
            "type":"prompt",
            "id":"1",
            "homeId":"h",
            "conversationId":"c",
            "agentId":"a",
            "text":"hi",
            "workspaceGeneration":17
        });
        match serde_json::from_value::<Request>(frame).unwrap() {
            Request::Prompt {
                workspace_generation,
                ..
            } => assert_eq!(workspace_generation, Some(17)),
            _ => panic!("expected prompt"),
        }
        let null_frame = json!({
            "type":"prompt",
            "id":"1",
            "homeId":"h",
            "conversationId":"c",
            "agentId":"a",
            "text":"hi",
            "workspaceGeneration":null
        });
        assert!(matches!(
            serde_json::from_value::<Request>(null_frame).unwrap(),
            Request::Prompt {
                workspace_generation: None,
                ..
            }
        ));
        for invalid in [json!(-1), json!("1"), json!(1.5)] {
            let frame = json!({
                "type":"prompt",
                "id":"1",
                "homeId":"h",
                "conversationId":"c",
                "agentId":"a",
                "text":"hi",
                "workspaceGeneration":invalid
            });
            assert!(serde_json::from_value::<Request>(frame).is_err());
        }
    }

    #[test]
    fn wire_contract_matches_rust_definition() {
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../contracts/wire.json");
        let raw = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        let contract: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(contract["protocolVersion"], json!(PROTOCOL_VERSION));
        assert_eq!(
            contract["supportedProtocolVersions"],
            json!(SUPPORTED_PROTOCOL_VERSIONS)
        );
        assert_eq!(contract["clientCapabilities"], json!(CLIENT_CAPABILITIES));
        assert_eq!(contract["serverCapabilities"], json!(SERVER_CAPABILITIES));
        assert_eq!(contract["errorCodes"], json!(error_codes::ALL));
        assert_eq!(
            contract["requests"],
            json!({
                "prompt": [
                    "type", "id", "homeId", "conversationId", "agentId", "text",
                    "permissionMode", "model", "config", "mode", "workspaceGeneration"
                ],
                "cancel": ["type", "id"],
                "resume": ["type", "id", "after"],
                "permissionDecision": ["type", "id", "requestId", "optionId"],
                "rpc": ["type", "id", "method", "params"]
            })
        );
        let error_fields = contract["events"]["error"].as_array().unwrap();
        assert!(error_fields.iter().any(|field| field == "code"));

        let samples = [
            json!({
                "type":"prompt", "id":"1", "homeId":"h", "conversationId":"c",
                "agentId":"a", "text":"hi", "permissionMode":"ask", "model":"m",
                "config":[{"id":"k","value":"v"}], "mode":"code",
                "workspaceGeneration":3
            }),
            json!({"type":"cancel", "id":"1"}),
            json!({"type":"resume", "id":"1", "after":2}),
            json!({
                "type":"permissionDecision", "id":"1",
                "requestId":"r", "optionId":null
            }),
            json!({"type":"rpc", "id":"1", "method":"homes.list", "params":{}}),
        ];
        for sample in samples {
            assert!(
                serde_json::from_value::<Request>(sample.clone()).is_ok(),
                "contract request failed to parse: {sample}"
            );
        }
        assert_eq!(
            error_with_code("1", error_codes::SUBSCRIBER_LAGGED, "lag"),
            json!({
                "type":"error",
                "id":"1",
                "code":"SUBSCRIBER_LAGGED",
                "message":"lag"
            })
        );
    }
}
