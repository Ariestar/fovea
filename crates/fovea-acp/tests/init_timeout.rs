mod support;

use std::time::Duration;

use support::Harness;

#[tokio::test]
async fn init_timeout_kills_and_reaps_agent() {
    // SAFETY: this test binary contains a single test; no other code reads or
    // writes the environment while this test runs.
    unsafe {
        std::env::set_var("FOVEA_ACP_INIT_TIMEOUT_MS", "200");
    }

    let mut harness = Harness::spawn("slow_init");
    let pid = harness.pid().await;
    let started = std::time::Instant::now();

    let result = harness.wait().await;
    let error = result.expect_err("initialization should time out");
    assert!(
        format!("{error:#}").contains("timed out during ACP initialize"),
        "unexpected error: {error:#}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "shutdown after handshake timeout took too long"
    );

    support::wait_process_gone(pid).await;
}
