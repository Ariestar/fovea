//! Bounded trusted automations: configured verification commands and read-only forge checks.

use std::ffi::OsString;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use fovea_store::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::workspace::exec::{self, ExecRequest};

pub(crate) const COMMAND_VERIFY_CAPABILITY: &str = "command.verify";
pub(crate) const FORGE_INSPECT_CAPABILITY: &str = "forge.inspect";
const AUTOMATION_SCHEMA_VERSION: u32 = 1;
const MAX_AUTOMATION_OUTPUT: usize = 256 * 1024;
const FORGE_TIMEOUT: Duration = Duration::from_secs(60);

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
        cancel: None,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForgeCondition {
    PrMerged(u64),
    ChecksPassed(u64),
}

pub(crate) fn parse_forge_condition_key(key: &str) -> Option<ForgeCondition> {
    let mut parts = key.split(':');
    if parts.next()? != "forge" {
        return None;
    }
    let condition = parts.next()?;
    let number = |value: &str| value.parse::<u64>().ok().filter(|n| *n > 0);
    match condition {
        "pr" => {
            let pull = number(parts.next()?)?;
            (parts.next()? == "merged").then_some(ForgeCondition::PrMerged(pull))
        }
        "checks" => {
            let pull = number(parts.next()?)?;
            parts
                .next()
                .is_none()
                .then_some(ForgeCondition::ChecksPassed(pull))
        }
        _ => None,
    }
}

pub(crate) struct ForgeObservation {
    pub(crate) satisfied: bool,
    pub(crate) detail: String,
}

/// Reads PR or check state through the installed GitCafe CLI. Never updates a forge resource.
pub(crate) fn observe_forge(
    repository: &Path,
    forge_repository: Option<&str>,
    provider: Option<&str>,
    condition: ForgeCondition,
) -> Result<ForgeObservation> {
    let provider = provider.unwrap_or("gitcafe");
    ensure!(
        matches!(provider, "gitcafe" | "github"),
        "unsupported forge provider"
    );
    let (command, pull, kind) = match condition {
        ForgeCondition::PrMerged(pull) => ("view", pull, ForgeKind::Merged),
        ForgeCondition::ChecksPassed(pull) => ("checks", pull, ForgeKind::Checks),
    };
    let (program, mut args): (&str, Vec<OsString>) = if provider == "github" {
        if command == "view" {
            (
                "gh",
                vec![
                    "pr".into(),
                    "view".into(),
                    pull.to_string().into(),
                    "--json".into(),
                    "state,mergedAt".into(),
                ],
            )
        } else {
            (
                "gh",
                vec![
                    "pr".into(),
                    "checks".into(),
                    pull.to_string().into(),
                    "--json".into(),
                    "bucket,state,name".into(),
                ],
            )
        }
    } else if command == "view" {
        (
            "cafe",
            vec!["pr".into(), "view".into(), pull.to_string().into()],
        )
    } else {
        (
            "cafe",
            vec![
                "check".into(),
                "list".into(),
                "--pr".into(),
                pull.to_string().into(),
            ],
        )
    };
    if let Some(name) = forge_repository {
        args.push("--repo".into());
        args.push(name.into());
    }
    if provider == "gitcafe" {
        args.extend(
            [
                "--format",
                "json",
                "--agent",
                "--no-input",
                "--no-browser",
                "--no-update-check",
            ]
            .into_iter()
            .map(OsString::from),
        );
    }
    let output = exec::run(ExecRequest {
        program,
        args,
        cwd: Some(repository),
        env: &[],
        output_limit: MAX_AUTOMATION_OUTPUT,
        timeout: FORGE_TIMEOUT,
        cancel: None,
        label: "GitCafe read-only query",
    })
    .context("failed to run the cafe CLI for read-only forge observation")?;
    let pending_or_failed_checks = provider == "github"
        && matches!(kind, ForgeKind::Checks)
        && matches!(output.exit_code(), Some(1 | 8));
    ensure!(
        output.success() || pending_or_failed_checks,
        "{}",
        output.failure_message("GitCafe read-only query")
    );
    ensure!(
        !output.stdout_truncated,
        "GitCafe response exceeds the observation budget"
    );
    let payload: Value =
        serde_json::from_slice(&output.stdout).context("GitCafe returned invalid JSON")?;
    match kind {
        ForgeKind::Merged => merged_from_json(&payload, pull),
        ForgeKind::Checks => checks_from_json(&payload, pull),
    }
}

enum ForgeKind {
    Merged,
    Checks,
}

fn payload_object(payload: &Value) -> Result<&serde_json::Map<String, Value>> {
    let data = payload.get("data").unwrap_or(payload);
    let candidate = data
        .get("resource")
        .or_else(|| data.get("pr"))
        .or_else(|| data.get("pull"))
        .unwrap_or(data);
    candidate.as_object().context("unexpected forge JSON shape")
}

fn merged_from_json(payload: &Value, pull: u64) -> Result<ForgeObservation> {
    let object = payload_object(payload)?;
    if let Some(state) = object.get("state").and_then(Value::as_str) {
        return match state.to_ascii_uppercase().as_str() {
            "MERGED" => Ok(ForgeObservation {
                satisfied: true,
                detail: format!("PR #{pull} is merged"),
            }),
            "OPEN" | "CLOSED" => Ok(ForgeObservation {
                satisfied: false,
                detail: format!("PR #{pull} is {state}"),
            }),
            _ => bail!("unrecognized GitCafe PR state '{state}'"),
        };
    }
    if let Some(merged) = object.get("merged").and_then(Value::as_bool) {
        return Ok(ForgeObservation {
            satisfied: merged,
            detail: format!("PR #{pull} merged={merged}"),
        });
    }
    if let Some(merged_at) = object.get("mergedAt") {
        let merged = !merged_at.is_null();
        return Ok(ForgeObservation {
            satisfied: merged,
            detail: format!("PR #{pull} merged={merged}"),
        });
    }
    bail!("GitCafe PR response has no recognized merge state")
}

fn check_passed(item: &Value) -> Result<bool> {
    let object = item.as_object().context("check entry is not an object")?;
    for key in ["bucket", "state", "conclusion", "status"] {
        if let Some(value) = object.get(key).and_then(Value::as_str) {
            let normalized = value.to_ascii_uppercase();
            if matches!(
                normalized.as_str(),
                "SUCCESS" | "SKIPPED" | "SKIPPING" | "NEUTRAL" | "PASS" | "PASSED"
            ) {
                return Ok(true);
            }
            if matches!(
                normalized.as_str(),
                "FAILURE"
                    | "FAILED"
                    | "ERROR"
                    | "CANCELLED"
                    | "TIMED_OUT"
                    | "ACTION_REQUIRED"
                    | "STARTUP_FAILURE"
                    | "FAIL"
            ) {
                return Ok(false);
            }
            if matches!(
                normalized.as_str(),
                "PENDING"
                    | "QUEUED"
                    | "IN_PROGRESS"
                    | "WAITING"
                    | "EXPECTED"
                    | "REQUESTED"
                    | "COMPLETED"
            ) {
                // A completed status without a conclusion is pending, not passed.
                if key == "status" && normalized == "COMPLETED" {
                    return Ok(object
                        .get("conclusion")
                        .and_then(Value::as_str)
                        .is_some_and(|value| {
                            matches!(
                                value.to_ascii_uppercase().as_str(),
                                "SUCCESS" | "SKIPPED" | "NEUTRAL"
                            )
                        }));
                }
                return Ok(false);
            }
            bail!("unrecognized GitCafe check {key} '{value}'");
        }
    }
    bail!("GitCafe check entry has no recognized state")
}

fn checks_from_json(payload: &Value, pull: u64) -> Result<ForgeObservation> {
    let entries = if let Some(array) = payload.as_array() {
        array
    } else {
        let object = payload_object(payload)?;
        object
            .get("checks")
            .and_then(Value::as_array)
            .or_else(|| object.get("items").and_then(Value::as_array))
            .or_else(|| object.get("checkRuns").and_then(Value::as_array))
            .context("GitCafe checks response has no checks array")?
    };
    if entries.is_empty() {
        return Ok(ForgeObservation {
            satisfied: false,
            detail: format!("PR #{pull} has no checks"),
        });
    }
    let mut passed = 0usize;
    for item in entries {
        if check_passed(item)? {
            passed += 1;
        }
    }
    let satisfied = passed == entries.len();
    Ok(ForgeObservation {
        satisfied,
        detail: format!("PR #{pull} checks passed {passed}/{}", entries.len()),
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn forge_condition_grammar_is_bounded() {
        assert_eq!(
            parse_forge_condition_key("forge:pr:42:merged"),
            Some(ForgeCondition::PrMerged(42))
        );
        assert_eq!(
            parse_forge_condition_key("forge:checks:7"),
            Some(ForgeCondition::ChecksPassed(7))
        );
        assert_eq!(parse_forge_condition_key("forge:pr:0:merged"), None);
        assert_eq!(parse_forge_condition_key("forge:pr:x:merged"), None);
        assert_eq!(parse_forge_condition_key("forge:checks:7:passed"), None);
    }

    #[test]
    fn parses_stable_merge_and_check_states_without_silent_defaults() {
        let merged = merged_from_json(&json!({"state": "MERGED"}), 3).unwrap();
        assert!(merged.satisfied);
        let open = merged_from_json(&json!({"pr": {"state": "OPEN"}}), 3).unwrap();
        assert!(!open.satisfied);
        assert!(merged_from_json(&json!({"unexpected": true}), 3).is_err());
        let passed =
            checks_from_json(&json!([{"state": "SUCCESS"}, {"bucket": "pass"}]), 3).unwrap();
        assert!(passed.satisfied);
        let pending = checks_from_json(&json!({"checks": [{"status": "IN_PROGRESS"}]}), 3).unwrap();
        assert!(!pending.satisfied);
        assert!(checks_from_json(&json!([]), 3).is_ok());
        assert!(checks_from_json(&json!({"state": "unknown"}), 3).is_err());
    }
}
