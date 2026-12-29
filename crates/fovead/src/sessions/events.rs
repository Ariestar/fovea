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
        Event::Delta { id, .. }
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
pub(super) fn encode(event: Event, seq: u64) -> Value {
    match event {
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
            json!({"type": "error", "id": id, "message": message, "seq": seq})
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
