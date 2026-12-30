mod support;

use std::path::PathBuf;
use std::time::Duration;

use fovea_acp::{Event, PermissionMode, PermissionOption, PlanEntry};
use support::{Harness, TempDir};

#[tokio::test]
async fn streams_deltas_then_done() {
    let mut harness = Harness::spawn("basic");
    harness.prompt("p1", "hello").await;

    let mut deltas = Vec::new();
    loop {
        match harness.next_event().await {
            Event::Delta { id, text } => {
                assert_eq!(id, "p1");
                deltas.push(text);
            }
            Event::Done { id } => {
                assert_eq!(id, "p1");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    assert_eq!(deltas, ["chunk-1".to_owned(), "chunk-2".to_owned()]);
    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn rejects_second_prompt_while_busy() {
    let mut harness = Harness::spawn("cancel");
    harness.prompt("p1", "first").await;
    harness.prompt("p2", "second").await;

    let mut busy = false;
    let mut saw_first_chunk = false;
    while !busy {
        match harness.next_event().await {
            Event::Error { id, message } if id == "p2" => {
                assert_eq!(message, "busy");
                busy = true;
            }
            Event::Delta { id, .. } if id == "p1" => saw_first_chunk = true,
            other => panic!("unexpected event: {other:?}"),
        }
    }

    harness.cancel("p1").await;
    loop {
        match harness.next_event().await {
            Event::Delta { id, .. } if id == "p1" => saw_first_chunk = true,
            Event::Error { id, message } if id == "p1" => {
                assert_eq!(message, "cancelled");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert!(
        saw_first_chunk,
        "the first prompt should still have been active"
    );

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn cancel_yields_error_and_session_continues() {
    let mut harness = Harness::spawn("cancel");
    harness.prompt("p1", "first").await;

    match harness.next_event().await {
        Event::Delta { id, text } => {
            assert_eq!(id, "p1");
            assert_eq!(text, "chunk-1");
        }
        other => panic!("expected first delta, got {other:?}"),
    }

    harness.cancel("p1").await;
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p1");
            assert_eq!(message, "cancelled");
        }
        other => panic!("expected cancellation error, got {other:?}"),
    }

    harness.prompt("p2", "second").await;
    let mut saw_delta = false;
    loop {
        match harness.next_event().await {
            Event::Delta { id, text } => {
                assert_eq!(id, "p2");
                assert_eq!(text, "chunk-2");
                saw_delta = true;
            }
            Event::Done { id } => {
                assert_eq!(id, "p2");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert!(saw_delta, "the second prompt should receive output");

    harness.finish().await.expect("clean shutdown");
}

async fn finish_permission_turn(harness: &mut Harness, prompt_id: &str) -> String {
    let mut last_delta = String::new();
    loop {
        match harness.next_event().await {
            Event::Delta { id, text } => {
                assert_eq!(id, prompt_id);
                last_delta = text;
            }
            Event::Done { id } => {
                assert_eq!(id, prompt_id);
                return last_delta;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
}

#[tokio::test]
async fn permission_requests_are_denied_when_user_rejects() {
    let mut harness = Harness::spawn("permission");
    harness.prompt("p1", "write a file").await;

    let request_id = match harness.next_event().await {
        Event::PermissionRequest {
            id,
            request_id,
            title,
            options,
            ..
        } => {
            assert_eq!(id, "p1");
            assert_eq!(title, "Write a file");
            assert_eq!(
                options,
                vec![
                    PermissionOption {
                        option_id: "allow".into(),
                        name: "Allow".into(),
                        kind: "allow_once".into(),
                    },
                    PermissionOption {
                        option_id: "reject".into(),
                        name: "Reject".into(),
                        kind: "reject_once".into(),
                    },
                ]
            );
            request_id
        }
        other => panic!("expected a permission request, got {other:?}"),
    };
    // Ask mode must wait for the decision instead of auto-approving.
    harness.expect_no_event(Duration::from_millis(150)).await;
    harness.decide(&request_id, Some("reject")).await;
    let last_delta = finish_permission_turn(&mut harness, "p1").await;
    assert_eq!(
        last_delta, "permission:denied",
        "the bridge must never auto-approve an ACP permission request"
    );

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn permission_without_reject_option_is_cancelled() {
    let mut harness = Harness::spawn("permission_cancel");
    harness.prompt("p1", "write a file").await;

    let request_id = match harness.next_event().await {
        Event::PermissionRequest {
            id,
            request_id,
            options,
            ..
        } => {
            assert_eq!(id, "p1");
            assert_eq!(options.len(), 1);
            assert_eq!(options[0].kind, "allow_once");
            request_id
        }
        other => panic!("expected a permission request, got {other:?}"),
    };
    harness.expect_no_event(Duration::from_millis(150)).await;
    harness.decide(&request_id, None).await;
    let last_delta = finish_permission_turn(&mut harness, "p1").await;
    assert_eq!(
        last_delta, "permission:denied",
        "without a reject option the bridge must answer cancelled, not allow"
    );

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn permission_decision_allows_selected_option() {
    let mut harness = Harness::spawn("permission");
    harness.prompt("p1", "write a file").await;

    let request_id = match harness.next_event().await {
        Event::PermissionRequest { id, request_id, .. } => {
            assert_eq!(id, "p1");
            request_id
        }
        other => panic!("expected a permission request, got {other:?}"),
    };
    harness.decide(&request_id, Some("allow")).await;
    let last_delta = finish_permission_turn(&mut harness, "p1").await;
    assert_eq!(last_delta, "permission:allowed");

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn permission_decision_with_unoffered_option_is_cancelled() {
    let mut harness = Harness::spawn("permission");
    harness.prompt("p1", "write a file").await;

    let request_id = match harness.next_event().await {
        Event::PermissionRequest { id, request_id, .. } => {
            assert_eq!(id, "p1");
            request_id
        }
        other => panic!("expected a permission request, got {other:?}"),
    };
    harness.decide(&request_id, Some("not-offered")).await;
    let last_delta = finish_permission_turn(&mut harness, "p1").await;
    assert_eq!(last_delta, "permission:denied");

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn full_access_auto_selects_allow_once() {
    let mut harness = Harness::spawn("permission");
    harness
        .prompt_with_mode("p1", "write a file", PermissionMode::FullAccess)
        .await;

    let last_delta = finish_permission_turn(&mut harness, "p1").await;
    assert_eq!(last_delta, "permission:allowed");

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn full_access_falls_back_to_allow_always() {
    let mut harness = Harness::spawn("permission_always");
    harness
        .prompt_with_mode("p1", "write a file", PermissionMode::FullAccess)
        .await;

    let last_delta = finish_permission_turn(&mut harness, "p1").await;
    assert_eq!(last_delta, "permission:allowed:allow-always");

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn cancel_while_waiting_for_permission_keeps_session_usable() {
    let mut harness = Harness::spawn("permission");
    harness.prompt("p1", "write a file").await;
    match harness.next_event().await {
        Event::PermissionRequest { id, .. } => assert_eq!(id, "p1"),
        other => panic!("expected a permission request, got {other:?}"),
    }

    harness.cancel("p1").await;
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p1");
            assert_eq!(message, "cancelled");
        }
        other => panic!("expected cancellation error, got {other:?}"),
    }

    harness.prompt("p2", "write another file").await;
    let request_id = match harness.next_event().await {
        Event::PermissionRequest { id, request_id, .. } => {
            assert_eq!(id, "p2");
            request_id
        }
        other => panic!("expected a second permission request, got {other:?}"),
    };
    harness.decide(&request_id, Some("allow")).await;
    assert_eq!(
        finish_permission_turn(&mut harness, "p2").await,
        "permission:allowed"
    );

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn prompts_can_still_be_answered_while_permission_is_pending() {
    let mut harness = Harness::spawn("permission");
    harness.prompt("p1", "write a file").await;
    let request_id = match harness.next_event().await {
        Event::PermissionRequest { id, request_id, .. } => {
            assert_eq!(id, "p1");
            request_id
        }
        other => panic!("expected a permission request, got {other:?}"),
    };

    // Another prompt while waiting is rejected as busy; the permission request
    // and active prompt remain intact.
    harness.prompt("p2", "second").await;
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p2");
            assert_eq!(message, "busy");
        }
        other => panic!("expected busy error, got {other:?}"),
    }
    harness.decide(&request_id, Some("allow")).await;
    assert_eq!(
        finish_permission_turn(&mut harness, "p1").await,
        "permission:allowed"
    );

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn structured_tool_plan_and_unknown_updates() {
    let mut harness = Harness::spawn("events");
    harness.prompt("p1", "do work").await;

    let mut events = Vec::new();
    loop {
        let event = harness.next_event().await;
        let done = matches!(event, Event::Done { .. });
        events.push(event);
        if done {
            break;
        }
    }
    assert_eq!(events.len(), 5, "unexpected events: {events:?}");
    match &events[0] {
        Event::Tool {
            id,
            call_id,
            title,
            kind,
            status,
            details,
        } => {
            assert_eq!(id, "p1");
            assert_eq!(call_id, "call-1");
            assert_eq!(title, "Run command");
            assert_eq!(kind.as_deref(), Some("execute"));
            assert_eq!(status.as_deref(), Some("pending"));
            let details = details.as_deref().expect("rawInput details");
            assert!(details.contains("echo hi"), "unexpected details: {details}");
        }
        other => panic!("expected first tool event, got {other:?}"),
    }
    match &events[1] {
        Event::Tool {
            id,
            call_id,
            title,
            kind,
            status,
            details,
        } => {
            assert_eq!(id, "p1");
            assert_eq!(call_id, "call-1");
            assert_eq!(title, "Run command", "title is carried across updates");
            assert_eq!(kind.as_deref(), Some("execute"));
            assert_eq!(status.as_deref(), Some("completed"));
            assert_eq!(details.as_deref(), Some("hi"));
        }
        other => panic!("expected second tool event, got {other:?}"),
    }
    assert_eq!(
        events[2],
        Event::Plan {
            id: "p1".into(),
            entries: vec![
                PlanEntry {
                    content: "Inspect repo".into(),
                    priority: "high".into(),
                    status: "completed".into(),
                },
                PlanEntry {
                    content: "Edit file".into(),
                    priority: "medium".into(),
                    status: "in_progress".into(),
                },
            ],
        }
    );
    assert_eq!(
        events[3],
        Event::Delta {
            id: "p1".into(),
            text: "finished".into(),
        }
    );
    assert_eq!(events[4], Event::Done { id: "p1".into() });

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn tool_details_are_bounded() {
    let mut harness = Harness::spawn("events_big");
    harness.prompt("p1", "do work").await;

    match harness.next_event().await {
        Event::Tool { details, .. } => {
            let details = details.expect("bounded details");
            assert_eq!(details.chars().count(), 2048);
            assert!(details.ends_with('…'));
        }
        other => panic!("expected tool event, got {other:?}"),
    }
    loop {
        match harness.next_event().await {
            Event::Done { id } => {
                assert_eq!(id, "p1");
                break;
            }
            Event::Delta { .. } => {}
            other => panic!("unexpected event: {other:?}"),
        }
    }

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn unsupported_client_requests_are_rejected() {
    let mut harness = Harness::spawn("fs_request");
    harness.prompt("p1", "read a file").await;

    let mut last_delta = String::new();
    loop {
        match harness.next_event().await {
            Event::Delta { id, text } => {
                assert_eq!(id, "p1");
                last_delta = text;
            }
            Event::Done { id } => {
                assert_eq!(id, "p1");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(
        last_delta, "fs:unsupported",
        "the bridge advertises no fs capability and must reject fs requests"
    );

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn refusal_is_reported_as_error() {
    let mut harness = Harness::spawn("refusal");
    harness.prompt("p1", "do something").await;

    loop {
        match harness.next_event().await {
            Event::Delta { id, .. } => assert_eq!(id, "p1"),
            Event::Error { id, message } => {
                assert_eq!(id, "p1");
                assert!(message.contains("refused"), "unexpected message: {message}");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn max_tokens_is_reported_as_error() {
    let mut harness = Harness::spawn("max_tokens");
    harness.prompt("p1", "do something long").await;

    loop {
        match harness.next_event().await {
            Event::Delta { id, .. } => assert_eq!(id, "p1"),
            Event::Error { id, message } => {
                assert_eq!(id, "p1");
                assert!(
                    message.contains("token limit"),
                    "unexpected message: {message}"
                );
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn agent_exit_fails_active_prompt_and_is_reaped() {
    let mut harness = Harness::spawn("exit");
    let pid = harness.pid().await;
    harness.prompt("p1", "run").await;

    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p1");
            assert!(message.contains("closed"), "unexpected message: {message}");
        }
        other => panic!("expected an error, got {other:?}"),
    }

    let result = harness.finish().await;
    assert!(
        result.is_err(),
        "run must report an unexpected agent exit as an error"
    );
    support::wait_process_gone(pid).await;
}

#[tokio::test]
async fn closing_command_channel_reaps_agent() {
    let mut harness = Harness::spawn("graceful");
    harness.wait_ready().await;
    let pid = harness.pid().await;

    harness.close_commands();
    let result = harness.finish().await;
    assert!(result.is_ok(), "run failed during shutdown: {result:?}");
    assert!(
        harness.dir().join("exited").exists(),
        "the agent should observe stdin EOF before being killed"
    );
    support::wait_process_gone(pid).await;
}

#[tokio::test]
async fn closing_command_channel_during_prompt_reports_shutdown() {
    let mut harness = Harness::spawn("cancel");
    harness.prompt("p1", "first").await;

    match harness.next_event().await {
        Event::Delta { id, text } => {
            assert_eq!(id, "p1");
            assert_eq!(text, "chunk-1");
        }
        other => panic!("expected a delta, got {other:?}"),
    }

    harness.close_commands();
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p1");
            assert_eq!(message, "shutting down");
        }
        other => panic!("expected a shutdown error, got {other:?}"),
    }

    let result = harness.finish().await;
    assert!(result.is_ok(), "run failed during shutdown: {result:?}");
}

#[tokio::test]
async fn cancel_without_active_prompt_reports_error() {
    let mut harness = Harness::spawn("graceful");
    harness.cancel("missing").await;

    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "missing");
            assert!(
                message.contains("no active prompt"),
                "unexpected message: {message}"
            );
        }
        other => panic!("expected an error, got {other:?}"),
    }

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn non_json_agent_output_is_ignored() {
    let mut harness = Harness::spawn("noise");
    harness.prompt("p1", "hello").await;

    let mut deltas = Vec::new();
    loop {
        match harness.next_event().await {
            Event::Delta { id, text } => {
                assert_eq!(id, "p1");
                deltas.push(text);
            }
            Event::Done { id } => {
                assert_eq!(id, "p1");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(deltas, ["chunk-1".to_owned()]);

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn unsupported_protocol_version_fails_setup() {
    let mut harness = Harness::spawn("wrong_protocol");
    let result = harness.wait().await;
    let error = result.expect_err("setup should fail for an unsupported version");
    assert!(
        format!("{error:#}").contains("unsupported protocol version"),
        "unexpected error: {error:#}"
    );
}

#[tokio::test]
async fn session_new_error_fails_setup() {
    let mut harness = Harness::spawn("session_new_error");
    let result = harness.wait().await;
    let error = result.expect_err("setup should fail when session/new fails");
    let rendered = format!("{error:#}");
    assert!(
        rendered.contains("session/new failed") && rendered.contains("authentication required"),
        "unexpected error: {rendered}"
    );
}

#[tokio::test]
async fn missing_executable_returns_spawn_error() {
    let dir = TempDir::new("missing-executable");
    let (_commands, command_rx) = tokio::sync::mpsc::channel(1);
    let (event_tx, _events) = tokio::sync::mpsc::channel(1);

    let result = fovea_acp::run(
        dir.path().join("definitely-missing-agent"),
        Vec::new(),
        dir.path().to_path_buf(),
        Vec::new(),
        command_rx,
        event_tx,
    )
    .await;

    let error = result.expect_err("spawning a missing agent should fail");
    assert!(
        format!("{error:#}").contains("failed to spawn"),
        "unexpected error: {error:#}"
    );
}

#[tokio::test]
async fn relative_cwd_is_rejected() {
    let (_commands, command_rx) = tokio::sync::mpsc::channel(1);
    let (event_tx, _events) = tokio::sync::mpsc::channel(1);

    let result = fovea_acp::run(
        PathBuf::from("agent"),
        Vec::new(),
        PathBuf::from("relative/path"),
        Vec::new(),
        command_rx,
        event_tx,
    )
    .await;

    let error = result.expect_err("relative cwd should be rejected");
    assert!(
        format!("{error:#}").contains("absolute"),
        "unexpected error: {error:#}"
    );
}

#[tokio::test]
async fn command_close_interrupts_hung_handshake() {
    let mut harness = Harness::spawn("slow_init");
    let pid = harness.pid().await;
    let started = std::time::Instant::now();

    // A queued prompt must not keep a hung handshake alive after all senders
    // are dropped.
    harness.prompt("queued", "never runs").await;
    harness.close_commands();
    let result = harness.finish().await;
    assert!(
        result.is_ok(),
        "closing all commands should stop a hung handshake: {result:?}"
    );
    assert!(
        started.elapsed() < std::time::Duration::from_secs(5),
        "hung handshake was not stopped promptly"
    );

    support::wait_process_gone(pid).await;
}

#[tokio::test]
async fn resume_loads_the_stored_session_when_the_agent_supports_it() {
    let mut harness = Harness::spawn_resume("resume", Some("stored-session"));
    let noticed = harness.session_notice().await;
    assert_eq!(noticed.as_deref(), Some("mock-session"));
    let loaded = std::fs::read_to_string(harness.dir().join("loaded")).expect("session/load frame");
    assert!(loaded.contains("\"method\":\"session/load\""));
    assert!(loaded.contains("\"sessionId\":\"stored-session\""));
    assert!(!harness.dir().join("new-session").exists());

    harness.prompt("p1", "hello").await;
    let mut deltas = Vec::new();
    loop {
        match harness.next_event().await {
            Event::Delta { text, .. } => deltas.push(text),
            Event::Done { id, .. } => {
                assert_eq!(id, "p1");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(deltas, vec!["chunk-1".to_owned(), "chunk-2".to_owned()]);
    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn agents_without_load_session_fall_back_to_a_fresh_session() {
    let mut harness = Harness::spawn_resume("basic", Some("stored-session"));
    assert_eq!(
        harness.session_notice().await.as_deref(),
        Some("mock-session")
    );
    assert!(!harness.dir().join("loaded").exists());
    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn permission_requests_carry_tool_details_diff_and_locations() {
    let mut harness = Harness::spawn("permission");
    harness.prompt("p1", "write a file").await;
    match harness.next_event().await {
        Event::PermissionRequest {
            title,
            kind,
            details,
            diffs,
            locations,
            options,
            ..
        } => {
            assert_eq!(title, "Write a file");
            assert_eq!(kind.as_deref(), Some("edit"));
            assert!(
                details
                    .as_deref()
                    .unwrap_or_default()
                    .contains("src/lib.rs")
            );
            assert_eq!(diffs.len(), 1);
            assert_eq!(diffs[0].path, "src/lib.rs");
            assert!(diffs[0].patch.contains("-let x = 1;"));
            assert!(diffs[0].patch.contains("+let x = 2;"));
            assert_eq!(locations.len(), 1);
            assert_eq!(locations[0].path, "src/lib.rs");
            assert_eq!(locations[0].line, Some(12));
            assert!(!options.is_empty());
        }
        other => panic!("expected permission request, got {other:?}"),
    }
    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn applies_advertised_model_through_session_config_option() {
    let mut harness = Harness::spawn("model_config");
    harness
        .prompt_with_model("p1", "hello", Some("model-2"))
        .await;
    let mut text = String::new();
    let mut configs = Vec::new();
    loop {
        match harness.next_event().await {
            Event::Config {
                id,
                current,
                models,
                ..
            } => {
                assert_eq!(id, "p1");
                assert_eq!(
                    models
                        .iter()
                        .map(|choice| (choice.value.as_str(), choice.name.as_str()))
                        .collect::<Vec<_>>(),
                    vec![("model-1", "Model 1"), ("model-2", "Model 2")]
                );
                configs.push(current);
            }
            Event::Delta { id, text: delta } => {
                assert_eq!(id, "p1");
                assert!(!configs.is_empty(), "config event precedes the prompt");
                text.push_str(&delta);
            }
            Event::Done { id } => {
                assert_eq!(id, "p1");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(
        configs.first().and_then(|value| value.as_deref()),
        Some("model-1")
    );
    assert_eq!(
        configs.last().and_then(|value| value.as_deref()),
        Some("model-2")
    );
    assert_eq!(text, "model-2");
    let config = std::fs::read_to_string(harness.wait_for_file("config.jsonl").await)
        .expect("config call recorded");
    assert!(config.contains("\"method\":\"session/set_config_option\""));
    assert!(config.contains("\"configId\":\"model\""));
    assert!(config.contains("\"value\":\"model-2\""));
    assert_eq!(config.lines().count(), 1);

    // Selecting the already-current model does not issue another config call.
    harness
        .prompt_with_model("p2", "again", Some("model-2"))
        .await;
    loop {
        match harness.next_event().await {
            Event::Config { id, .. } if id == "p2" => {}
            Event::Delta { id, .. } if id == "p2" => {}
            Event::Done { id } if id == "p2" => break,
            other => panic!("unexpected event: {other:?}"),
        }
    }
    let config = std::fs::read_to_string(harness.dir().join("config.jsonl")).unwrap();
    assert_eq!(config.lines().count(), 1);

    // A model the agent did not advertise fails before any prompt is sent,
    // after still reporting the advertised selector so the client can recover.
    harness
        .prompt_with_model("p3", "bad", Some("model-9"))
        .await;
    match harness.next_event().await {
        Event::Config {
            id,
            current,
            models,
            ..
        } => {
            assert_eq!(id, "p3");
            assert_eq!(current.as_deref(), Some("model-2"));
            assert_eq!(models.len(), 2);
        }
        other => panic!("expected config event, got {other:?}"),
    }
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p3");
            assert!(message.contains("not offered"), "{message}");
        }
        other => panic!("expected model error, got {other:?}"),
    }
    let prompts = std::fs::read_to_string(harness.dir().join("prompts.jsonl")).unwrap();
    assert_eq!(prompts.lines().count(), 2);
    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn surfaces_agent_available_commands_from_handshake_and_live_updates() {
    let mut handshake = Harness::spawn("commands");
    handshake.prompt("p1", "hello").await;
    match handshake.next_event().await {
        Event::Commands { id, commands } => {
            assert_eq!(id, "p1");
            assert_eq!(
                commands
                    .iter()
                    .map(|command| (command.name.as_str(), command.description.as_str()))
                    .collect::<Vec<_>>(),
                vec![("compact", "Compact context"), ("review", "Review changes"),]
            );
        }
        other => panic!("expected commands event, got {other:?}"),
    }
    loop {
        match handshake.next_event().await {
            Event::Delta { id, .. } if id == "p1" => {}
            Event::Done { id } if id == "p1" => break,
            other => panic!("unexpected event: {other:?}"),
        }
    }
    handshake.finish().await.expect("clean shutdown");

    let mut live = Harness::spawn("commands_live");
    live.prompt("p2", "hello").await;
    match live.next_event().await {
        Event::Commands { id, commands } => {
            assert_eq!(id, "p2");
            assert_eq!(commands.len(), 1);
            assert_eq!(commands[0].name, "clear");
        }
        other => panic!("expected live commands event, got {other:?}"),
    }
    loop {
        match live.next_event().await {
            Event::Delta { id, .. } if id == "p2" => {}
            Event::Done { id } if id == "p2" => break,
            other => panic!("unexpected event: {other:?}"),
        }
    }
    live.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn rejects_a_requested_model_when_the_agent_has_no_selector() {
    let mut harness = Harness::spawn("basic");
    harness
        .prompt_with_model("p1", "hello", Some("model-x"))
        .await;
    match harness.next_event().await {
        Event::Config {
            id,
            current,
            models,
            ..
        } => {
            assert_eq!(id, "p1");
            assert_eq!(current, None);
            assert!(models.is_empty());
        }
        other => panic!("expected empty config event, got {other:?}"),
    }
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p1");
            assert!(
                message.contains("does not advertise a model selector"),
                "{message}"
            );
        }
        other => panic!("expected model error, got {other:?}"),
    }
    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn applies_advertised_non_model_session_config_option() {
    let mut harness = Harness::spawn("model_config");
    harness
        .prompt_with_options("p1", "hello", Some("model-2"), &[("thought_level", "high")])
        .await;
    let mut configs = Vec::new();
    let mut text = String::new();
    loop {
        match harness.next_event().await {
            Event::Config {
                id,
                current,
                configs: options,
                ..
            } => {
                assert_eq!(id, "p1");
                assert_eq!(options.len(), 1);
                assert_eq!(options[0].id, "thought_level");
                assert_eq!(options[0].name, "Reasoning");
                assert_eq!(
                    options[0]
                        .values
                        .iter()
                        .map(|choice| choice.value.as_str())
                        .collect::<Vec<_>>(),
                    vec!["low", "medium", "high"]
                );
                configs.push((current, options[0].current.clone()));
            }
            Event::Delta { id, text: delta } => {
                assert_eq!(id, "p1");
                text.push_str(&delta);
            }
            Event::Done { id } => {
                assert_eq!(id, "p1");
                break;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(text, "model-2");
    assert_eq!(
        configs.first(),
        Some(&(Some("model-1".to_owned()), Some("medium".to_owned())))
    );
    assert_eq!(
        configs.last(),
        Some(&(Some("model-2".to_owned()), Some("high".to_owned())))
    );
    let log = std::fs::read_to_string(harness.dir().join("config.jsonl")).unwrap();
    let lines: Vec<&str> = log.lines().collect();
    assert_eq!(lines.len(), 2);
    assert!(lines[0].contains("\"configId\":\"thought_level\""));
    assert!(lines[0].contains("\"value\":\"high\""));
    assert!(lines[1].contains("\"configId\":\"model\""));
    assert!(lines[1].contains("\"value\":\"model-2\""));

    // Unadvertised values and unknown options fail before any prompt is sent.
    harness
        .prompt_with_options("p2", "bad value", None, &[("thought_level", "max")])
        .await;
    match harness.next_event().await {
        Event::Config { id, .. } => assert_eq!(id, "p2"),
        other => panic!("expected initial config, got {other:?}"),
    }
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p2");
            assert!(
                message.contains("not offered for config option"),
                "{message}"
            );
        }
        other => panic!("expected config error, got {other:?}"),
    }
    harness
        .prompt_with_options("p3", "bad id", None, &[("bogus", "x")])
        .await;
    match harness.next_event().await {
        Event::Config { id, .. } => assert_eq!(id, "p3"),
        other => panic!("expected initial config, got {other:?}"),
    }
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p3");
            assert!(message.contains("config option 'bogus'"), "{message}");
        }
        other => panic!("expected config error, got {other:?}"),
    }
    let prompts = std::fs::read_to_string(harness.dir().join("prompts.jsonl")).unwrap();
    assert_eq!(prompts.lines().count(), 1);
    let log = std::fs::read_to_string(harness.dir().join("config.jsonl")).unwrap();
    assert_eq!(log.lines().count(), 2);
    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn applies_advertised_session_mode_and_tracks_live_mode_updates() {
    let mut harness = Harness::spawn("modes");
    harness
        .prompt_with_mode_id("p1", "hello", None, &[], Some("plan"))
        .await;
    let mut configs = Vec::new();
    loop {
        match harness.next_event().await {
            Event::Config {
                id, mode, modes, ..
            } => {
                assert_eq!(id, "p1");
                assert_eq!(
                    modes
                        .iter()
                        .map(|mode| (mode.id.as_str(), mode.name.as_str()))
                        .collect::<Vec<_>>(),
                    vec![
                        ("default", "Default"),
                        ("plan", "Plan"),
                        ("accept_edits", "Accept edits"),
                    ]
                );
                configs.push(mode);
            }
            Event::Delta { id, text } if id == "p1" => {
                assert_eq!(text, "mode:plan");
            }
            Event::Done { id } if id == "p1" => break,
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(
        configs.first().and_then(|mode| mode.as_deref()),
        Some("default")
    );
    assert_eq!(
        configs.last().and_then(|mode| mode.as_deref()),
        Some("plan")
    );
    let log = std::fs::read_to_string(harness.dir().join("modes.jsonl")).unwrap();
    assert_eq!(log.lines().count(), 1);
    assert!(log.contains("\"modeId\":\"plan\""));

    // An unadvertised mode fails before session/set_mode or session/prompt.
    harness
        .prompt_with_mode_id("p2", "bad", None, &[], Some("turbo"))
        .await;
    match harness.next_event().await {
        Event::Config { id, .. } => assert_eq!(id, "p2"),
        other => panic!("expected initial config, got {other:?}"),
    }
    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p2");
            assert!(message.contains("mode 'turbo' is not offered"), "{message}");
        }
        other => panic!("expected mode error, got {other:?}"),
    }
    let log = std::fs::read_to_string(harness.dir().join("modes.jsonl")).unwrap();
    assert_eq!(log.lines().count(), 1);
    harness.finish().await.expect("clean shutdown");

    // Live current_mode_update notifications update state and notify promptly.
    let mut live = Harness::spawn("modes_live");
    live.prompt("p3", "hello").await;
    let mut modes = Vec::new();
    loop {
        match live.next_event().await {
            Event::Config { id, mode, .. } => {
                assert_eq!(id, "p3");
                modes.push(mode);
            }
            Event::Delta { id, text } if id == "p3" => assert_eq!(text, "live-mode"),
            Event::Done { id } if id == "p3" => break,
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(
        modes.first().and_then(|mode| mode.as_deref()),
        Some("default")
    );
    assert_eq!(
        modes.last().and_then(|mode| mode.as_deref()),
        Some("accept_edits")
    );
    live.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn forwards_agent_thought_chunks_before_reply_deltas() {
    let mut harness = Harness::spawn("thought");
    harness.prompt("p1", "hello").await;
    match harness.next_event().await {
        Event::Thought { id, text } => {
            assert_eq!(id, "p1");
            assert_eq!(text, "pondering the answer");
        }
        other => panic!("expected thought event, got {other:?}"),
    }
    let mut text = String::new();
    loop {
        match harness.next_event().await {
            Event::Delta { id, text: delta } if id == "p1" => text.push_str(&delta),
            Event::Done { id } if id == "p1" => break,
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert_eq!(text, "finished");
    harness.finish().await.expect("clean shutdown");
}
