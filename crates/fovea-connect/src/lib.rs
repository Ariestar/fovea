//! Connect clients to an existing `fovead` instance over SSH local port
//! forwarding or Tailscale Serve.
//!
//! This crate backs the long-lived `fovea-connect` CLI. It never deploys a
//! server, never writes tokens and never weakens SSH host key verification.
#![forbid(unsafe_code)]

mod cli;
mod command;
mod error;
mod ssh;
mod tailscale;

use std::env;

pub use cli::run;
pub use command::{CommandOutcome, CommandRunner, CommandSpec, RunMode, SystemCommandRunner};
pub use error::CliError;

/// `fovea-connect` version reported by `--version`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Address `fovead` listens on (loopback only) on the host that runs it.
pub const FOVEAD_HOST: &str = "127.0.0.1";
/// Port `fovead` listens on.
pub const FOVEAD_PORT: u16 = 47831;
/// WebSocket path served by `fovead`.
pub const FOVEAD_WS_PATH: &str = "/ws";
/// Local URL that Tailscale Serve proxies to; matches `fovead`'s loopback listener.
pub const FOVEAD_PROXY_URL: &str = "http://127.0.0.1:47831";
/// Default local port for the SSH forward.
pub const DEFAULT_LOCAL_PORT: u16 = FOVEAD_PORT;
/// Default Tailscale Serve HTTPS port.
pub const DEFAULT_HTTPS_PORT: u16 = 443;
/// Overrides the `ssh` executable. Treated as one executable path, never split or shell-expanded.
pub const SSH_ENV: &str = "FOVEA_CONNECT_SSH";
/// Overrides the `tailscale` executable. Treated as one executable path, never split or shell-expanded.
pub const TAILSCALE_ENV: &str = "FOVEA_CONNECT_TAILSCALE";

/// External executables the CLI drives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tools {
    pub ssh: String,
    pub tailscale: String,
}

impl Tools {
    pub fn from_env() -> Self {
        Self::from_lookup(|key| env::var(key).ok())
    }

    fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let ssh = lookup(SSH_ENV)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "ssh".to_owned());
        let tailscale = lookup(TAILSCALE_ENV)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "tailscale".to_owned());
        Self { ssh, tailscale }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_url_matches_loopback_listener() {
        assert_eq!(
            FOVEAD_PROXY_URL,
            format!("http://{FOVEAD_HOST}:{FOVEAD_PORT}")
        );
        assert_eq!(FOVEAD_WS_PATH, "/ws");
        assert_eq!(DEFAULT_LOCAL_PORT, 47831);
        assert_eq!(DEFAULT_HTTPS_PORT, 443);
    }

    #[test]
    fn tools_default_to_path_names_and_accept_single_executable_overrides() {
        assert_eq!(
            Tools::from_lookup(|_| None),
            Tools {
                ssh: "ssh".to_owned(),
                tailscale: "tailscale".to_owned(),
            }
        );
        assert_eq!(
            Tools::from_lookup(|key| (key == SSH_ENV).then(|| "/opt/OpenSSH/ssh".to_owned())),
            Tools {
                ssh: "/opt/OpenSSH/ssh".to_owned(),
                tailscale: "tailscale".to_owned(),
            }
        );
        assert_eq!(
            Tools::from_lookup(|key| (key == TAILSCALE_ENV).then(|| "  ".to_owned())),
            Tools {
                ssh: "ssh".to_owned(),
                tailscale: "tailscale".to_owned(),
            }
        );
    }
}
