use std::io::Write;
use std::net::{Ipv4Addr, TcpListener};

use crate::command::{CommandRunner, CommandSpec, RunMode, spawn_failure};
use crate::error::{CliError, output_error, write_line};
use crate::{DEFAULT_LOCAL_PORT, FOVEAD_HOST, FOVEAD_PORT, FOVEAD_WS_PATH, SSH_ENV, Tools};

const MAX_DESTINATION_LEN: usize = 255;

/// Client WebSocket URL exposed by an SSH local forward.
pub fn local_ws_url(local_port: u16) -> String {
    format!("ws://{FOVEAD_HOST}:{local_port}{FOVEAD_WS_PATH}")
}

/// Validate an SSH destination (`[user@]host`) without invoking `ssh`.
///
/// Only a narrow ASCII set is accepted and a leading `-` is always rejected so a
/// destination can never be interpreted as an option, even before the `--`
/// separator that every generated command also includes.
pub fn validate_destination(destination: &str) -> Result<(), CliError> {
    if destination.is_empty() {
        return Err(CliError::usage("SSH destination must not be empty"));
    }
    if destination.len() > MAX_DESTINATION_LEN {
        return Err(CliError::usage(format!(
            "SSH destination is too long (maximum {MAX_DESTINATION_LEN} bytes)"
        )));
    }
    if destination.starts_with('-') {
        return Err(CliError::usage(format!(
            "invalid SSH destination {destination:?}: destinations must not start with '-' (option injection is rejected)"
        )));
    }

    let mut parts = destination.split('@');
    let (user, host) = match (parts.next(), parts.next(), parts.next()) {
        (Some(host), None, None) => (None, host),
        (Some(user), Some(host), None) => (Some(user), host),
        _ => {
            return Err(CliError::usage(format!(
                "invalid SSH destination {destination:?}: expected [user@]host with at most one '@'"
            )));
        }
    };

    if let Some(user) = user
        && (user.is_empty()
            || user.starts_with('-')
            || !user.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-')
            }))
    {
        return Err(CliError::usage(format!(
            "invalid SSH user in destination {destination:?}"
        )));
    }

    if host.is_empty() || host.starts_with('-') {
        return Err(CliError::usage(format!(
            "invalid SSH host in destination {destination:?}"
        )));
    }
    let host_allowed = host.chars().all(|character| {
        character.is_ascii_alphanumeric()
            || matches!(character, '.' | '_' | '-' | ':' | '[' | ']' | '%')
    });
    if !host_allowed {
        return Err(CliError::usage(format!(
            "invalid SSH host in destination {destination:?}: only ASCII letters, digits, '.', '_', '-', ':', '[', ']' and '%' are allowed"
        )));
    }
    Ok(())
}

/// Exact argv for an SSH local forward. Host key verification options are never
/// touched, so `ssh_config` and `known_hosts` keep deciding how hosts are verified.
pub fn plan_forward(
    ssh_program: &str,
    destination: &str,
    local_port: u16,
) -> Result<CommandSpec, CliError> {
    validate_destination(destination)?;
    if local_port == 0 {
        return Err(CliError::usage("local port must be between 1 and 65535"));
    }
    let args = vec![
        "-N".to_owned(),
        "-T".to_owned(),
        "-o".to_owned(),
        "ExitOnForwardFailure=yes".to_owned(),
        "-L".to_owned(),
        format!("{FOVEAD_HOST}:{local_port}:{FOVEAD_HOST}:{FOVEAD_PORT}"),
        "--".to_owned(),
        destination.to_owned(),
    ];
    Ok(CommandSpec::new(ssh_program, args))
}

/// Exact argv for the non-interactive SSH endpoint probe.
///
/// `ssh -W` asks the remote sshd to open a TCP channel to `fovead`'s loopback
/// port and closes it immediately (stdin is null). No remote shell command is
/// sent and nothing is deployed or modified.
pub fn plan_check(ssh_program: &str, destination: &str) -> Result<CommandSpec, CliError> {
    validate_destination(destination)?;
    let args = vec![
        "-T".to_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=10".to_owned(),
        "-W".to_owned(),
        format!("{FOVEAD_HOST}:{FOVEAD_PORT}"),
        "--".to_owned(),
        destination.to_owned(),
    ];
    Ok(CommandSpec::new(ssh_program, args))
}

fn ensure_local_port_free(local_port: u16) -> Result<(), CliError> {
    match TcpListener::bind((Ipv4Addr::LOCALHOST, local_port)) {
        Ok(listener) => {
            drop(listener);
            Ok(())
        }
        Err(err) => Err(CliError::runtime(format!(
            "local loopback port {FOVEAD_HOST}:{local_port} is unavailable ({err}); pass --local-port <port> to choose another"
        ))),
    }
}

pub(crate) fn run_forward(
    tools: &Tools,
    runner: &dyn CommandRunner,
    destination: &str,
    local_port: u16,
    stdout: &mut dyn Write,
) -> Result<(), CliError> {
    let spec = plan_forward(&tools.ssh, destination, local_port)?;
    ensure_local_port_free(local_port)?;

    write_line(
        stdout,
        format_args!(
            "Forwarding {FOVEAD_HOST}:{local_port} -> {FOVEAD_HOST}:{FOVEAD_PORT} over SSH to {destination}."
        ),
    )?;
    write_line(
        stdout,
        format_args!("Client URL: {}", local_ws_url(local_port)),
    )?;
    write_line(
        stdout,
        format_args!("Authentication uses your fovead token in the client; press Ctrl+C to stop."),
    )?;
    stdout.flush().map_err(output_error)?;

    let outcome = runner
        .run(&spec, RunMode::Inherit)
        .map_err(|err| spawn_failure("ssh", &tools.ssh, SSH_ENV, &err))?;
    if outcome.success {
        Ok(())
    } else {
        Err(CliError::runtime(format!(
            "ssh port forwarding to {destination} failed ({}). If {FOVEAD_HOST}:{local_port} is already in use, pass --local-port <port>.",
            outcome.status_description()
        )))
    }
}

pub(crate) fn run_check(
    tools: &Tools,
    runner: &dyn CommandRunner,
    destination: &str,
    stdout: &mut dyn Write,
) -> Result<(), CliError> {
    let spec = plan_check(&tools.ssh, destination)?;
    let outcome = runner
        .run(&spec, RunMode::Capture)
        .map_err(|err| spawn_failure("ssh", &tools.ssh, SSH_ENV, &err))?;
    if !outcome.success {
        let status = outcome.status_description();
        let detail = outcome.diagnostic();
        let message = if detail.is_empty() {
            format!("SSH endpoint check failed for {destination} ({status})")
        } else {
            format!("SSH endpoint check failed for {destination} ({status}): {detail}")
        };
        return Err(CliError::runtime(message));
    }

    write_line(stdout, format_args!("SSH endpoint OK: {destination}"))?;
    write_line(
        stdout,
        format_args!(
            "Remote {FOVEAD_HOST}:{FOVEAD_PORT} accepted an SSH direct-tcpip channel (existing fovead expected)."
        ),
    )?;
    write_line(
        stdout,
        format_args!("Start a local forward with: fovea-connect ssh {destination}"),
    )?;
    write_line(
        stdout,
        format_args!(
            "Client URL after forwarding: {}",
            local_ws_url(DEFAULT_LOCAL_PORT)
        ),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn forward_args(destination: &str, local_port: u16) -> Vec<String> {
        plan_forward("ssh", destination, local_port)
            .expect("valid forward plan")
            .args
    }

    fn check_args(destination: &str) -> Vec<String> {
        plan_check("ssh", destination)
            .expect("valid check plan")
            .args
    }

    #[test]
    fn accepts_ordinary_ssh_destinations() {
        for destination in [
            "devbox",
            "alice@example.com",
            "ubuntu@10.0.0.8",
            "deploy_user@build-01.internal.example",
            "user@host_1",
            "user@[2001:db8::1]",
            "user@::1",
            "user@fe80::1%eth0",
        ] {
            assert!(
                validate_destination(destination).is_ok(),
                "expected {destination:?} to be accepted"
            );
        }
    }

    #[test]
    fn rejects_option_injection_and_malformed_destinations() {
        for destination in [
            "",
            "-oProxyCommand=calc",
            "-V",
            "--",
            "-L5432:127.0.0.1:47831",
            "user@-oProxyCommand=calc",
            "user@-V",
            "@example.com",
            "user@",
            "a@b@c",
            "host name",
            " host",
            "host\n",
            "host\r\n-L1:2:3",
            "host;rm -rf /",
            "host$(id)",
            "host`id`",
            "host|cat",
            "host&",
            "host/other",
            "host\\other",
            "ssh://user@host",
            "user name@host",
            "user@host\u{7f}",
            "üser@host",
        ] {
            let err = validate_destination(destination)
                .expect_err(&format!("expected {destination:?} to be rejected"));
            assert_eq!(err.exit_code(), 2, "{destination:?}");
        }
    }

    #[test]
    fn rejects_overlong_destination() {
        let destination = "a".repeat(MAX_DESTINATION_LEN + 1);
        assert!(validate_destination(&destination).is_err());
        let destination = "a".repeat(MAX_DESTINATION_LEN);
        assert!(validate_destination(&destination).is_ok());
    }

    #[test]
    fn forward_command_uses_argv_and_keeps_host_key_verification_intact() {
        let args = forward_args("alice@example.test", 47831);
        assert_eq!(
            args,
            vec![
                "-N",
                "-T",
                "-o",
                "ExitOnForwardFailure=yes",
                "-L",
                "127.0.0.1:47831:127.0.0.1:47831",
                "--",
                "alice@example.test",
            ]
        );
        assert!(args.iter().all(
            |arg| !arg.to_ascii_lowercase().contains("stricthostkeychecking")
                && !arg.to_ascii_lowercase().contains("userknownhostsfile")
                && !arg.to_ascii_lowercase().contains("proxycommand")
        ));
        assert_eq!(args.last().map(String::as_str), Some("alice@example.test"));
        let separator = args.iter().position(|arg| arg == "--").unwrap();
        assert_eq!(
            separator + 2,
            args.len(),
            "destination must follow -- alone"
        );
    }

    #[test]
    fn forward_command_uses_requested_local_port() {
        let args = forward_args("devbox", 51234);
        assert!(args.contains(&"127.0.0.1:51234:127.0.0.1:47831".to_owned()));
        assert_eq!(local_ws_url(51234), "ws://127.0.0.1:51234/ws");
        assert!(plan_forward("ssh", "devbox", 0).is_err());
    }

    #[test]
    fn check_command_probes_loopback_port_without_remote_shell() {
        let args = check_args("alice@example.test");
        assert_eq!(
            args,
            vec![
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-W",
                "127.0.0.1:47831",
                "--",
                "alice@example.test",
            ]
        );
        assert!(args.iter().all(
            |arg| !arg.to_ascii_lowercase().contains("stricthostkeychecking")
                && !arg.to_ascii_lowercase().contains("userknownhostsfile")
        ));
        assert!(!args.iter().any(|arg| arg.contains("ProxyCommand")));
        assert_eq!(args.last().map(String::as_str), Some("alice@example.test"));
    }

    #[test]
    fn plans_reject_injected_destination_and_zero_port() {
        assert!(plan_forward("ssh", "-oProxyCommand=calc", 47831).is_err());
        assert!(plan_check("ssh", "user@-oProxyCommand=calc").is_err());
        assert!(plan_forward("ssh", "devbox", 0).is_err());
        assert!(plan_check("ssh", "user@-V").is_err());
    }
}
