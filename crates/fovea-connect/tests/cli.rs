//! Process-level tests for the compiled `fovea-connect` binary.
//!
//! These tests only exercise help, usage validation and missing-executable error
//! paths; they never invoke a real ssh or tailscale command.

use std::path::PathBuf;
use std::process::{Command, Output};

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_fovea-connect"))
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn missing_tool(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fovea-connect-missing-{label}-{}",
        std::process::id()
    ));
    assert!(!path.exists(), "unexpected file at {}", path.display());
    path
}

fn run(args: &[&str]) -> Output {
    binary().args(args).output().expect("run fovea-connect")
}

#[test]
fn help_prints_usage_security_notes_and_exits_zero() {
    let output = run(&["--help"]);
    assert!(output.status.success());
    assert!(output.status.code() == Some(0));
    let stdout = text(&output.stdout);
    let stderr = text(&output.stderr);
    assert!(stderr.is_empty(), "stderr: {stderr}");
    for needle in [
        "USAGE:",
        "fovea-connect ssh <destination> [--local-port <port>]",
        "fovea-connect ssh-check <destination>",
        "fovea-connect tailscale status [--https-port <port>]",
        "fovea-connect tailscale enable [--https-port <port>]",
        "127.0.0.1:47831",
        "/ws",
        "never through a shell",
        "Host key verification is never disabled",
        "refuses any existing mapping",
        "FOVEA_CONNECT_SSH",
    ] {
        assert!(stdout.contains(needle), "missing {needle:?} in:\n{stdout}");
    }
}

#[test]
fn subcommand_help_and_help_topics_work() {
    for (args, needle) in [
        (&["help", "ssh"][..], "fovea-connect ssh <destination>"),
        (&["help", "ssh-check"][..], "-W 127.0.0.1:47831"),
        (&["help", "tailscale"][..], "tailscale serve --bg --yes"),
        (&["ssh", "--help"][..], "--local-port"),
        (&["ssh-check", "--help"][..], "BatchMode=yes"),
        (&["tailscale", "enable", "--help"][..], "--https-port"),
    ] {
        let output = run(args);
        assert!(output.status.success(), "{args:?}");
        let stdout = text(&output.stdout);
        assert!(
            stdout.contains(needle),
            "{args:?} missing {needle:?}:\n{stdout}"
        );
        assert!(output.stderr.is_empty());
    }
}

#[test]
fn version_prints_crate_version() {
    let output = run(&["--version"]);
    assert!(output.status.success());
    assert_eq!(
        text(&output.stdout).trim(),
        format!("fovea-connect {}", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn no_arguments_is_a_usage_error() {
    let output = run(&[]);
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let stderr = text(&output.stderr);
    assert!(stderr.contains("error: missing command"), "{stderr}");
    assert!(
        stderr.contains("Run 'fovea-connect --help' for usage."),
        "{stderr}"
    );
}

#[test]
fn option_injection_destinations_are_rejected_before_any_command_runs() {
    for args in [
        &["ssh", "-oProxyCommand=calc"][..],
        &["ssh", "--", "-oProxyCommand=calc"][..],
        &["ssh", "user@-oProxyCommand=calc"][..],
        &["ssh", "--", "user@-V"][..],
        &["ssh-check", "-oProxyCommand=calc"][..],
        &["ssh-check", "--", "-oProxyCommand=calc"][..],
        &["ssh-check", "--", "user@-oProxyCommand=calc"][..],
    ] {
        let output = run(args);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = text(&output.stderr);
        assert!(stderr.starts_with("error: "), "{args:?}: {stderr}");
        assert!(stderr.contains("--help"), "{args:?}: {stderr}");
    }
}

#[test]
fn invalid_ports_and_unknown_commands_exit_two() {
    for args in [
        &["tailscale", "enable", "--https-port", "0"][..],
        &["tailscale", "status", "--https-port=70000"][..],
        &["tailscale", "enable", "--https-port", "abc"][..],
        &["ssh", "devbox", "--local-port", "70000"][..],
        &["ssh", "devbox", "--local-port=-1"][..],
        &["ssh"][..],
        &["ssh-check"][..],
        &["tailscale"][..],
        &["tailscale", "frobnicate"][..],
        &["bogus"][..],
    ] {
        let output = run(args);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        assert!(
            text(&output.stderr).starts_with("error: "),
            "{args:?}: {}",
            text(&output.stderr)
        );
    }
}

#[test]
fn missing_ssh_executable_reports_clear_error_without_contacting_any_host() {
    let ssh = missing_tool("ssh");
    let output = binary()
        .env("FOVEA_CONNECT_SSH", &ssh)
        .args(["ssh-check", "example.invalid"])
        .output()
        .expect("run fovea-connect");
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    let stderr = text(&output.stderr);
    assert!(
        stderr.contains("failed to start ssh executable"),
        "{stderr}"
    );
    assert!(stderr.contains("FOVEA_CONNECT_SSH"), "{stderr}");
}

#[test]
fn missing_tailscale_executable_reports_clear_error_without_reading_or_changing_serve() {
    let tailscale = missing_tool("tailscale");
    let output = binary()
        .env("FOVEA_CONNECT_TAILSCALE", &tailscale)
        .args(["tailscale", "status"])
        .output()
        .expect("run fovea-connect");
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    let stderr = text(&output.stderr);
    assert!(
        stderr.contains("failed to start tailscale executable"),
        "{stderr}"
    );
    assert!(stderr.contains("FOVEA_CONNECT_TAILSCALE"), "{stderr}");
}
