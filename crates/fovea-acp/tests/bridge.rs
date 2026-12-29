mod support;

use std::path::PathBuf;

use fovea_acp::Event;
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

#[tokio::test]
async fn permission_requests_are_denied() {
    let mut harness = Harness::spawn("permission");
    harness.prompt("p1", "write a file").await;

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
        last_delta, "permission:denied",
        "the bridge must never auto-approve an ACP permission request"
    );

    harness.finish().await.expect("clean shutdown");
}

#[tokio::test]
async fn permission_without_reject_option_is_cancelled() {
    let mut harness = Harness::spawn("permission_cancel");
    harness.prompt("p1", "write a file").await;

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
        last_delta, "permission:denied",
        "without a reject option the bridge must answer cancelled, not allow"
    );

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
