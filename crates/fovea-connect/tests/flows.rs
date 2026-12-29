//! Simulated-command tests: a fake `CommandRunner` records every argv and
//! returns canned ssh/tailscale output. No real ssh, tailscale, remote host or
//! network configuration is touched.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::io;
use std::net::{Ipv4Addr, TcpListener};

use fovea_connect::{CommandOutcome, CommandRunner, CommandSpec, RunMode, Tools, run};

const DNS_STATUS: &str =
    r#"{"BackendState":"Running","Self":{"DNSName":"devbox.tailnet.ts.net."}}"#;
const EMPTY_SERVE_STATUS: &str = r#"{"TCP":{},"Web":{}}"#;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Call {
    program: String,
    args: Vec<String>,
    mode: RunMode,
}

struct FakeRunner {
    calls: RefCell<Vec<Call>>,
    responses: RefCell<VecDeque<io::Result<CommandOutcome>>>,
}

impl FakeRunner {
    fn new(responses: Vec<io::Result<CommandOutcome>>) -> Self {
        Self {
            calls: RefCell::new(Vec::new()),
            responses: RefCell::new(responses.into()),
        }
    }

    fn calls(&self) -> Vec<Call> {
        self.calls.borrow().clone()
    }
}

impl CommandRunner for FakeRunner {
    fn run(&self, spec: &CommandSpec, mode: RunMode) -> io::Result<CommandOutcome> {
        self.calls.borrow_mut().push(Call {
            program: spec.program.clone(),
            args: spec.args.clone(),
            mode,
        });
        match self.responses.borrow_mut().pop_front() {
            Some(response) => response,
            None => panic!("unexpected command invocation: {spec:?} ({mode:?})"),
        }
    }
}

fn ok(stdout: &str) -> io::Result<CommandOutcome> {
    Ok(CommandOutcome {
        success: true,
        code: Some(0),
        stdout: stdout.to_owned(),
        stderr: String::new(),
    })
}

fn fail(code: i32, stderr: &str) -> io::Result<CommandOutcome> {
    Ok(CommandOutcome {
        success: false,
        code: Some(code),
        stdout: String::new(),
        stderr: stderr.to_owned(),
    })
}

fn spawn_not_found() -> io::Result<CommandOutcome> {
    Err(io::Error::new(io::ErrorKind::NotFound, "program not found"))
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

fn default_tools() -> Tools {
    Tools {
        ssh: "ssh".to_owned(),
        tailscale: "tailscale".to_owned(),
    }
}

fn run_cli_with(args: &[&str], tools: &Tools, runner: &FakeRunner) -> (u8, String, String) {
    let owned: Vec<String> = strings(args);
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let code = run(&owned, tools, runner, &mut stdout, &mut stderr);
    (
        code,
        String::from_utf8(stdout).expect("stdout is UTF-8"),
        String::from_utf8(stderr).expect("stderr is UTF-8"),
    )
}

fn run_cli(args: &[&str], runner: &FakeRunner) -> (u8, String, String) {
    run_cli_with(args, &default_tools(), runner)
}

fn mapped_status(port: u16, path: &str, target: &str) -> String {
    format!(
        r#"{{"TCP":{{"{port}":{{"HTTPS":true}}}},"Web":{{"devbox.tailnet.ts.net:{port}":{{"Handlers":{{"{path}":{{"Proxy":"{target}"}}}}}}}}}}"#
    )
}

fn serve_status_call() -> Call {
    Call {
        program: "tailscale".to_owned(),
        args: strings(&["serve", "status", "--json"]),
        mode: RunMode::Capture,
    }
}

fn status_call() -> Call {
    Call {
        program: "tailscale".to_owned(),
        args: strings(&["status", "--json"]),
        mode: RunMode::Capture,
    }
}

fn serve_enable_call(port: u16) -> Call {
    Call {
        program: "tailscale".to_owned(),
        args: strings(&[
            "serve",
            "--bg",
            "--yes",
            &format!("--https={port}"),
            "http://127.0.0.1:47831",
        ]),
        mode: RunMode::Capture,
    }
}

fn free_local_port() -> u16 {
    let listener =
        TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind ephemeral loopback port");
    let port = listener.local_addr().expect("local addr").port();
    drop(listener);
    port
}

// ---------------------------------------------------------------------------
// ssh forwarding
// ---------------------------------------------------------------------------

#[test]
fn ssh_forward_prints_client_url_and_runs_ssh_with_loopback_only_argv() {
    let port = free_local_port();
    let port_text = port.to_string();
    let runner = FakeRunner::new(vec![ok("")]);

    let (code, stdout, stderr) = run_cli(
        &["ssh", "alice@example.test", "--local-port", &port_text],
        &runner,
    );

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stderr.is_empty());
    assert!(stdout.contains(&format!(
        "Forwarding 127.0.0.1:{port} -> 127.0.0.1:47831 over SSH to alice@example.test."
    )));
    assert!(stdout.contains(&format!("Client URL: ws://127.0.0.1:{port}/ws")));
    assert!(stdout.contains("fovead token"));
    assert_eq!(
        runner.calls(),
        vec![Call {
            program: "ssh".to_owned(),
            args: strings(&[
                "-N",
                "-T",
                "-o",
                "ExitOnForwardFailure=yes",
                "-L",
                &format!("127.0.0.1:{port}:127.0.0.1:47831"),
                "--",
                "alice@example.test",
            ]),
            mode: RunMode::Inherit,
        }]
    );
}

#[test]
fn ssh_forward_reports_nonzero_ssh_exit() {
    let port = free_local_port();
    let port_text = port.to_string();
    let runner = FakeRunner::new(vec![fail(255, "")]);

    let (code, stdout, stderr) = run_cli(&["ssh", "--local-port", &port_text, "devbox"], &runner);

    assert_eq!(code, 1);
    assert!(stdout.contains(&format!("ws://127.0.0.1:{port}/ws")));
    assert!(
        stderr.contains("ssh port forwarding to devbox failed (exit code 255)"),
        "{stderr}"
    );
    assert!(stderr.contains("--local-port"), "{stderr}");
}

#[test]
fn ssh_forward_reports_missing_ssh_executable() {
    let port = free_local_port();
    let port_text = port.to_string();
    let runner = FakeRunner::new(vec![spawn_not_found()]);

    let (code, _, stderr) = run_cli(&["ssh", "--local-port", &port_text, "devbox"], &runner);

    assert_eq!(code, 1);
    assert!(
        stderr.contains("failed to start ssh executable \"ssh\""),
        "{stderr}"
    );
    assert!(stderr.contains("FOVEA_CONNECT_SSH"), "{stderr}");
}

#[test]
fn ssh_forward_refuses_an_occupied_local_port_without_spawning_ssh() {
    let listener =
        TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind occupied loopback port");
    let port = listener.local_addr().expect("local addr").port();
    let port_text = port.to_string();
    let runner = FakeRunner::new(vec![]);

    let (code, stdout, stderr) = run_cli(&["ssh", "devbox", "--local-port", &port_text], &runner);

    assert_eq!(code, 1);
    assert!(stdout.is_empty());
    assert!(
        stderr.contains(&format!(
            "local loopback port 127.0.0.1:{port} is unavailable"
        )),
        "{stderr}"
    );
    assert!(stderr.contains("--local-port"), "{stderr}");
    assert!(runner.calls().is_empty());
    drop(listener);
}

#[test]
fn ssh_and_tailscale_executable_overrides_are_used_verbatim() {
    let port = free_local_port();
    let port_text = port.to_string();
    let tools = Tools {
        ssh: "/opt/custom/ssh".to_owned(),
        tailscale: "C:\\Tools\\tailscale.exe".to_owned(),
    };
    let runner = FakeRunner::new(vec![ok(""), ok(EMPTY_SERVE_STATUS), ok(DNS_STATUS)]);

    let (code, _, stderr) = run_cli_with(
        &["ssh", "--local-port", &port_text, "devbox"],
        &tools,
        &runner,
    );
    assert_eq!(code, 0, "stderr: {stderr}");

    let (code, _, stderr) = run_cli_with(&["tailscale", "status"], &tools, &runner);
    assert_eq!(code, 0, "stderr: {stderr}");

    let calls = runner.calls();
    assert_eq!(calls[0].program, "/opt/custom/ssh");
    assert_eq!(calls[1].program, "C:\\Tools\\tailscale.exe");
}

// ---------------------------------------------------------------------------
// ssh-check
// ---------------------------------------------------------------------------

#[test]
fn ssh_check_succeeds_and_prints_client_url() {
    let runner = FakeRunner::new(vec![ok("")]);

    let (code, stdout, stderr) = run_cli(&["ssh-check", "alice@example.test"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stderr.is_empty());
    assert!(stdout.contains("SSH endpoint OK: alice@example.test"));
    assert!(stdout.contains("127.0.0.1:47831 accepted an SSH direct-tcpip channel"));
    assert!(stdout.contains("Start a local forward with: fovea-connect ssh alice@example.test"));
    assert!(stdout.contains("Client URL after forwarding: ws://127.0.0.1:47831/ws"));
    assert_eq!(
        runner.calls(),
        vec![Call {
            program: "ssh".to_owned(),
            args: strings(&[
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-W",
                "127.0.0.1:47831",
                "--",
                "alice@example.test",
            ]),
            mode: RunMode::Capture,
        }]
    );
}

#[test]
fn ssh_check_relays_ssh_failure_detail() {
    let runner = FakeRunner::new(vec![fail(255, "Host key verification failed.\r\n")]);

    let (code, stdout, stderr) = run_cli(&["ssh-check", "alice@example.test"], &runner);

    assert_eq!(code, 1);
    assert!(stdout.is_empty());
    assert!(
        stderr.contains(
            "error: SSH endpoint check failed for alice@example.test (exit code 255): Host key verification failed."
        ),
        "{stderr}"
    );
}

#[test]
fn ssh_check_reports_missing_ssh_executable() {
    let runner = FakeRunner::new(vec![spawn_not_found()]);

    let (code, _, stderr) = run_cli(&["ssh-check", "devbox"], &runner);

    assert_eq!(code, 1);
    assert!(
        stderr.contains("failed to start ssh executable \"ssh\""),
        "{stderr}"
    );
    assert!(stderr.contains("FOVEA_CONNECT_SSH"), "{stderr}");
}

// ---------------------------------------------------------------------------
// tailscale status
// ---------------------------------------------------------------------------

#[test]
fn tailscale_status_reports_not_configured_with_wss_url_and_read_only_calls() {
    let runner = FakeRunner::new(vec![ok(EMPTY_SERVE_STATUS), ok(DNS_STATUS)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "status"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stderr.is_empty());
    assert!(stdout.contains("Tailscale Serve: not configured on HTTPS port 443"));
    assert!(stdout.contains("Client URL after enable: wss://devbox.tailnet.ts.net/ws"));
    assert!(stdout.contains("Enable with: fovea-connect tailscale enable"));
    assert_eq!(runner.calls(), vec![serve_status_call(), status_call()]);
}

#[test]
fn tailscale_status_uses_custom_port_in_url_and_hint() {
    let runner = FakeRunner::new(vec![ok(EMPTY_SERVE_STATUS), ok(DNS_STATUS)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "status", "--https-port=8443"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("not configured on HTTPS port 8443"));
    assert!(stdout.contains("Client URL after enable: wss://devbox.tailnet.ts.net:8443/ws"));
    assert!(stdout.contains("Enable with: fovea-connect tailscale enable --https-port 8443"));
}

#[test]
fn tailscale_status_shows_configured_mapping_and_client_wss_url() {
    let serve = mapped_status(443, "/", "http://127.0.0.1:47831");
    let runner = FakeRunner::new(vec![ok(&serve), ok(DNS_STATUS)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "status"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("Tailscale Serve: configured on HTTPS port 443"));
    assert!(stdout.contains("Mapping: https://devbox.tailnet.ts.net/ -> http://127.0.0.1:47831"));
    assert!(stdout.contains("Client URL: wss://devbox.tailnet.ts.net/ws"));
    assert_eq!(runner.calls(), vec![serve_status_call(), status_call()]);
}

#[test]
fn tailscale_status_shows_configured_mapping_on_custom_port() {
    let serve = mapped_status(8443, "/", "http://127.0.0.1:47831/");
    let runner = FakeRunner::new(vec![ok(&serve), ok(DNS_STATUS)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "status", "--https-port", "8443"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("configured on HTTPS port 8443"));
    assert!(
        stdout.contains("Mapping: https://devbox.tailnet.ts.net:8443/ -> http://127.0.0.1:47831")
    );
    assert!(stdout.contains("Client URL: wss://devbox.tailnet.ts.net:8443/ws"));
}

#[test]
fn tailscale_status_refuses_to_reuse_an_existing_mapping() {
    let serve = mapped_status(443, "/", "http://127.0.0.1:17581");
    let runner = FakeRunner::new(vec![ok(&serve)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "status"], &runner);

    assert_eq!(code, 1);
    assert!(stdout.is_empty());
    assert!(
        stderr.contains("Tailscale Serve already has an existing mapping on HTTPS port 443"),
        "{stderr}"
    );
    assert!(
        stderr.contains("devbox.tailnet.ts.net:443 / -> http://127.0.0.1:17581"),
        "{stderr}"
    );
    assert!(stderr.contains("refusing to overwrite"), "{stderr}");
    assert_eq!(runner.calls(), vec![serve_status_call()]);
}

#[test]
fn tailscale_refuses_a_port_where_funnel_is_allowed() {
    let serve = r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47831"}}}},"AllowFunnel":{"devbox.tailnet.ts.net:443":true}}"#;
    for action in ["status", "enable"] {
        let runner = FakeRunner::new(vec![ok(serve)]);
        let (code, stdout, stderr) = run_cli(&["tailscale", action], &runner);
        assert_eq!(code, 1, "{action}: {stderr}");
        assert!(stdout.is_empty(), "{action}: {stdout}");
        assert!(
            stderr.contains("Tailscale Funnel is enabled on HTTPS port 443"),
            "{action}: {stderr}"
        );
        assert!(
            stderr.contains("devbox.tailnet.ts.net:443"),
            "{action}: {stderr}"
        );
        assert!(stderr.contains("publicly"), "{action}: {stderr}");
        assert_eq!(runner.calls(), vec![serve_status_call()], "{action}");
    }
}

#[test]
fn tailscale_refuses_duplicate_keys_and_unknown_config_without_mutation() {
    let statuses = [
        // Duplicate handler key could disguise the real target.
        r#"{"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:17581","Proxy":"http://127.0.0.1:47831"}}}}}"#,
        // Duplicate top-level section.
        r#"{"Web":{},"Web":{}}"#,
        // Unknown top-level field.
        r#"{"FutureConfig":{}}"#,
        // Non-empty Services / Foreground configs.
        r#"{"Services":{"svc:db":{}},"Web":{}}"#,
        r#"{"Foreground":{"session":{"Web":{}}},"Web":{}}"#,
        // Our proxy plus an extra handler field is ambiguous, not "configured".
        r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47831","Text":"shadow"}}}}}"#,
    ];

    for serve in statuses {
        for action in ["status", "enable"] {
            let runner = FakeRunner::new(vec![ok(serve)]);
            let (code, stdout, stderr) = run_cli(&["tailscale", action], &runner);
            assert_eq!(code, 1, "{action} {serve}: {stderr}");
            assert!(stdout.is_empty(), "{action} {serve}: {stdout}");
            assert!(!stderr.is_empty(), "{action} {serve}");
            assert!(
                stderr.contains("unexpected `tailscale serve status --json` output")
                    || stderr.contains("refusing to overwrite"),
                "{action} {serve}: {stderr}"
            );
            assert_eq!(
                runner.calls(),
                vec![serve_status_call()],
                "{action} {serve}: no mutation"
            );
        }
    }
}

#[test]
fn tailscale_status_ignores_mappings_on_other_ports() {
    let serve = mapped_status(7443, "/", "http://127.0.0.1:17581");
    let runner = FakeRunner::new(vec![ok(&serve), ok(DNS_STATUS)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "status"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("not configured on HTTPS port 443"));
    assert!(stdout.contains("wss://devbox.tailnet.ts.net/ws"));
}

#[test]
fn tailscale_status_rejects_malformed_serve_json() {
    let runner = FakeRunner::new(vec![ok("not json")]);

    let (code, _, stderr) = run_cli(&["tailscale", "status"], &runner);

    assert_eq!(code, 1);
    assert!(
        stderr.contains("unexpected `tailscale serve status --json` output: invalid JSON"),
        "{stderr}"
    );
    assert_eq!(runner.calls(), vec![serve_status_call()]);
}

#[test]
fn tailscale_status_relays_serve_status_command_failure() {
    let runner = FakeRunner::new(vec![fail(1, "serve is not enabled on this tailnet\n")]);

    let (code, _, stderr) = run_cli(&["tailscale", "status"], &runner);

    assert_eq!(code, 1);
    assert!(
        stderr.contains(
            "could not read Tailscale Serve status with `tailscale serve status --json` (exit code 1): serve is not enabled on this tailnet"
        ),
        "{stderr}"
    );
}

#[test]
fn tailscale_status_reports_stopped_backend_and_missing_dns_name() {
    let stopped = r#"{"BackendState":"Stopped","Self":{"DNSName":""}}"#;
    let runner = FakeRunner::new(vec![ok(EMPTY_SERVE_STATUS), ok(stopped)]);
    let (code, _, stderr) = run_cli(&["tailscale", "status"], &runner);
    assert_eq!(code, 1);
    assert!(stderr.contains("Tailscale is stopped"), "{stderr}");

    let missing = r#"{"BackendState":"Running","Self":{}}"#;
    let runner = FakeRunner::new(vec![ok(EMPTY_SERVE_STATUS), ok(missing)]);
    let (code, _, stderr) = run_cli(&["tailscale", "status"], &runner);
    assert_eq!(code, 1);
    assert!(stderr.contains("Self.DNSName"), "{stderr}");
}

#[test]
fn tailscale_status_reports_missing_tailscale_executable() {
    let runner = FakeRunner::new(vec![spawn_not_found()]);

    let (code, _, stderr) = run_cli(&["tailscale", "status"], &runner);

    assert_eq!(code, 1);
    assert!(
        stderr.contains("failed to start tailscale executable \"tailscale\""),
        "{stderr}"
    );
    assert!(stderr.contains("FOVEA_CONNECT_TAILSCALE"), "{stderr}");
}

// ---------------------------------------------------------------------------
// tailscale enable
// ---------------------------------------------------------------------------

#[test]
fn tailscale_enable_adds_mapping_when_port_is_empty_and_prints_wss_url() {
    let runner = FakeRunner::new(vec![
        ok(EMPTY_SERVE_STATUS),
        ok(DNS_STATUS),
        ok("Available within your tailnet:\n"),
    ]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stderr.is_empty());
    assert!(stdout.contains("Tailscale Serve enabled on HTTPS port 443."));
    assert!(stdout.contains("Mapping: https://devbox.tailnet.ts.net/ -> http://127.0.0.1:47831"));
    assert!(stdout.contains("Client URL: wss://devbox.tailnet.ts.net/ws"));
    assert_eq!(
        runner.calls(),
        vec![serve_status_call(), status_call(), serve_enable_call(443),]
    );
}

#[test]
fn tailscale_enable_is_idempotent_when_fovea_mapping_already_exists() {
    let serve = mapped_status(443, "/", "http://127.0.0.1:47831");
    let runner = FakeRunner::new(vec![ok(&serve), ok(DNS_STATUS)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("already configured on HTTPS port 443; nothing changed."));
    assert!(stdout.contains("Client URL: wss://devbox.tailnet.ts.net/ws"));
    assert_eq!(runner.calls(), vec![serve_status_call(), status_call()]);
}

#[test]
fn tailscale_enable_refuses_existing_mapping_without_running_serve() {
    let serve = mapped_status(443, "/", "http://127.0.0.1:17581");
    let runner = FakeRunner::new(vec![ok(&serve)]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);

    assert_eq!(code, 1);
    assert!(stdout.is_empty());
    assert!(stderr.contains("refusing to overwrite"), "{stderr}");
    assert!(stderr.contains("http://127.0.0.1:17581"), "{stderr}");
    assert_eq!(runner.calls(), vec![serve_status_call()]);
}

#[test]
fn tailscale_enable_refuses_any_other_shape_on_the_target_port() {
    let statuses = [
        mapped_status(443, "/ws", "http://127.0.0.1:47831"),
        mapped_status(443, "/", "http://localhost:47831"),
        r#"{"TCP":{"443":{"HTTPS":true}},"Web":{"devbox.tailnet.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47831"},"/other":{"Proxy":"http://127.0.0.1:9"}}}}}"#.to_owned(),
        r#"{"TCP":{"443":{"TCPForward":"127.0.0.1:22"}},"Web":{}}"#.to_owned(),
    ];
    for serve in statuses {
        let runner = FakeRunner::new(vec![ok(&serve)]);
        let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);
        assert_eq!(code, 1, "status: {serve}\nstderr: {stderr}");
        assert!(stdout.is_empty());
        assert!(stderr.contains("refusing to overwrite"), "{stderr}");
        assert_eq!(runner.calls(), vec![serve_status_call()], "status: {serve}");
    }
}

#[test]
fn tailscale_enable_leaves_other_port_mappings_alone() {
    let serve = mapped_status(7443, "/", "http://127.0.0.1:17581");
    let runner = FakeRunner::new(vec![ok(&serve), ok(DNS_STATUS), ok("")]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("Tailscale Serve enabled on HTTPS port 443."));
    assert_eq!(
        runner.calls(),
        vec![serve_status_call(), status_call(), serve_enable_call(443),]
    );
}

#[test]
fn tailscale_enable_uses_requested_https_port() {
    let runner = FakeRunner::new(vec![ok(EMPTY_SERVE_STATUS), ok(DNS_STATUS), ok("")]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable", "--https-port", "8443"], &runner);

    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("Tailscale Serve enabled on HTTPS port 8443."));
    assert!(
        stdout.contains("Mapping: https://devbox.tailnet.ts.net:8443/ -> http://127.0.0.1:47831")
    );
    assert!(stdout.contains("Client URL: wss://devbox.tailnet.ts.net:8443/ws"));
    assert_eq!(
        runner.calls(),
        vec![serve_status_call(), status_call(), serve_enable_call(8443),]
    );
}

#[test]
fn tailscale_enable_reports_tailscale_failure_and_prints_no_success() {
    let runner = FakeRunner::new(vec![
        ok(EMPTY_SERVE_STATUS),
        ok(DNS_STATUS),
        fail(1, "access denied; operator permission required\n"),
    ]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);

    assert_eq!(code, 1);
    assert!(stdout.is_empty(), "stdout: {stdout}");
    assert!(
        stderr.contains(
            "could not enable Tailscale Serve (exit code 1): access denied; operator permission required"
        ),
        "{stderr}"
    );
    assert_eq!(
        runner.calls(),
        vec![serve_status_call(), status_call(), serve_enable_call(443),]
    );
}

#[test]
fn tailscale_enable_does_not_mutate_when_dns_check_fails() {
    let runner = FakeRunner::new(vec![
        ok(EMPTY_SERVE_STATUS),
        fail(1, "failed to connect to local tailscaled\n"),
    ]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);

    assert_eq!(code, 1);
    assert!(stdout.is_empty());
    assert!(
        stderr.contains("could not read Tailscale status with `tailscale status --json`"),
        "{stderr}"
    );
    assert_eq!(runner.calls(), vec![serve_status_call(), status_call()]);
}

#[test]
fn tailscale_enable_does_not_mutate_on_malformed_serve_status() {
    let runner = FakeRunner::new(vec![ok("{broken")]);

    let (code, stdout, stderr) = run_cli(&["tailscale", "enable"], &runner);

    assert_eq!(code, 1);
    assert!(stdout.is_empty());
    assert!(
        stderr.contains("unexpected `tailscale serve status --json` output"),
        "{stderr}"
    );
    assert_eq!(runner.calls(), vec![serve_status_call()]);
}

// ---------------------------------------------------------------------------
// CLI usage behavior through the library entry point
// ---------------------------------------------------------------------------

#[test]
fn help_and_version_do_not_run_commands() {
    let runner = FakeRunner::new(vec![]);

    let (code, stdout, stderr) = run_cli(&["--help"], &runner);
    assert_eq!(code, 0);
    assert!(stderr.is_empty());
    assert!(stdout.contains("USAGE:"));
    assert!(stdout.contains("fovea-connect tailscale enable"));

    let (code, stdout, _) = run_cli(&["--version"], &runner);
    assert_eq!(code, 0);
    assert_eq!(
        stdout.trim(),
        format!("fovea-connect {}", env!("CARGO_PKG_VERSION"))
    );

    let (code, _, stderr) = run_cli(&["ssh", "-oProxyCommand=calc"], &runner);
    assert_eq!(code, 2);
    assert!(stderr.contains("error:"), "{stderr}");
    assert!(stderr.contains("--help"), "{stderr}");
    assert!(runner.calls().is_empty());
}
