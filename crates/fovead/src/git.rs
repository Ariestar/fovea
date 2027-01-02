//! Shared Git command execution policy for workspace operations and the worker.

use std::ffi::OsString;
use std::path::Path;
use std::time::Duration;

use anyhow::{Result, ensure};

use crate::workspace::exec::{self, CommandOutput, ExecRequest};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum GitMode {
    ReadOnly,
    Write,
}

pub(crate) fn run(
    root: &Path,
    args: &[&str],
    mode: GitMode,
    output_limit: usize,
    timeout: Duration,
    label: &str,
) -> Result<CommandOutput> {
    let mut full_args: Vec<OsString> = vec!["-c".into(), "core.quotepath=false".into()];
    // Limit literal matching to path-taking calls. Git stash builds its own pathspecs.
    if args.contains(&"--") {
        full_args.push("--literal-pathspecs".into());
    }
    full_args.extend(args.iter().map(OsString::from));
    let env: &[(&str, &str)] = match mode {
        GitMode::ReadOnly => &[
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_NO_REPLACE_OBJECTS", "1"),
        ],
        GitMode::Write => &[("GIT_TERMINAL_PROMPT", "0")],
    };
    exec::run(ExecRequest {
        program: "git",
        args: full_args,
        cwd: Some(root),
        env,
        output_limit,
        timeout,
        label,
    })
}

/// Runs a Git command and rejects timeout or truncation.
pub(crate) fn complete(
    root: &Path,
    args: &[&str],
    mode: GitMode,
    output_limit: usize,
    timeout: Duration,
    label: &str,
) -> Result<CommandOutput> {
    let output = run(root, args, mode, output_limit, timeout, label)?;
    ensure!(
        !output.timed_out && !output.truncated(),
        "{}",
        output.failure_message(label)
    );
    Ok(output)
}
