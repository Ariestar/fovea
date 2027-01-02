//! Shared Git forge provider selection, read-only queries and PR status mapping.

use std::ffi::OsString;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

use crate::git::{self, GitMode};
use crate::workspace::exec::{self, ExecRequest};
use crate::workspace::git_repo;

const MAX_STATUS_OUTPUT: usize = 1024 * 1024;
const STATUS_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_AUTOMATION_OUTPUT: usize = 256 * 1024;
const FORGE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForgeProvider {
    GitCafe,
    GitHub,
}

impl ForgeProvider {
    pub(crate) fn from_config(value: &str) -> Result<Self> {
        match value {
            "gitcafe" => Ok(Self::GitCafe),
            "github" => Ok(Self::GitHub),
            _ => bail!("unsupported forge provider"),
        }
    }

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::GitCafe => "gitcafe",
            Self::GitHub => "github",
        }
    }
}

fn detect_provider(root: &Path) -> ForgeProvider {
    let inspect = |args: &[&str]| {
        git::complete(
            root,
            args,
            GitMode::ReadOnly,
            64 * 1024,
            Duration::from_secs(10),
            "git inspect",
        )
    };
    if inspect(&["remote", "get-url", "cafe"]).is_ok_and(|output| output.status.success()) {
        return ForgeProvider::GitCafe;
    }
    if let Ok(output) = inspect(&["remote", "get-url", "origin"]) {
        let url = String::from_utf8_lossy(&output.stdout).to_lowercase();
        if url.contains("github.com") {
            return ForgeProvider::GitHub;
        }
    }
    ForgeProvider::GitCafe
}

fn count_checks(entries: &[Value]) -> (u32, u32, u32, u32, u32, Vec<Value>) {
    let (mut pending, mut failing, mut successful, mut skipped) = (0, 0, 0, 0);
    let mut contexts = Vec::new();
    for item in entries {
        let Some(object) = item.as_object() else {
            continue;
        };
        let name = object
            .get("name")
            .or_else(|| object.get("context"))
            .and_then(Value::as_str)
            .unwrap_or("check");
        let raw = object
            .get("bucket")
            .or_else(|| object.get("conclusion"))
            .or_else(|| object.get("state"))
            .or_else(|| object.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("pending");
        let normalized = raw.to_ascii_uppercase();
        let bucket = if matches!(
            normalized.as_str(),
            "SUCCESS" | "PASS" | "PASSED" | "NEUTRAL"
        ) {
            successful += 1;
            "successful"
        } else if matches!(normalized.as_str(), "SKIPPED" | "SKIPPING") {
            skipped += 1;
            "skipped"
        } else if matches!(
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
            failing += 1;
            "failing"
        } else {
            pending += 1;
            "pending"
        };
        contexts.push(json!({ "name": name, "state": bucket, "raw": raw }));
    }
    (
        pending,
        failing,
        successful,
        skipped,
        pending + failing + successful + skipped,
        contexts,
    )
}

pub(crate) fn pr_status(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let provider = detect_provider(root);
    let (program, args): (&str, Vec<OsString>) = if provider == ForgeProvider::GitHub {
        (
            "gh",
            [
                "pr",
                "view",
                "--json",
                "number,title,body,state,url,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,headRefName,baseRefName,author,additions,deletions,changedFiles,commits,files,headRepository,headRepositoryOwner",
            ]
            .into_iter()
            .map(OsString::from)
            .collect(),
        )
    } else {
        (
            "cafe",
            [
                "pr",
                "status",
                "--format",
                "json",
                "--agent",
                "--no-input",
                "--no-browser",
                "--no-update-check",
            ]
            .into_iter()
            .map(OsString::from)
            .collect(),
        )
    };
    let output = match exec::run(exec::ExecRequest {
        program,
        args,
        cwd: Some(root),
        env: &[],
        output_limit: MAX_STATUS_OUTPUT,
        timeout: STATUS_TIMEOUT,
        label: "forge read-only query",
    }) {
        Ok(output) => output,
        Err(error) => {
            return Ok(json!({
                "available": false,
                "provider": provider.id(),
                "detail": format!("{error:#}"),
            }));
        }
    };
    if !output.success() {
        return Ok(json!({
            "available": false,
            "provider": provider.id(),
            "detail": output.failure_message("forge").trim().to_owned(),
        }));
    }
    ensure!(!output.truncated(), "forge response truncated");
    let payload: Value =
        serde_json::from_slice(&output.stdout).context("forge returned invalid JSON")?;
    if provider == ForgeProvider::GitHub {
        let object = payload
            .as_object()
            .context("unexpected GitHub PR status shape")?;
        let rollup = object
            .get("statusCheckRollup")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let (pending, failing, successful, skipped, total, contexts) = count_checks(rollup);
        return Ok(json!({
            "available": true,
            "provider": provider.id(),
            "repository": Value::Null,
            "branch": object.get("headRefName").cloned().unwrap_or(Value::Null),
            "number": object.get("number").cloned().unwrap_or(Value::Null),
            "title": object.get("title").cloned().unwrap_or(Value::Null),
            "body": object.get("body").cloned().unwrap_or(Value::Null),
            "baseRefName": object.get("baseRefName").cloned().unwrap_or(Value::Null),
            "author": object.get("author").and_then(|value| value.get("login")).cloned().unwrap_or(Value::Null),
            "additions": object.get("additions").cloned().unwrap_or(Value::Null),
            "deletions": object.get("deletions").cloned().unwrap_or(Value::Null),
            "changedFiles": object.get("changedFiles").cloned().unwrap_or(Value::Null),
            "commits": object.get("commits").and_then(Value::as_array).map_or(Value::Null, |items| json!(items.len())),
            "commitList": object.get("commits").and_then(Value::as_array).map(|items| items.iter().take(20).map(|item| json!({
                "oid": item.get("oid").and_then(Value::as_str).unwrap_or(""),
                "subject": item.get("messageHeadline").and_then(Value::as_str).unwrap_or(""),
            })).collect::<Vec<_>>()).unwrap_or_default(),
            "files": object.get("files").and_then(Value::as_array).map(|items| items.iter().take(30).map(|item| json!({
                "path": item.get("path").and_then(Value::as_str).unwrap_or(""),
                "additions": item.get("additions").and_then(Value::as_u64).unwrap_or(0),
                "deletions": item.get("deletions").and_then(Value::as_u64).unwrap_or(0),
                "changeType": item.get("changeType").and_then(Value::as_str).unwrap_or(""),
            })).collect::<Vec<_>>()).unwrap_or_default(),
            "repository": match (object.get("headRepositoryOwner").and_then(|value| value.get("login")).and_then(Value::as_str), object.get("headRepository").and_then(|value| value.get("name")).and_then(Value::as_str)) {
                (Some(owner), Some(name)) => json!(format!("{owner}/{name}")),
                _ => Value::Null,
            },
            "url": object.get("url").cloned().unwrap_or(Value::Null),
            "mergeState": object
                .get("mergeStateStatus")
                .or_else(|| object.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("unknown"),
            "mergeable": object.get("mergeable").cloned().unwrap_or(Value::Null),
            "reviewDecision": object.get("reviewDecision").cloned().unwrap_or(Value::Null),
            "reasons": [],
            "headOid": Value::Null,
            "checks": {
                "pending": pending, "failing": failing, "successful": successful,
                "skipped": skipped, "total": total, "contexts": contexts,
            },
        }));
    }
    let data = payload.get("data").unwrap_or(&payload);
    let merge = data.get("merge").unwrap_or(data);
    let checks = data.get("checks");
    let contexts = checks
        .and_then(|value| value.get("contexts"))
        .or_else(|| checks.and_then(|value| value.get("items")))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let (pending, failing, successful, skipped, total, normalized_contexts) =
        count_checks(contexts);
    let reasons: Vec<Value> = merge
        .get("reasons")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| {
                    if let Some(text) = item.as_str() {
                        json!({ "code": text, "message": text })
                    } else {
                        json!({
                            "code": item.get("code").and_then(Value::as_str).unwrap_or("reason"),
                            "message": item.get("message").and_then(Value::as_str).unwrap_or(""),
                        })
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let context = payload.get("context");
    Ok(json!({
        "available": true,
        "provider": provider.id(),
        "repository": context.and_then(|value| value.get("repository")).cloned().unwrap_or(Value::Null),
        "branch": context.and_then(|value| value.get("branch")).cloned().unwrap_or(Value::Null),
        "number": Value::Null,
        "title": Value::Null,
        "url": Value::Null,
        "mergeState": merge.get("state").and_then(Value::as_str).unwrap_or("unknown"),
        "mergeable": merge.get("permitted").cloned().unwrap_or(Value::Null),
        "reviewDecision": Value::Null,
        "reasons": reasons,
        "headOid": data.get("headOid").cloned().unwrap_or(Value::Null),
        "checks": {
            "pending": pending, "failing": failing, "successful": successful,
            "skipped": skipped, "total": total, "contexts": normalized_contexts,
        },
    }))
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
    let provider = match provider {
        Some(value) => ForgeProvider::from_config(value)?,
        None => detect_provider(repository),
    };
    let (command, pull, kind) = match condition {
        ForgeCondition::PrMerged(pull) => ("view", pull, ForgeKind::Merged),
        ForgeCondition::ChecksPassed(pull) => ("checks", pull, ForgeKind::Checks),
    };
    let (program, mut args): (&str, Vec<OsString>) = if provider == ForgeProvider::GitHub {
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
    if provider == ForgeProvider::GitCafe {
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
        label: "GitCafe read-only query",
    })
    .context("failed to run the cafe CLI for read-only forge observation")?;
    let pending_or_failed_checks = provider == ForgeProvider::GitHub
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
    use super::*;
    use serde_json::json;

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
