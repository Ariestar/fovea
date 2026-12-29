mod support;

use std::time::Duration;

use fovea_acp::Event;
use support::Harness;

#[tokio::test]
async fn prompt_timeout_emits_error_and_frees_session() {
    // SAFETY: this test binary contains a single test; no other code reads or
    // writes the environment while this test runs.
    unsafe {
        std::env::set_var("FOVEA_ACP_PROMPT_TIMEOUT_MS", "150");
    }

    let mut harness = Harness::spawn("long");
    let started = std::time::Instant::now();
    harness.prompt("p1", "slow").await;

    match harness.next_event().await {
        Event::Error { id, message } => {
            assert_eq!(id, "p1");
            assert!(
                message.contains("timed out"),
                "unexpected message: {message}"
            );
        }
        other => panic!("expected a timeout error, got {other:?}"),
    }
    assert!(
        started.elapsed() >= Duration::from_millis(120),
        "the timeout fired implausibly early"
    );

    // The timed-out prompt must not leave the session permanently busy.
    harness.prompt("p2", "again").await;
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
            other => panic!("unexpected event after timeout: {other:?}"),
        }
    }
    assert!(
        saw_delta,
        "the session should produce output after a timeout"
    );

    harness.finish().await.expect("clean shutdown");
}
