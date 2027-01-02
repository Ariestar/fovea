//! Wire JSON encoding for session events.
//!
//! Every frame emitted on a run subscription is built here, so the event
//! vocabulary shared with `fovead` (see the module docs in [`super`]) has a
//! single construction site.

use fovea_acp::Event;
use serde_json::{Value, json};

/// Run id carried by an event.
pub(super) fn id(event: &Event) -> &str {
    match event {
        Event::Commands { id, .. }
        | Event::Config { id, .. }
        | Event::Thought { id, .. }
        | Event::Delta { id, .. }
        | Event::Tool { id, .. }
        | Event::Plan { id, .. }
        | Event::PermissionRequest { id, .. }
        | Event::Done { id }
        | Event::Error { id, .. } => id,
    }
}

/// Only `done` and `error` end a run.
pub(super) fn is_terminal(event: &Event) -> bool {
    matches!(event, Event::Done { .. } | Event::Error { .. })
}

/// Pending permission request id, when the event is a permission request.
pub(super) fn permission_request_id(event: &Event) -> Option<&str> {
    match event {
        Event::PermissionRequest { request_id, .. } => Some(request_id),
        _ => None,
    }
}

/// Encodes one event with its per-run sequence number into the wire frame.
pub(crate) fn encode(event: Event, seq: u64) -> Value {
    match event {
        Event::Commands { id, commands } => {
            let commands: Vec<Value> = commands
                .into_iter()
                .map(|command| {
                    let mut value =
                        json!({"name": command.name, "description": command.description});
                    if let Some(hint) = command.input_hint {
                        value["inputHint"] = json!(hint);
                    }
                    value
                })
                .collect();
            json!({
                "type": "commands",
                "id": id,
                "seq": seq,
                "commands": commands
            })
        }
        Event::Config {
            id,
            current,
            models,
            configs,
            mode,
            modes,
        } => {
            let models: Vec<Value> = models
                .into_iter()
                .map(|choice| json!({"value": choice.value, "name": choice.name}))
                .collect();
            let configs: Vec<Value> = configs
                .into_iter()
                .map(|option| {
                    json!({
                        "id": option.id,
                        "name": option.name,
                        "current": option.current,
                        "values": option
                            .values
                            .into_iter()
                            .map(|choice| json!({"value": choice.value, "name": choice.name}))
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            let modes: Vec<Value> = modes
                .into_iter()
                .map(|mode| {
                    json!({
                        "id": mode.id,
                        "name": mode.name,
                        "description": mode.description
                    })
                })
                .collect();
            json!({
                "type": "config",
                "id": id,
                "seq": seq,
                "current": current,
                "models": models,
                "configs": configs,
                "mode": mode,
                "modes": modes
            })
        }
        Event::Thought { id, text } => {
            json!({"type": "thought", "id": id, "text": text, "seq": seq})
        }
        Event::Delta { id, text } => {
            json!({"type": "delta", "id": id, "text": text, "seq": seq})
        }
        Event::Tool {
            id,
            call_id,
            title,
            kind,
            status,
            details,
        } => json!({
            "type": "tool",
            "id": id,
            "seq": seq,
            "callId": call_id,
            "title": title,
            "kind": kind,
            "status": status,
            "details": details
        }),
        Event::Plan { id, entries } => {
            let entries: Vec<Value> = entries
                .into_iter()
                .map(|entry| {
                    json!({
                        "content": entry.content,
                        "priority": entry.priority,
                        "status": entry.status
                    })
                })
                .collect();
            json!({"type": "plan", "id": id, "seq": seq, "entries": entries})
        }
        Event::PermissionRequest {
            id,
            request_id,
            title,
            kind,
            details,
            diffs,
            locations,
            options,
        } => {
            let options: Vec<Value> = options
                .into_iter()
                .map(|option| {
                    json!({
                        "optionId": option.option_id,
                        "name": option.name,
                        "kind": option.kind
                    })
                })
                .collect();
            let diffs: Vec<Value> = diffs
                .into_iter()
                .map(|diff| json!({"path": diff.path, "patch": diff.patch}))
                .collect();
            let locations: Vec<Value> = locations
                .into_iter()
                .map(|location| json!({"path": location.path, "line": location.line}))
                .collect();
            json!({
                "type": "permission",
                "id": id,
                "seq": seq,
                "requestId": request_id,
                "title": title,
                "kind": kind,
                "details": details,
                "diffs": diffs,
                "locations": locations,
                "options": options
            })
        }
        Event::Done { id } => json!({"type": "done", "id": id, "seq": seq}),
        Event::Error { id, message } => {
            let code = if message == "cancelled" {
                "RUN_CANCELLED"
            } else {
                "RUN_FAILED"
            };
            json!({"type": "error", "id": id, "code": code, "message": message, "seq": seq})
        }
    }
}

/// Sequence number carried by a session event frame.
pub(crate) fn seq(frame: &Value) -> Option<u64> {
    frame.get("seq").and_then(Value::as_u64)
}

/// Whether a session event frame is terminal (`done` or `error`).
pub(crate) fn is_terminal_frame(frame: &Value) -> bool {
    matches!(
        frame.get("type").and_then(Value::as_str),
        Some("done" | "error")
    )
}

/// Text chunk carried by a `delta` session event frame.
pub(crate) fn delta_text(frame: &Value) -> Option<&str> {
    match frame.get("type").and_then(Value::as_str) {
        Some("delta") => frame.get("text").and_then(Value::as_str),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use fovea_acp::ModelChoice;
    use serde_json::json;

    use super::*;

    #[test]
    fn encodes_advertised_commands_and_model_config_events() {
        let event = Event::Config {
            id: "run-1".to_owned(),
            current: Some("m1".to_owned()),
            models: vec![ModelChoice {
                value: "m1".to_owned(),
                name: "Model 1".to_owned(),
            }],
            configs: vec![fovea_acp::AgentConfigOption {
                id: "thought_level".to_owned(),
                name: "Effort".to_owned(),
                current: Some("medium".to_owned()),
                values: vec![ModelChoice {
                    value: "high".to_owned(),
                    name: "High".to_owned(),
                }],
            }],
            mode: Some("plan".to_owned()),
            modes: vec![fovea_acp::AgentMode {
                id: "plan".to_owned(),
                name: "Plan".to_owned(),
                description: "Read-only".to_owned(),
            }],
        };
        assert_eq!(id(&event), "run-1");
        assert!(!is_terminal(&event));
        assert_eq!(permission_request_id(&event), None);
        assert_eq!(
            encode(event, 3),
            json!({
                "type": "config",
                "id": "run-1",
                "seq": 3,
                "current": "m1",
                "models": [{ "value": "m1", "name": "Model 1" }],
                "configs": [{
                    "id": "thought_level",
                    "name": "Effort",
                    "current": "medium",
                    "values": [{ "value": "high", "name": "High" }]
                }],
                "mode": "plan",
                "modes": [{ "id": "plan", "name": "Plan", "description": "Read-only" }]
            })
        );

        let thought = Event::Thought {
            id: "run-1".to_owned(),
            text: "thinking".to_owned(),
        };
        assert_eq!(id(&thought), "run-1");
        assert_eq!(
            encode(thought, 4),
            json!({"type": "thought", "id": "run-1", "seq": 4, "text": "thinking"})
        );

        let commands = Event::Commands {
            id: "run-1".to_owned(),
            commands: vec![fovea_acp::AgentCommand {
                name: "compact".to_owned(),
                description: "Compact context".to_owned(),
                input_hint: None,
            }],
        };
        assert_eq!(id(&commands), "run-1");
        assert!(!is_terminal(&commands));
        assert_eq!(
            encode(commands, 2),
            json!({
                "type": "commands",
                "id": "run-1",
                "seq": 2,
                "commands": [{ "name": "compact", "description": "Compact context" }]
            })
        );
    }
}
