use std::io;
use std::process::{Command, Stdio};

use crate::error::CliError;

/// An executable plus its exact argv. Commands are never passed through a shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
}

impl CommandSpec {
    pub fn new<I, S>(program: impl Into<String>, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            program: program.into(),
            args: args.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunMode {
    /// Capture stdout/stderr and close stdin. Used for read-only probes and status queries.
    Capture,
    /// Inherit stdio so interactive prompts (host keys, passphrases, 2FA) still work.
    Inherit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutcome {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl CommandOutcome {
    pub fn status_description(&self) -> String {
        match self.code {
            Some(code) => format!("exit code {code}"),
            None => "terminated by signal".to_owned(),
        }
    }

    /// stderr when present, otherwise stdout; both trimmed for inclusion in an error.
    pub fn diagnostic(&self) -> String {
        let stderr = self.stderr.trim();
        if stderr.is_empty() {
            self.stdout.trim().to_owned()
        } else {
            stderr.to_owned()
        }
    }
}

pub trait CommandRunner {
    fn run(&self, spec: &CommandSpec, mode: RunMode) -> io::Result<CommandOutcome>;
}

/// Real process runner: spawns the executable directly with argv.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemCommandRunner;

impl CommandRunner for SystemCommandRunner {
    fn run(&self, spec: &CommandSpec, mode: RunMode) -> io::Result<CommandOutcome> {
        match mode {
            RunMode::Capture => {
                let output = Command::new(&spec.program)
                    .args(&spec.args)
                    .stdin(Stdio::null())
                    .output()?;
                Ok(CommandOutcome {
                    success: output.status.success(),
                    code: output.status.code(),
                    stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
                })
            }
            RunMode::Inherit => {
                let status = Command::new(&spec.program).args(&spec.args).status()?;
                Ok(CommandOutcome {
                    success: status.success(),
                    code: status.code(),
                    stdout: String::new(),
                    stderr: String::new(),
                })
            }
        }
    }
}

pub(crate) fn spawn_failure(
    label: &str,
    program: &str,
    env_var: &str,
    err: &io::Error,
) -> CliError {
    let mut message = format!("failed to start {label} executable {program:?}: {err}");
    if err.kind() == io::ErrorKind::NotFound {
        message.push_str(&format!(
            " (is {label} installed and on PATH? or set {env_var} to its executable)"
        ));
    }
    CliError::runtime(message)
}

pub(crate) fn failure_message(context: &str, outcome: &CommandOutcome) -> String {
    let status = outcome.status_description();
    let detail = outcome.diagnostic();
    if detail.is_empty() {
        format!("{context} ({status})")
    } else {
        format!("{context} ({status}): {detail}")
    }
}
