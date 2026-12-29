use std::io::Write;

use crate::command::CommandRunner;
use crate::error::CliError;
use crate::ssh::{self, validate_destination};
use crate::tailscale;
use crate::{DEFAULT_HTTPS_PORT, DEFAULT_LOCAL_PORT, Tools, VERSION};

const GENERAL_USAGE: &str = "\
fovea-connect — connect clients to an existing fovead

fovead is expected to listen on 127.0.0.1:47831 and serve WebSocket at /ws.
Authentication uses fovead's own token; fovea-connect never reads or forwards it.

USAGE:
  fovea-connect ssh <destination> [--local-port <port>]
  fovea-connect ssh-check <destination>
  fovea-connect tailscale status [--https-port <port>]
  fovea-connect tailscale enable [--https-port <port>]
  fovea-connect help [command]
  fovea-connect --version

COMMANDS:
  ssh         Forward local loopback 127.0.0.1:<local-port> to remote 127.0.0.1:47831
              over an existing SSH connection. Only opens a local port; the remote
              fovead must already be running.
  ssh-check   Non-interactively check SSH access and that the remote fovead port
              accepts an SSH direct-tcpip channel (-W). Opens no local port.
  tailscale   Inspect or explicitly enable a Tailscale Serve HTTPS mapping:
    status      Show Serve state for the HTTPS port and the client wss:// URL.
    enable      Add a Serve mapping for http://127.0.0.1:47831 only when the HTTPS
                port has no existing mapping; never overwrites one.
  help        Print help for a command.

OPTIONS:
  --local-port <port>  Local loopback port for ssh (default 47831, range 1-65535)
  --https-port <port>  Tailscale Serve HTTPS port (default 443, range 1-65535)
  -h, --help           Print help
  -V, --version        Print version

ENVIRONMENT:
  FOVEA_CONNECT_SSH        Executable to run for SSH (default: ssh)
  FOVEA_CONNECT_TAILSCALE  Executable to run for Tailscale (default: tailscale)

SECURITY:
  - ssh and tailscale are run directly with argv, never through a shell.
  - SSH destinations that look like options are rejected (including user@-option).
  - Host key verification is never disabled; ssh uses your config and known_hosts.
  - ssh binds only 127.0.0.1 and enables ExitOnForwardFailure for clear failures.
  - tailscale enable checks Serve status first and refuses any existing mapping
    or any port where Funnel is allowed.
  - Nothing is exposed publicly or deployed; Tailscale Serve is tailnet-only
    (not Funnel), and token auth stays between fovead and the client.
";

const SSH_USAGE: &str = "\
USAGE:
  fovea-connect ssh <destination> [--local-port <port>]

Open a loopback-only SSH local forward to an existing remote fovead.

  destination       SSH host or user@host as accepted by ssh (e.g. user@host, devbox)
  --local-port      Local 127.0.0.1 port to listen on (default 47831, range 1-65535)

The remote target is always 127.0.0.1:47831. Prints the client URL
ws://127.0.0.1:<local-port>/ws before running ssh in the foreground.

Runs:
  ssh -N -T -o ExitOnForwardFailure=yes \\
      -L 127.0.0.1:<local-port>:127.0.0.1:47831 -- <destination>

ssh is executed directly, never through a shell. Your SSH config and host key
verification are respected; fovea-connect never disables host key checks.
Press Ctrl+C to stop.
";

const SSH_CHECK_USAGE: &str = "\
USAGE:
  fovea-connect ssh-check <destination>

Check an SSH endpoint without opening a local forward or deploying anything.

Runs:
  ssh -T -o BatchMode=yes -o ConnectTimeout=10 \\
      -W 127.0.0.1:47831 -- <destination>

This authenticates to the remote host and asks its sshd to open a TCP channel to
127.0.0.1:47831 (the existing fovead), then closes it. No remote shell command is
sent. Non-interactive BatchMode=yes fails clearly on unknown host keys or missing
credentials instead of prompting; fovea-connect never weakens host key verification.
";

const TAILSCALE_USAGE: &str = "\
USAGE:
  fovea-connect tailscale status [--https-port <port>]
  fovea-connect tailscale enable [--https-port <port>]

Inspect or explicitly enable a Tailscale Serve HTTPS mapping to the local
existing fovead at http://127.0.0.1:47831.

  status  Reports whether the HTTPS port maps / to fovead and prints the client
          URL (wss://<machine>.<tailnet>.ts.net/ws). Read-only.
  enable  Checks Serve status, then runs
            tailscale serve --bg --yes --https=<port> http://127.0.0.1:47831
          only when the HTTPS port has no mapping. Any existing mapping on that
          port is reported and left untouched; it is never overwritten.
          Tailscale Serve is tailnet-only; Funnel is never used.
  --https-port  HTTPS port for Serve (default 443, range 1-65535)

Reads the machine DNS name from `tailscale status --json` and existing mappings
from `tailscale serve status --json`. Runs tailscale directly via argv.
";

#[derive(Debug, PartialEq, Eq)]
enum Parsed {
    Help(&'static str),
    Version,
    Command(CommandAction),
}

#[derive(Debug, PartialEq, Eq)]
enum CommandAction {
    Ssh {
        destination: String,
        local_port: u16,
    },
    SshCheck {
        destination: String,
    },
    TailscaleStatus {
        https_port: u16,
    },
    TailscaleEnable {
        https_port: u16,
    },
}

/// Run the CLI with explicit tools, command runner and output streams.
///
/// Returns the process exit code: 0 on success, 1 on runtime failures, 2 on
/// usage errors.
pub fn run(
    args: &[String],
    tools: &Tools,
    runner: &dyn CommandRunner,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> u8 {
    match parse_args(args) {
        Ok(Parsed::Help(text)) => {
            if stdout.write_all(text.as_bytes()).is_err() || stdout.flush().is_err() {
                1
            } else {
                0
            }
        }
        Ok(Parsed::Version) => {
            if writeln!(stdout, "fovea-connect {VERSION}").is_err() || stdout.flush().is_err() {
                1
            } else {
                0
            }
        }
        Ok(Parsed::Command(action)) => match execute(action, tools, runner, stdout) {
            Ok(()) => 0,
            Err(err) => {
                report_error(stderr, &err);
                err.exit_code()
            }
        },
        Err(err) => {
            report_error(stderr, &err);
            err.exit_code()
        }
    }
}

fn execute(
    action: CommandAction,
    tools: &Tools,
    runner: &dyn CommandRunner,
    stdout: &mut dyn Write,
) -> Result<(), CliError> {
    match action {
        CommandAction::Ssh {
            destination,
            local_port,
        } => ssh::run_forward(tools, runner, &destination, local_port, stdout),
        CommandAction::SshCheck { destination } => {
            ssh::run_check(tools, runner, &destination, stdout)
        }
        CommandAction::TailscaleStatus { https_port } => {
            tailscale::run_status(tools, runner, https_port, stdout)
        }
        CommandAction::TailscaleEnable { https_port } => {
            tailscale::run_enable(tools, runner, https_port, stdout)
        }
    }
}

fn report_error(stderr: &mut dyn Write, err: &CliError) {
    let _ = writeln!(stderr, "error: {}", err.message());
    if matches!(err, CliError::Usage(_)) {
        let _ = writeln!(stderr, "Run 'fovea-connect --help' for usage.");
    }
}

fn help_topic(topic: &str) -> Result<&'static str, CliError> {
    match topic {
        "ssh" => Ok(SSH_USAGE),
        "ssh-check" => Ok(SSH_CHECK_USAGE),
        "tailscale" => Ok(TAILSCALE_USAGE),
        "help" => Ok(GENERAL_USAGE),
        other => Err(CliError::usage(format!("unknown help topic {other:?}"))),
    }
}

fn parse_args(args: &[String]) -> Result<Parsed, CliError> {
    let Some((command, rest)) = args.split_first() else {
        return Err(CliError::usage("missing command"));
    };
    match command.as_str() {
        "-h" | "--help" => {
            if rest.is_empty() {
                Ok(Parsed::Help(GENERAL_USAGE))
            } else {
                Err(CliError::usage(format!(
                    "unexpected argument {:?} after '{command}'",
                    rest[0]
                )))
            }
        }
        "-V" | "--version" => {
            if rest.is_empty() {
                Ok(Parsed::Version)
            } else {
                Err(CliError::usage(format!(
                    "unexpected argument {:?} after '{command}'",
                    rest[0]
                )))
            }
        }
        "help" => match rest {
            [] => Ok(Parsed::Help(GENERAL_USAGE)),
            [topic] => help_topic(topic).map(Parsed::Help),
            _ => Err(CliError::usage("'help' takes at most one command name")),
        },
        "ssh" => parse_ssh(rest),
        "ssh-check" => parse_ssh_check(rest),
        "tailscale" => parse_tailscale(rest),
        other => Err(CliError::usage(format!("unknown command {other:?}"))),
    }
}

fn parse_ssh(args: &[String]) -> Result<Parsed, CliError> {
    let mut destination: Option<&str> = None;
    let mut local_port: Option<u16> = None;
    let mut options_ended = false;
    let mut index = 0;

    while index < args.len() {
        let arg = &args[index];
        index += 1;
        if !options_ended && arg == "--" {
            options_ended = true;
            continue;
        }
        if !options_ended && (arg == "-h" || arg == "--help") {
            return Ok(Parsed::Help(SSH_USAGE));
        }
        if !options_ended && arg.starts_with('-') && arg != "-" {
            if arg == "--local-port" {
                if local_port.is_some() {
                    return Err(CliError::usage(
                        "option '--local-port' specified more than once",
                    ));
                }
                let value = args
                    .get(index)
                    .ok_or_else(|| CliError::usage("option '--local-port' requires a value"))?;
                index += 1;
                local_port = Some(parse_port(value, "--local-port")?);
            } else if let Some(value) = arg.strip_prefix("--local-port=") {
                if local_port.is_some() {
                    return Err(CliError::usage(
                        "option '--local-port' specified more than once",
                    ));
                }
                local_port = Some(parse_port(value, "--local-port")?);
            } else {
                return Err(CliError::usage(format!("unknown option {arg:?} for 'ssh'")));
            }
            continue;
        }
        if destination.is_some() {
            return Err(CliError::usage(format!(
                "unexpected argument {arg:?} for 'ssh'"
            )));
        }
        destination = Some(arg);
    }

    let destination =
        destination.ok_or_else(|| CliError::usage("missing <destination> for 'ssh'"))?;
    validate_destination(destination)?;
    Ok(Parsed::Command(CommandAction::Ssh {
        destination: destination.to_owned(),
        local_port: local_port.unwrap_or(DEFAULT_LOCAL_PORT),
    }))
}

fn parse_ssh_check(args: &[String]) -> Result<Parsed, CliError> {
    let mut destination: Option<&str> = None;
    let mut options_ended = false;

    for arg in args {
        if !options_ended && arg == "--" {
            options_ended = true;
            continue;
        }
        if !options_ended && (arg == "-h" || arg == "--help") {
            return Ok(Parsed::Help(SSH_CHECK_USAGE));
        }
        if !options_ended && arg.starts_with('-') && arg != "-" {
            return Err(CliError::usage(format!(
                "unknown option {arg:?} for 'ssh-check'"
            )));
        }
        if destination.is_some() {
            return Err(CliError::usage(format!(
                "unexpected argument {arg:?} for 'ssh-check'"
            )));
        }
        destination = Some(arg);
    }

    let destination =
        destination.ok_or_else(|| CliError::usage("missing <destination> for 'ssh-check'"))?;
    validate_destination(destination)?;
    Ok(Parsed::Command(CommandAction::SshCheck {
        destination: destination.to_owned(),
    }))
}

fn parse_tailscale(args: &[String]) -> Result<Parsed, CliError> {
    let Some((action, rest)) = args.split_first() else {
        return Err(CliError::usage(
            "missing 'tailscale' action (expected 'status' or 'enable')",
        ));
    };
    match action.as_str() {
        "-h" | "--help" | "help" => {
            if rest.is_empty() {
                Ok(Parsed::Help(TAILSCALE_USAGE))
            } else {
                Err(CliError::usage(format!(
                    "unexpected argument {:?} after 'tailscale {action}'",
                    rest[0]
                )))
            }
        }
        "status" | "enable" => {
            let mut https_port: Option<u16> = None;
            let mut options_ended = false;
            let mut index = 0;
            while index < rest.len() {
                let arg = &rest[index];
                index += 1;
                if !options_ended && arg == "--" {
                    options_ended = true;
                    continue;
                }
                if !options_ended && (arg == "-h" || arg == "--help") {
                    return Ok(Parsed::Help(TAILSCALE_USAGE));
                }
                if !options_ended && arg.starts_with('-') && arg != "-" {
                    if arg == "--https-port" {
                        if https_port.is_some() {
                            return Err(CliError::usage(
                                "option '--https-port' specified more than once",
                            ));
                        }
                        let value = rest.get(index).ok_or_else(|| {
                            CliError::usage("option '--https-port' requires a value")
                        })?;
                        index += 1;
                        https_port = Some(parse_port(value, "--https-port")?);
                    } else if let Some(value) = arg.strip_prefix("--https-port=") {
                        if https_port.is_some() {
                            return Err(CliError::usage(
                                "option '--https-port' specified more than once",
                            ));
                        }
                        https_port = Some(parse_port(value, "--https-port")?);
                    } else {
                        return Err(CliError::usage(format!(
                            "unknown option {arg:?} for 'tailscale {action}'"
                        )));
                    }
                    continue;
                }
                return Err(CliError::usage(format!(
                    "unexpected argument {arg:?} for 'tailscale {action}'"
                )));
            }
            let port = https_port.unwrap_or(DEFAULT_HTTPS_PORT);
            if action == "status" {
                Ok(Parsed::Command(CommandAction::TailscaleStatus {
                    https_port: port,
                }))
            } else {
                Ok(Parsed::Command(CommandAction::TailscaleEnable {
                    https_port: port,
                }))
            }
        }
        other => Err(CliError::usage(format!(
            "unknown 'tailscale' action {other:?} (expected 'status' or 'enable')"
        ))),
    }
}

fn parse_port(value: &str, option: &str) -> Result<u16, CliError> {
    let invalid = || {
        CliError::usage(format!(
            "invalid value {value:?} for '{option}': expected an integer from 1 to 65535"
        ))
    };
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid());
    }
    let port: u16 = value.parse().map_err(|_| invalid())?;
    if port == 0 {
        return Err(invalid());
    }
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Parsed, CliError> {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        parse_args(&args)
    }

    #[test]
    fn parses_ssh_command_with_default_and_custom_port() {
        assert_eq!(
            parse(&["ssh", "alice@example.test"]).unwrap(),
            Parsed::Command(CommandAction::Ssh {
                destination: "alice@example.test".to_owned(),
                local_port: DEFAULT_LOCAL_PORT,
            })
        );
        for args in [
            &["ssh", "alice@example.test", "--local-port", "50123"][..],
            &["ssh", "--local-port=50123", "alice@example.test"][..],
            &["ssh", "--local-port", "50123", "--", "alice@example.test"][..],
        ] {
            assert_eq!(
                parse(args).unwrap(),
                Parsed::Command(CommandAction::Ssh {
                    destination: "alice@example.test".to_owned(),
                    local_port: 50123,
                }),
                "{args:?}"
            );
        }
    }

    #[test]
    fn parses_ssh_check_and_tailscale_commands() {
        assert_eq!(
            parse(&["ssh-check", "devbox"]).unwrap(),
            Parsed::Command(CommandAction::SshCheck {
                destination: "devbox".to_owned(),
            })
        );
        assert_eq!(
            parse(&["tailscale", "status"]).unwrap(),
            Parsed::Command(CommandAction::TailscaleStatus {
                https_port: DEFAULT_HTTPS_PORT,
            })
        );
        assert_eq!(
            parse(&["tailscale", "enable", "--https-port=8443"]).unwrap(),
            Parsed::Command(CommandAction::TailscaleEnable { https_port: 8443 })
        );
        assert_eq!(
            parse(&["tailscale", "status", "--https-port", "443"]).unwrap(),
            Parsed::Command(CommandAction::TailscaleStatus { https_port: 443 })
        );
    }

    #[test]
    fn help_and_version_flags_are_handled_without_commands() {
        assert_eq!(parse(&["--help"]).unwrap(), Parsed::Help(GENERAL_USAGE));
        assert_eq!(parse(&["-h"]).unwrap(), Parsed::Help(GENERAL_USAGE));
        assert_eq!(parse(&["help"]).unwrap(), Parsed::Help(GENERAL_USAGE));
        assert_eq!(parse(&["help", "ssh"]).unwrap(), Parsed::Help(SSH_USAGE));
        assert_eq!(
            parse(&["help", "ssh-check"]).unwrap(),
            Parsed::Help(SSH_CHECK_USAGE)
        );
        assert_eq!(
            parse(&["help", "tailscale"]).unwrap(),
            Parsed::Help(TAILSCALE_USAGE)
        );
        assert_eq!(parse(&["ssh", "--help"]).unwrap(), Parsed::Help(SSH_USAGE));
        assert_eq!(
            parse(&["ssh-check", "-h"]).unwrap(),
            Parsed::Help(SSH_CHECK_USAGE)
        );
        assert_eq!(
            parse(&["tailscale", "--help"]).unwrap(),
            Parsed::Help(TAILSCALE_USAGE)
        );
        assert_eq!(
            parse(&["tailscale", "status", "--help"]).unwrap(),
            Parsed::Help(TAILSCALE_USAGE)
        );
        assert_eq!(parse(&["--version"]).unwrap(), Parsed::Version);
        assert_eq!(parse(&["-V"]).unwrap(), Parsed::Version);
    }

    #[test]
    fn rejects_unknown_commands_options_topics_and_extra_arguments() {
        for args in [
            &["frobnicate"][..],
            &["help", "nope"][..],
            &["help", "ssh", "extra"][..],
            &["--help", "extra"][..],
            &["--version", "extra"][..],
            &["ssh"][..],
            &["ssh", "a", "b"][..],
            &["ssh", "devbox", "--local-port"][..],
            &["ssh", "devbox", "--local-port", "1", "--local-port", "2"][..],
            &["ssh", "devbox", "--local-port=1", "--local-port=2"][..],
            &["ssh", "--bogus", "devbox"][..],
            &["ssh", "-oProxyCommand=calc"][..],
            &["ssh", "--", "-oProxyCommand=calc"][..],
            &["ssh-check"][..],
            &["ssh-check", "a", "b"][..],
            &["ssh-check", "-oProxyCommand=calc"][..],
            &["ssh-check", "--", "-oProxyCommand=calc"][..],
            &["tailscale"][..],
            &["tailscale", "frobnicate"][..],
            &["tailscale", "status", "extra"][..],
            &["tailscale", "enable", "--https-port"][..],
            &["tailscale", "enable", "--https-port", "1", "--https-port=2"][..],
            &["tailscale", "enable", "--https-port", "0"][..],
            &["tailscale", "enable", "--bogus"][..],
        ] {
            let err = parse(args).expect_err(&format!("expected usage error for {args:?}"));
            assert_eq!(err.exit_code(), 2, "{args:?}: {err}");
        }
    }

    #[test]
    fn validates_port_values_strictly() {
        for value in [
            "0", "65536", "-1", "abc", "", " 443", "443 ", "+443", "4_43", "1.5",
        ] {
            let err = parse_port(value, "--https-port").unwrap_err();
            assert_eq!(err.exit_code(), 2, "{value:?}");
            assert!(err.message().contains("1 to 65535"), "{value:?}: {err}");
        }
        assert_eq!(parse_port("1", "--https-port").unwrap(), 1);
        assert_eq!(parse_port("65535", "--https-port").unwrap(), 65535);
        assert_eq!(parse_port("00443", "--https-port").unwrap(), 443);
    }

    #[test]
    fn usage_text_documents_commands_ports_and_security() {
        for needle in [
            "fovea-connect ssh <destination>",
            "fovea-connect ssh-check <destination>",
            "fovea-connect tailscale status",
            "fovea-connect tailscale enable",
            "127.0.0.1:47831",
            "/ws",
            "Host key verification",
            "never through a shell",
            "refuses any existing mapping",
            "token",
        ] {
            assert!(GENERAL_USAGE.contains(needle), "missing {needle:?}");
        }
        assert!(SSH_USAGE.contains("--local-port"));
        assert!(SSH_CHECK_USAGE.contains("-W 127.0.0.1:47831"));
        assert!(TAILSCALE_USAGE.contains("--https-port"));
        assert!(TAILSCALE_USAGE.contains("never overwritten"));
    }
}
