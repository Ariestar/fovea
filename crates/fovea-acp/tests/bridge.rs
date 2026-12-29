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
