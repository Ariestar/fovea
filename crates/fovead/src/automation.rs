//! Bounded trusted automations: configured verification commands and read-only forge checks.

use std::ffi::OsString;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use fovea_store::sha256_hex;
use serde::{Deserialize, Serialize};

use crate::workspace::exec::{self, ExecRequest};

pub(crate) const COMMAND_VERIFY_CAPABILITY: &str = "command.verify";
pub(crate) const FORGE_INSPECT_CAPABILITY: &str = "forge.inspect";
const AUTOMATION_SCHEMA_VERSION: u32 = 1;
const MAX_AUTOMATION_OUTPUT: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CommandReport {
    pub(crate) schema_version: u32,
    pub(crate) exit_code: i32,
    pub(crate) stdout_digest: String,
    pub(crate) stderr_digest: String,
    pub(crate) stdout_truncated: bool,
    pub(crate) stderr_truncated: bool,
    pub(crate) conditions: std::collections::BTreeMap<String, bool>,
}

pub(crate) fn run_verification_command(
    repository: &Path,
    program: &Path,
    args: &[String],
    timeout: Duration,
    conditions: std::collections::BTreeMap<String, bool>,
) -> Result<CommandReport> {
    ensure!(
        program.is_absolute(),
        "verification program must be an absolute path"
    );
    let output = exec::run(ExecRequest {
        program: program.to_str().context("program path is not UTF-8")?,
        args: args.iter().map(OsString::from).collect(),
        cwd: Some(repository),
        env: &[("GIT_TERMINAL_PROMPT", "0"), ("GIT_OPTIONAL_LOCKS", "0")],
        output_limit: MAX_AUTOMATION_OUTPUT,
        timeout,
        label: "configured verification command",
    })?;
    ensure!(
        output.success(),
        "{}",
        output.failure_message("configured verification command")
    );
    Ok(CommandReport {
        schema_version: AUTOMATION_SCHEMA_VERSION,
        exit_code: output.exit_code().context("command has no exit code")?,
        stdout_digest: format!("sha256:{}", sha256_hex(&output.stdout)),
        stderr_digest: format!("sha256:{}", sha256_hex(&output.stderr)),
        stdout_truncated: output.stdout_truncated,
        stderr_truncated: output.stderr_truncated,
        conditions,
    })
}
