//! Bounded, read-only Git worker for conditional instructions.
//!
//! This module is the vertical execution path between the trusted
//! [`fovea_scheduler::Scheduler`] API and real local Git observations. It is a
//! deliberately small, fixed tool:
//!
//! - **Real conditions**: observed condition keys are limited to
//!   `git:branch:<branch>` and `git:commit:<hex-or-abbrev-sha>`, evaluated
//!   against the worker's configured local repository. Observations are
//!   reported through `instructions.resolveCondition`.
//! - **Explicit bounded authorization**: the worker only claims instructions
//!   whose `requiredCapability` equals its configured capability
//!   ([`GIT_INSPECT_CAPABILITY`]), and the daemon only grants that capability
//!   from an explicit `grants` entry in `fovead.json` (via the trusted host
//!   API). The worker never grants permissions itself and instructions without
//!   a matching capability are left untouched.
//! - **Actual read-only execution**: the tool runs only fixed `git` builtins
//!   (`rev-parse`, `symbolic-ref`) through direct argv (no shell), against the
//!   configured directory. Instructions cannot supply commands, arguments, or
//!   executable paths.
//! - **Versioned artifacts**: each attempt reports an immutable, digest-bound
//!   artifact (`git-inspect-<instructionId>`) whose content is stored
//!   content-addressed under `<dataDir>/worker-artifacts/sha256/`.
//! - **Independent acceptance**: [`GitVerifier`] is separate from execution.
//!   It re-reads the persisted artifact content, recomputes its SHA-256 digest,
//!   and independently re-observes `HEAD`, the current branch, and every Git
//!   condition dependency before recording a verdict with the trusted host API.
//!   Unknown acceptance criteria fail closed instead of being treated as passed.
//! - **Retry recovery**: any failure after a claim is recorded with
//!   `instructions.failAttempt`; retry budget and restart recovery stay owned by
//!   the scheduler, so an interrupted attempt is never treated as complete.
//! - **Attention return**: worker outcomes are visible only through the
//!   scheduler's derived `attention.list` (missing permission and failed
//!   conditions are `needsHuman`; completed/failed work is `settled`). There is
//!   no second task table.
//!
//! Supported acceptance criterion ids for this capability:
//!
//! - `head`: artifact's `head` equals the repository's current `HEAD` commit.
//! - `branch`: artifact's `branch` equals the checked-out branch (`null` when
//!   detached).
//! - `conditions`: artifact's recorded Git condition observations exactly match
//!   the instruction's Git condition dependencies, all are `true`, and every
//!   condition is still satisfied when independently re-observed. Unsupported
//!   (non-Git) condition dependencies fail this criterion.
//! - `digest`: the persisted content's SHA-256 equals both the recorded
//!   artifact digest and its content-addressed content reference.
//!
//! Unknown criterion ids receive a `passed: false` verdict.

use crate::workspace::exec::{self, CommandOutput, ExecRequest};
use fovea_store::sha256_hex;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use fovea_scheduler::{
    AcceptanceReport, ArtifactView, AttemptView, ConditionState, CriterionResult, Dependency,
    DependencyState, DependencyStatus, InstructionView, Scheduler, Status,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::automation::{
    self, CommandReport, ForgeCondition, parse_forge_condition_key, run_verification_command,
};
use crate::config::WorkerProfile;

pub(crate) const GIT_INSPECT_CAPABILITY: &str = "git.inspect";

/// Identifier recorded on acceptance records produced by the independent
/// verifier.
pub(crate) const GIT_VERIFIER_ID: &str = "fovead-git-verifier";

const DEFAULT_POLL_INTERVAL_MS: u64 = 500;
const ARTIFACT_DIR: &str = "worker-artifacts";
const ARTIFACT_SUBDIR: &str = "sha256";
const CONTENT_REF_PREFIX: &str = "worker-artifacts/sha256/";
const REPORT_SCHEMA_VERSION: u32 = 1;
const SUPPORTED_CRITERIA: [&str; 4] = ["head", "branch", "conditions", "digest"];

/// Whether `capability` is implemented by a built-in bounded worker tool.
pub(crate) fn is_supported_capability(capability: &str) -> bool {
    matches!(
        capability,
        GIT_INSPECT_CAPABILITY
            | automation::COMMAND_VERIFY_CAPABILITY
            | automation::FORGE_INSPECT_CAPABILITY
    )
}

/// Minimal scheduler access used by [`Worker`] so tests can run a cycle
/// against a plain `&mut Scheduler` while the daemon gates each short phase
/// through its shared database lock.
pub(crate) trait SchedulerGateway {
    fn with_scheduler<T>(&mut self, action: impl FnOnce(&mut Scheduler) -> Result<T>) -> Result<T>;
}

impl SchedulerGateway for Scheduler {
    fn with_scheduler<T>(&mut self, action: impl FnOnce(&mut Scheduler) -> Result<T>) -> Result<T> {
        action(self)
    }
}

/// Result of one worker cycle.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct CycleReport {
    /// Conditions whose observed state/detail was (re)reported this cycle.
    pub(crate) conditions: Vec<ConditionUpdate>,
    /// The instruction this cycle claimed and attempted, if any.
    pub(crate) processed: Option<ProcessedInstruction>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ConditionUpdate {
    pub(crate) key: String,
    pub(crate) state: ConditionState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProcessedInstruction {
    pub(crate) instruction_id: String,
    pub(crate) outcome: Outcome,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Completed,
    /// The attempt failed and the instruction remains active (a retry may be
    /// possible) or now waits on a human dependency/capability decision.
    RetryPending,
    /// The attempt exhausted the retry budget and the instruction is terminal
    /// `failed`.
    Failed,
}

/// Built-in read-only Git worker.
#[derive(Clone)]
pub(crate) struct Worker {
    home_id: String,
    repository: PathBuf,
    capability: String,
    data_dir: PathBuf,
    poll_interval: Duration,
    program: Option<PathBuf>,
    args: Vec<String>,
    timeout: Duration,
    forge_repository: Option<String>,
    forge_provider: Option<String>,
}

impl Worker {
    pub(crate) fn new(profile: &WorkerProfile, data_dir: PathBuf) -> Self {
        Self {
            home_id: profile.home_id.clone(),
            repository: profile.repository.clone(),
            capability: profile.capability.clone(),
            data_dir,
            program: profile.program.clone(),
            args: profile.args.clone(),
            timeout: Duration::from_millis(profile.timeout_ms.unwrap_or(120_000)),
            forge_repository: profile.forge_repository.clone(),
            forge_provider: profile.forge_provider.clone(),
            poll_interval: Duration::from_millis(
                profile.poll_interval_ms.unwrap_or(DEFAULT_POLL_INTERVAL_MS),
            ),
        }
    }

    pub(crate) fn poll_interval(&self) -> Duration {
        self.poll_interval
    }

    /// Runs one observation/execution cycle.
    ///
    /// Git subprocesses run outside scheduler locks held by `scheduler` (the
    /// daemon gateway only locks around individual scheduler calls). At most
    /// one instruction is claimed and attempted per cycle.
    pub(crate) fn run_once(&self, scheduler: &mut impl SchedulerGateway) -> Result<CycleReport> {
        ensure!(
            is_supported_capability(&self.capability),
            "unsupported worker capability '{}'",
            self.capability
        );

        // 1. Observe real local Git facts for condition keys referenced by
        // active instructions, without touching unsupported keys.
        let active = scheduler.with_scheduler(|scheduler| {
            let response = scheduler.rpc(
                &self.home_id,
                "instructions.list",
                Value::Object(Default::default()),
            )?;
            decode_instructions(&response)
        })?;
        let active: Vec<InstructionView> = active
            .into_iter()
            .filter(|instruction| is_active_status(instruction.status))
            .collect();

        let conditions = self.collect_conditions(&active);
        let current = collect_current_condition_facts(&active);
        let mut updates = Vec::new();
        for (key, condition) in &conditions {
            let observation = self
                .observe_condition(condition)
                .with_context(|| format!("observing condition '{key}'"))?;
            let unchanged = current.get(key).is_some_and(|(status, detail)| {
                status_matches(*status, observation.state)
                    && detail.as_deref() == Some(observation.detail.as_str())
            });
            if !unchanged {
                updates.push((key.clone(), observation));
            }
        }
        let mut conditions_report = Vec::with_capacity(updates.len());
        if !updates.is_empty() {
            scheduler.with_scheduler(|scheduler| {
                for (key, observation) in &updates {
                    scheduler.rpc(
                        &self.home_id,
                        "instructions.resolveCondition",
                        json!({
                            "key": key,
                            "outcome": observation.state,
                            "detail": observation.detail,
                        }),
                    )?;
                }
                Ok(())
            })?;
            for (key, observation) in updates {
                conditions_report.push(ConditionUpdate {
                    key,
                    state: observation.state,
                });
            }
        }

        // 2. Claim one ready instruction that explicitly requires this
        // worker's configured capability. Anything else is not ours to run.
        let ready = scheduler.with_scheduler(|scheduler| {
            let response = scheduler.rpc(
                &self.home_id,
                "instructions.list",
                json!({ "status": "ready" }),
            )?;
            decode_instructions(&response)
        })?;
        let Some(candidate) = ready.into_iter().find(|instruction| {
            instruction.required_capability.as_deref() == Some(self.capability.as_str())
        }) else {
            return Ok(CycleReport {
                conditions: conditions_report,
                processed: None,
            });
        };

        let (instruction, attempt) = scheduler.with_scheduler(|scheduler| {
            let response = scheduler.rpc(
                &self.home_id,
                "instructions.claim",
                json!({ "instructionId": candidate.id }),
            )?;
            let instruction: InstructionView = serde_json::from_value(
                response
                    .get("instruction")
                    .cloned()
                    .context("instructions.claim response missing instruction")?,
            )
            .context("decoding instructions.claim instruction")?;
            let attempt: AttemptView = serde_json::from_value(
                response
                    .get("attempt")
                    .cloned()
                    .context("instructions.claim response missing attempt")?,
            )
            .context("decoding instructions.claim attempt")?;
            Ok((instruction, attempt))
        })?;

        // 3. Execute, report artifact, independently verify, complete — or
        // record the attempt failure without leaving a dangling running attempt.
        match self.process_claimed(scheduler, &instruction, &attempt) {
            Ok(()) => Ok(CycleReport {
                conditions: conditions_report,
                processed: Some(ProcessedInstruction {
                    instruction_id: instruction.id,
                    outcome: Outcome::Completed,
                }),
            }),
            Err(error) => {
                let message = format!("{error:#}");
                let failed =
                    scheduler.with_scheduler(|scheduler| {
                        let response = scheduler.rpc(
                            &self.home_id,
                            "instructions.failAttempt",
                            json!({
                                "instructionId": instruction.id,
                                "attemptToken": attempt.token,
                                "error": message,
                            }),
                        )?;
                        let instruction: InstructionView =
                            serde_json::from_value(response.get("instruction").cloned().context(
                                "instructions.failAttempt response missing instruction",
                            )?)
                            .context("decoding instructions.failAttempt instruction")?;
                        Ok(instruction)
                    });
                match failed {
                    Ok(instruction) => {
                        let outcome = if instruction.status == Status::Failed {
                            Outcome::Failed
                        } else {
                            Outcome::RetryPending
                        };
                        Ok(CycleReport {
                            conditions: conditions_report,
                            processed: Some(ProcessedInstruction {
                                instruction_id: instruction.id,
                                outcome,
                            }),
                        })
                    }
                    Err(fail_error) => Err(error.context(format!(
                        "also failed to record attempt failure: {fail_error:#}"
                    ))),
                }
            }
        }
    }

    fn process_claimed(
        &self,
        scheduler: &mut impl SchedulerGateway,
        instruction: &InstructionView,
        attempt: &AttemptView,
    ) -> Result<()> {
        // Execute the configured bounded capability outside scheduler locks.
        let (content, artifact_prefix) = match self.capability.as_str() {
            GIT_INSPECT_CAPABILITY => (
                serde_json::to_string(&inspect_repository(
                    &self.repository,
                    &instruction.dependencies,
                )?)
                .context("serializing Git inspection report")?,
                "git-inspect-",
            ),
            automation::COMMAND_VERIFY_CAPABILITY => {
                let conditions = self.observe_git_dependencies(&instruction.dependencies)?;
                let program = self
                    .program
                    .as_deref()
                    .context("missing configured program")?;
                let report = run_verification_command(
                    &self.repository,
                    program,
                    &self.args,
                    self.timeout,
                    conditions,
                )?;
                (
                    serde_json::to_string(&report).context("serializing command report")?,
                    "command-verify-",
                )
            }
            automation::FORGE_INSPECT_CAPABILITY => {
                let report = self.inspect_forge(&instruction.dependencies)?;
                (
                    serde_json::to_string(&report).context("serializing forge report")?,
                    "forge-inspect-",
                )
            }
            other => bail!("unsupported worker capability '{other}'"),
        };
        let digest_hex = sha256_hex(content.as_bytes());
        let digest = format!("sha256:{digest_hex}");
        let content_ref = store_artifact_content(&self.data_dir, &digest_hex, &content)?;
        let artifact_id = artifact_id_for(&instruction.id, artifact_prefix);
        let next_version = instruction
            .output_artifact
            .as_ref()
            .map(|artifact| artifact.version + 1)
            .unwrap_or(1);
        let artifact: ArtifactView = scheduler.with_scheduler(|scheduler| {
            let response = scheduler.rpc(
                &self.home_id,
                "instructions.reportArtifact",
                json!({
                    "instructionId": instruction.id,
                    "attemptToken": attempt.token,
                    "artifactId": artifact_id,
                    "digest": digest,
                    "version": next_version,
                    "contentRef": content_ref,
                }),
            )?;
            serde_json::from_value(
                response
                    .get("artifact")
                    .cloned()
                    .context("instructions.reportArtifact response missing artifact")?,
            )
            .context("decoding instructions.reportArtifact artifact")
        })?;

        // Independent acceptance re-reads persisted content and re-observes real world facts.
        let acceptance = self.verify(instruction, &artifact);
        let record = scheduler
            .with_scheduler(|scheduler| scheduler.record_acceptance(&self.home_id, acceptance))?;
        if !record.passed {
            let failed: Vec<&str> = record
                .results
                .iter()
                .filter(|result| !result.passed)
                .map(|result| result.criterion_id.as_str())
                .collect();
            bail!(
                "independent acceptance failed for criteria: {}",
                failed.join(", ")
            );
        }
        scheduler.with_scheduler(|scheduler| {
            scheduler.rpc(
                &self.home_id,
                "instructions.complete",
                json!({"instructionId": instruction.id, "attemptToken": attempt.token}),
            )?;
            Ok(())
        })?;
        Ok(())
    }

    /// Runs the independent verifier and produces an acceptance report bound to
    /// `artifact`'s instruction, version, and digest.
    fn verify(&self, instruction: &InstructionView, artifact: &ArtifactView) -> AcceptanceReport {
        match self.capability.as_str() {
            GIT_INSPECT_CAPABILITY => GitVerifier {
                repository: &self.repository,
                data_dir: &self.data_dir,
            }
            .verify(instruction, artifact),
            automation::COMMAND_VERIFY_CAPABILITY => verify_command(self, instruction, artifact),
            automation::FORGE_INSPECT_CAPABILITY => verify_forge(self, instruction, artifact),
            _ => unreachable!("unsupported capability rejected before verification"),
        }
    }

    fn collect_conditions(
        &self,
        instructions: &[InstructionView],
    ) -> BTreeMap<String, WorkerCondition> {
        let mut conditions = BTreeMap::new();
        for instruction in instructions {
            for dependency in &instruction.dependencies {
                if let Dependency::Condition { key } = dependency {
                    let parsed = if self.capability == automation::FORGE_INSPECT_CAPABILITY {
                        parse_forge_condition_key(key).map(WorkerCondition::Forge)
                    } else {
                        parse_condition_key(key).map(WorkerCondition::Git)
                    };
                    if let Some(parsed) = parsed {
                        conditions.insert(key.clone(), parsed);
                    }
                }
            }
        }
        conditions
    }

    fn observe_condition(&self, condition: &WorkerCondition) -> Result<Observation> {
        match condition {
            WorkerCondition::Git(condition) => observe_git_condition(&self.repository, condition),
            WorkerCondition::Forge(condition) => {
                let observation = automation::observe_forge(
                    &self.repository,
                    self.forge_repository.as_deref(),
                    self.forge_provider.as_deref(),
                    *condition,
                )?;
                Ok(Observation {
                    state: if observation.satisfied {
                        ConditionState::Satisfied
                    } else {
                        ConditionState::Failed
                    },
                    detail: observation.detail,
                })
            }
        }
    }

    fn observe_git_dependencies(
        &self,
        dependencies: &[Dependency],
    ) -> Result<BTreeMap<String, bool>> {
        let mut conditions = BTreeMap::new();
        for dependency in dependencies {
            if let Dependency::Condition { key } = dependency
                && let Some(condition) = parse_condition_key(key)
            {
                let observation = observe_git_condition(&self.repository, &condition)?;
                conditions.insert(key.clone(), observation.state == ConditionState::Satisfied);
            }
        }
        Ok(conditions)
    }

    fn inspect_forge(&self, dependencies: &[Dependency]) -> Result<ForgeReport> {
        let mut conditions = BTreeMap::new();
        let mut pulls = BTreeSet::new();
        for dependency in dependencies {
            if let Dependency::Condition { key } = dependency {
                match parse_forge_condition_key(key) {
                    Some(condition) => {
                        let observation = automation::observe_forge(
                            &self.repository,
                            self.forge_repository.as_deref(),
                            self.forge_provider.as_deref(),
                            condition,
                        )?;
                        let pull = match condition {
                            ForgeCondition::PrMerged(pull) | ForgeCondition::ChecksPassed(pull) => {
                                pull
                            }
                        };
                        pulls.insert(pull);
                        conditions.insert(key.clone(), observation.satisfied);
                    }
                    None => {
                        if parse_condition_key(key).is_some() {
                            bail!("forge worker does not evaluate local Git condition '{key}'");
                        }
                    }
                }
            }
        }
        Ok(ForgeReport {
            schema_version: REPORT_SCHEMA_VERSION,
            pulls: pulls.into_iter().collect(),
            conditions,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum WorkerCondition {
    Git(GitCondition),
    Forge(ForgeCondition),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ForgeReport {
    schema_version: u32,
    pulls: Vec<u64>,
    conditions: BTreeMap<String, bool>,
}

fn is_active_status(status: Status) -> bool {
    matches!(
        status,
        Status::WaitingMachine | Status::NeedsHuman | Status::Ready | Status::Running
    )
}

fn decode_instructions(response: &Value) -> Result<Vec<InstructionView>> {
    let list = response
        .get("instructions")
        .cloned()
        .context("instructions.list response missing instructions")?;
    serde_json::from_value(list).context("decoding instructions.list response")
}

fn status_matches(status: DependencyStatus, state: ConditionState) -> bool {
    matches!(
        (status, state),
        (DependencyStatus::Satisfied, ConditionState::Satisfied)
            | (DependencyStatus::Failed, ConditionState::Failed)
    )
}

fn collect_current_condition_facts(
    instructions: &[InstructionView],
) -> BTreeMap<String, (DependencyStatus, Option<String>)> {
    let mut facts = BTreeMap::new();
    for instruction in instructions {
        for state in &instruction.dependency_states {
            if let DependencyState::Condition {
                key,
                status,
                detail,
            } = state
            {
                facts
                    .entry(key.clone())
                    .or_insert((*status, detail.clone()));
            }
        }
    }
    facts
}

fn artifact_id_for(instruction_id: &str, prefix: &str) -> String {
    format!("{prefix}{instruction_id}")
}

/// Restricted local Git condition grammar.
#[derive(Debug, Clone, PartialEq, Eq)]
enum GitCondition {
    Branch(String),
    Commit(String),
}

fn parse_condition_key(key: &str) -> Option<GitCondition> {
    if let Some(branch) = key.strip_prefix("git:branch:") {
        return is_safe_branch_name(branch).then(|| GitCondition::Branch(branch.to_string()));
    }
    if let Some(commit) = key.strip_prefix("git:commit:") {
        return is_commit_query(commit).then(|| GitCondition::Commit(commit.to_string()));
    }
    None
}

fn is_safe_branch_name(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 255
        || name == "@"
        || name.starts_with('-')
        || name.starts_with('/')
        || name.starts_with('.')
        || name.ends_with('/')
        || name.ends_with('.')
        || name.contains("..")
        || name.contains("@{")
        || name.contains("//")
    {
        return false;
    }
    if !name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'/'))
    {
        return false;
    }
    name.split('/')
        .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

fn is_commit_query(value: &str) -> bool {
    (4..=64).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_full_commit(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64)
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn run_git(repository: &Path, args: &[&str]) -> Result<CommandOutput> {
    let output = exec::run(ExecRequest {
        program: "git",
        args: args.iter().map(std::ffi::OsString::from).collect(),
        cwd: Some(repository),
        env: &[
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_NO_REPLACE_OBJECTS", "1"),
        ],
        output_limit: 64 * 1024,
        timeout: Duration::from_secs(15),
        cancel: None,
        label: "git inspect",
    })?;
    ensure!(
        !output.timed_out && !output.truncated(),
        "{}",
        output.failure_message("git inspect")
    );
    Ok(output)
}

fn git_error_text(output: &CommandOutput) -> String {
    output.failure_message("git inspect")
}

fn git_is_worktree(repository: &Path) -> Result<bool> {
    let output = run_git(repository, &["rev-parse", "--is-inside-work-tree"])?;
    Ok(output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "true")
}

fn git_head(repository: &Path) -> Result<String> {
    let output = run_git(repository, &["rev-parse", "--verify", "HEAD^{commit}"])?;
    ensure!(
        output.status.success(),
        "reading HEAD failed: {}",
        git_error_text(&output)
    );
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
    ensure!(is_full_commit(&sha), "unexpected HEAD commit id '{sha}'");
    Ok(sha)
}

fn git_branch(repository: &Path) -> Result<Option<String>> {
    let output = run_git(repository, &["symbolic-ref", "--short", "-q", "HEAD"])?;
    if output.status.success() {
        let branch = String::from_utf8_lossy(&output.stdout).trim().to_string();
        ensure!(!branch.is_empty(), "git reported an empty current branch");
        Ok(Some(branch))
    } else if output.status.code() == Some(1) {
        Ok(None)
    } else {
        bail!("reading current branch failed: {}", git_error_text(&output))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Observation {
    state: ConditionState,
    detail: String,
}

fn observe_git_condition(repository: &Path, condition: &GitCondition) -> Result<Observation> {
    match condition {
        GitCondition::Branch(branch) => {
            let refname = format!("refs/heads/{branch}");
            let output = run_git(repository, &["rev-parse", "--verify", "--quiet", &refname])?;
            if output.status.success() {
                let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
                ensure!(
                    is_full_commit(&sha),
                    "unexpected tip for local branch '{branch}'"
                );
                Ok(Observation {
                    state: ConditionState::Satisfied,
                    detail: format!("local branch '{branch}' is at {sha}"),
                })
            } else if output.status.code() == Some(1) {
                Ok(Observation {
                    state: ConditionState::Failed,
                    detail: format!("local branch '{branch}' does not exist"),
                })
            } else {
                bail!(
                    "observing local branch '{branch}' failed: {}",
                    git_error_text(&output)
                )
            }
        }
        GitCondition::Commit(commit) => {
            let spec = format!("{commit}^{{commit}}");
            let output = run_git(repository, &["rev-parse", "--verify", "--quiet", &spec])?;
            if output.status.success() {
                let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
                ensure!(
                    is_full_commit(&sha),
                    "unexpected resolved commit for '{commit}'"
                );
                Ok(Observation {
                    state: ConditionState::Satisfied,
                    detail: format!("local commit {commit} exists"),
                })
            } else if output.status.code() == Some(1) {
                Ok(Observation {
                    state: ConditionState::Failed,
                    detail: format!("local commit {commit} does not exist"),
                })
            } else {
                bail!(
                    "observing local commit '{commit}' failed: {}",
                    git_error_text(&output)
                )
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GitReport {
    schema_version: u32,
    head: String,
    branch: Option<String>,
    conditions: BTreeMap<String, bool>,
}

fn inspect_repository(repository: &Path, dependencies: &[Dependency]) -> Result<GitReport> {
    ensure!(
        git_is_worktree(repository)?,
        "worker repository '{}' is not a Git work tree",
        repository.display()
    );
    let head = git_head(repository)?;
    let branch = git_branch(repository)?;
    let mut conditions = BTreeMap::new();
    for dependency in dependencies {
        if let Dependency::Condition { key } = dependency
            && let Some(condition) = parse_condition_key(key)
        {
            let observation = observe_git_condition(repository, &condition)?;
            conditions.insert(key.clone(), observation.state == ConditionState::Satisfied);
        }
    }
    Ok(GitReport {
        schema_version: REPORT_SCHEMA_VERSION,
        head,
        branch,
        conditions,
    })
}

/// Independent verifier for the read-only Git inspection capability.
struct GitVerifier<'a> {
    repository: &'a Path,
    data_dir: &'a Path,
}

impl GitVerifier<'_> {
    fn verify(&self, instruction: &InstructionView, artifact: &ArtifactView) -> AcceptanceReport {
        let mut errors: Vec<String> = Vec::new();
        let mut recomputed_digest: Option<String> = None;
        let mut report: Option<GitReport> = None;
        let mut digest_ok = false;

        match artifact.content_ref.as_deref() {
            Some(content_ref) => match parse_content_ref(self.data_dir, content_ref) {
                Ok((path, expected_hex)) => match fs::read(&path) {
                    Ok(bytes) => {
                        let hex = sha256_hex(&bytes);
                        recomputed_digest = Some(format!("sha256:{hex}"));
                        digest_ok =
                            hex == expected_hex && format!("sha256:{hex}") == artifact.digest;
                        if !digest_ok {
                            errors.push(
                                "artifact content does not match its recorded digest".to_string(),
                            );
                        }
                        match serde_json::from_slice::<GitReport>(&bytes) {
                            Ok(parsed) if parsed.schema_version == REPORT_SCHEMA_VERSION => {
                                report = Some(parsed);
                            }
                            Ok(parsed) => errors.push(format!(
                                "unsupported artifact schema version {}",
                                parsed.schema_version
                            )),
                            Err(error) => errors.push(format!(
                                "artifact content is not a valid Git inspection report: {error}"
                            )),
                        }
                    }
                    Err(error) => errors.push(format!("reading artifact content failed: {error}")),
                },
                Err(error) => errors.push(format!("invalid artifact content reference: {error:#}")),
            },
            None => errors.push("artifact has no content reference".to_string()),
        }

        let mut head_ok = false;
        let mut head_evidence: Option<String> = None;
        match git_head(self.repository) {
            Ok(head) => {
                if let Some(parsed) = &report {
                    head_ok = is_full_commit(&parsed.head) && parsed.head == head;
                }
                head_evidence = Some(head);
            }
            Err(error) => errors.push(format!("re-observing HEAD failed: {error:#}")),
        }

        let mut branch_ok = false;
        let mut branch_evidence: Option<String> = None;
        match git_branch(self.repository) {
            Ok(branch) => {
                if let Some(parsed) = &report {
                    branch_ok = parsed.branch == branch;
                }
                branch_evidence = branch;
            }
            Err(error) => errors.push(format!("re-observing current branch failed: {error:#}")),
        }

        let mut expected_conditions = BTreeSet::new();
        let mut unsupported_conditions = Vec::new();
        for dependency in &instruction.dependencies {
            if let Dependency::Condition { key } = dependency {
                if parse_condition_key(key).is_some() {
                    expected_conditions.insert(key.clone());
                } else {
                    unsupported_conditions.push(key.clone());
                }
            }
        }
        if !unsupported_conditions.is_empty() {
            errors.push(format!(
                "unsupported condition dependencies: {}",
                unsupported_conditions.join(", ")
            ));
        }

        let mut conditions_ok = report.is_some() && unsupported_conditions.is_empty();
        if let Some(parsed) = &report {
            let recorded: BTreeSet<String> = parsed.conditions.keys().cloned().collect();
            if recorded != expected_conditions {
                conditions_ok = false;
                errors.push(
                    "artifact condition observations do not match instruction dependencies"
                        .to_string(),
                );
            }
            for key in &expected_conditions {
                let Some(condition) = parse_condition_key(key) else {
                    conditions_ok = false;
                    continue;
                };
                match observe_git_condition(self.repository, &condition) {
                    Ok(observation) => {
                        if observation.state != ConditionState::Satisfied
                            || parsed.conditions.get(key) != Some(&true)
                        {
                            conditions_ok = false;
                            errors.push(format!("Git condition '{key}' is not satisfied now"));
                        }
                    }
                    Err(error) => {
                        conditions_ok = false;
                        errors.push(format!(
                            "re-observing Git condition '{key}' failed: {error:#}"
                        ));
                    }
                }
            }
        }

        let unknown_criteria: Vec<&str> = instruction
            .acceptance_criteria
            .iter()
            .filter(|criterion| !SUPPORTED_CRITERIA.contains(&criterion.id.as_str()))
            .map(|criterion| criterion.id.as_str())
            .collect();
        if !unknown_criteria.is_empty() {
            errors.push(format!(
                "unsupported acceptance criteria: {}",
                unknown_criteria.join(", ")
            ));
        }

        let criteria: Vec<CriterionResult> = instruction
            .acceptance_criteria
            .iter()
            .map(|criterion| CriterionResult {
                criterion_id: criterion.id.clone(),
                passed: match criterion.id.as_str() {
                    "head" => head_ok,
                    "branch" => branch_ok,
                    "conditions" => conditions_ok,
                    "digest" => digest_ok,
                    _ => false,
                },
            })
            .collect();

        AcceptanceReport {
            instruction_id: instruction.id.clone(),
            artifact_id: artifact.artifact_id.clone(),
            version: artifact.version,
            digest: artifact.digest.clone(),
            criteria,
            evidence: json!({
                "head": head_evidence,
                "branch": branch_evidence,
                "recomputedDigest": recomputed_digest,
                "contentRef": artifact.content_ref,
                "errors": errors,
            }),
            verified_by: GIT_VERIFIER_ID.to_string(),
        }
    }
}

fn read_json_artifact<T: serde::de::DeserializeOwned>(
    data_dir: &Path,
    artifact: &ArtifactView,
    label: &str,
) -> (Option<T>, Option<String>, bool, Vec<String>) {
    let mut errors = Vec::new();
    let mut recomputed = None;
    let mut digest_ok = false;
    let parsed = match artifact.content_ref.as_deref() {
        Some(content_ref) => match parse_content_ref(data_dir, content_ref) {
            Ok((path, expected_hex)) => match fs::read(&path) {
                Ok(bytes) => {
                    let hex = sha256_hex(&bytes);
                    recomputed = Some(format!("sha256:{hex}"));
                    digest_ok = hex == expected_hex && format!("sha256:{hex}") == artifact.digest;
                    if !digest_ok {
                        errors.push(
                            "artifact content does not match its recorded digest".to_string(),
                        );
                    }
                    match serde_json::from_slice::<T>(&bytes) {
                        Ok(value) => Some(value),
                        Err(error) => {
                            errors.push(format!(
                                "artifact content is not a valid {label} report: {error}"
                            ));
                            None
                        }
                    }
                }
                Err(error) => {
                    errors.push(format!("reading artifact content failed: {error}"));
                    None
                }
            },
            Err(error) => {
                errors.push(format!("invalid artifact content reference: {error:#}"));
                None
            }
        },
        None => {
            errors.push("artifact has no content reference".to_string());
            None
        }
    };
    (parsed, recomputed, digest_ok, errors)
}

fn schema_ok(schema_version: u32, errors: &mut Vec<String>) -> bool {
    let valid = schema_version == REPORT_SCHEMA_VERSION;
    if !valid {
        errors.push(format!(
            "unsupported artifact schema version {schema_version}"
        ));
    }
    valid
}

fn verify_command(
    worker: &Worker,
    instruction: &InstructionView,
    artifact: &ArtifactView,
) -> AcceptanceReport {
    let (report, recomputed, digest_ok, mut errors) =
        read_json_artifact::<CommandReport>(&worker.data_dir, artifact, "command");
    let report = report.filter(|parsed| schema_ok(parsed.schema_version, &mut errors));
    let mut expected_conditions = BTreeSet::new();
    for dependency in &instruction.dependencies {
        if let Dependency::Condition { key } = dependency {
            if parse_condition_key(key).is_some() {
                expected_conditions.insert(key.clone());
            } else {
                errors.push(format!("unsupported condition dependency: {key}"));
            }
        }
    }
    let recorded_conditions_ok = report.as_ref().is_some_and(|parsed| {
        parsed.conditions.keys().cloned().collect::<BTreeSet<_>>() == expected_conditions
            && expected_conditions
                .iter()
                .all(|key| parsed.conditions.get(key) == Some(&true))
    });
    if report.is_some() && !recorded_conditions_ok {
        errors.push(
            "artifact condition observations do not match satisfied dependencies".to_string(),
        );
    }
    let mut fresh_conditions_ok = true;
    for key in &expected_conditions {
        if let Some(condition) = parse_condition_key(key) {
            match observe_git_condition(&worker.repository, &condition) {
                Ok(observation) if observation.state == ConditionState::Satisfied => {}
                Ok(_) => {
                    fresh_conditions_ok = false;
                    errors.push(format!("Git condition '{key}' is not satisfied now"));
                }
                Err(error) => {
                    fresh_conditions_ok = false;
                    errors.push(format!(
                        "re-observing Git condition '{key}' failed: {error:#}"
                    ));
                }
            }
        }
    }
    let conditions_ok = report.is_some() && recorded_conditions_ok && fresh_conditions_ok;
    let fresh = worker.program.as_deref().map(|program| {
        run_verification_command(
            &worker.repository,
            program,
            &worker.args,
            worker.timeout,
            BTreeMap::new(),
        )
    });
    let fresh = match fresh {
        Some(Ok(value)) => Some(value),
        Some(Err(error)) => {
            errors.push(format!(
                "re-running configured verification failed: {error:#}"
            ));
            None
        }
        None => {
            errors.push("worker has no configured program".to_string());
            None
        }
    };
    let exit_ok = report.as_ref().is_some_and(|parsed| parsed.exit_code == 0)
        && fresh.as_ref().is_some_and(|value| value.exit_code == 0);
    let output_ok = match (&report, &fresh) {
        (Some(recorded), Some(actual)) => {
            recorded.stdout_digest == actual.stdout_digest
                && recorded.stderr_digest == actual.stderr_digest
        }
        _ => false,
    };
    let unknown: Vec<&str> = instruction
        .acceptance_criteria
        .iter()
        .filter(|criterion| {
            !["exitCode", "output", "conditions", "digest"].contains(&criterion.id.as_str())
        })
        .map(|criterion| criterion.id.as_str())
        .collect();
    if !unknown.is_empty() {
        errors.push(format!(
            "unsupported acceptance criteria: {}",
            unknown.join(", ")
        ));
    }
    let criteria = instruction
        .acceptance_criteria
        .iter()
        .map(|criterion| CriterionResult {
            criterion_id: criterion.id.clone(),
            passed: match criterion.id.as_str() {
                "exitCode" => exit_ok,
                "output" => output_ok,
                "conditions" => conditions_ok,
                "digest" => digest_ok,
                _ => false,
            },
        })
        .collect();
    AcceptanceReport {
        instruction_id: instruction.id.clone(),
        artifact_id: artifact.artifact_id.clone(),
        version: artifact.version,
        digest: artifact.digest.clone(),
        criteria,
        evidence: json!({"recomputedDigest": recomputed, "contentRef": artifact.content_ref, "errors": errors}),
        verified_by: "fovead-command-verifier".to_string(),
    }
}

fn verify_forge(
    worker: &Worker,
    instruction: &InstructionView,
    artifact: &ArtifactView,
) -> AcceptanceReport {
    let (report, recomputed, digest_ok, mut errors) =
        read_json_artifact::<ForgeReport>(&worker.data_dir, artifact, "forge");
    let report = report.filter(|parsed| schema_ok(parsed.schema_version, &mut errors));
    let mut expected = BTreeMap::new();
    for dependency in &instruction.dependencies {
        if let Dependency::Condition { key } = dependency {
            match parse_forge_condition_key(key) {
                Some(condition) => {
                    expected.insert(key.clone(), condition);
                }
                None => errors.push(format!("unsupported forge condition dependency: {key}")),
            }
        }
    }
    let recorded_ok = report.as_ref().is_some_and(|parsed| {
        parsed.conditions.keys().cloned().collect::<BTreeSet<_>>()
            == expected.keys().cloned().collect::<BTreeSet<_>>()
            && expected
                .keys()
                .all(|key| parsed.conditions.get(key) == Some(&true))
    });
    if report.is_some() && !recorded_ok {
        errors.push("artifact forge observations do not match dependencies".to_string());
    }
    let mut fresh_ok = true;
    for (key, condition) in &expected {
        match automation::observe_forge(
            &worker.repository,
            worker.forge_repository.as_deref(),
            worker.forge_provider.as_deref(),
            *condition,
        ) {
            Ok(observation) if observation.satisfied => {}
            Ok(_) => {
                fresh_ok = false;
                errors.push(format!("forge condition '{key}' is not satisfied now"));
            }
            Err(error) => {
                fresh_ok = false;
                errors.push(format!(
                    "re-observing forge condition '{key}' failed: {error:#}"
                ));
            }
        }
    }
    let conditions_ok = report.is_some() && recorded_ok && fresh_ok;
    let has = |predicate: fn(ForgeCondition) -> bool| expected.values().copied().any(predicate);
    let pr_expected = has(|c| matches!(c, ForgeCondition::PrMerged(_)));
    let checks_expected = has(|c| matches!(c, ForgeCondition::ChecksPassed(_)));
    let unknown: Vec<&str> = instruction
        .acceptance_criteria
        .iter()
        .filter(|criterion| {
            !["pr", "checks", "conditions", "digest"].contains(&criterion.id.as_str())
        })
        .map(|criterion| criterion.id.as_str())
        .collect();
    if !unknown.is_empty() {
        errors.push(format!(
            "unsupported acceptance criteria: {}",
            unknown.join(", ")
        ));
    }
    let criteria = instruction
        .acceptance_criteria
        .iter()
        .map(|criterion| CriterionResult {
            criterion_id: criterion.id.clone(),
            passed: match criterion.id.as_str() {
                "pr" => pr_expected && conditions_ok,
                "checks" => checks_expected && conditions_ok,
                "conditions" => conditions_ok,
                "digest" => digest_ok,
                _ => false,
            },
        })
        .collect();
    AcceptanceReport {
        instruction_id: instruction.id.clone(),
        artifact_id: artifact.artifact_id.clone(),
        version: artifact.version,
        digest: artifact.digest.clone(),
        criteria,
        evidence: json!({"recomputedDigest": recomputed, "contentRef": artifact.content_ref, "errors": errors}),
        verified_by: "fovead-forge-verifier".to_string(),
    }
}

fn parse_content_ref(data_dir: &Path, content_ref: &str) -> Result<(PathBuf, String)> {
    let rest = content_ref
        .strip_prefix(CONTENT_REF_PREFIX)
        .context("artifact content reference is outside the worker artifact store")?;
    let hex = rest
        .strip_suffix(".json")
        .context("artifact content reference must name a .json file")?;
    ensure!(
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
        "invalid artifact content reference"
    );
    let path = data_dir
        .join(ARTIFACT_DIR)
        .join(ARTIFACT_SUBDIR)
        .join(format!("{hex}.json"));
    Ok((path, hex.to_string()))
}

fn store_artifact_content(data_dir: &Path, digest_hex: &str, content: &str) -> Result<String> {
    ensure!(
        digest_hex.len() == 64
            && digest_hex
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
        "invalid artifact digest"
    );
    let dir = data_dir.join(ARTIFACT_DIR).join(ARTIFACT_SUBDIR);
    fs::create_dir_all(&dir)
        .with_context(|| format!("creating worker artifact directory {}", dir.display()))?;
    let path = dir.join(format!("{digest_hex}.json"));
    let bytes = content.as_bytes();
    if path.exists() {
        let existing = fs::read(&path)
            .with_context(|| format!("reading existing worker artifact {}", path.display()))?;
        ensure!(
            existing == bytes,
            "worker artifact content collision for digest {digest_hex}"
        );
        return Ok(format!("{CONTENT_REF_PREFIX}{digest_hex}.json"));
    }

    let temp = dir.join(format!(
        ".{digest_hex}-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let write_result = (|| -> Result<()> {
        let mut file = fs::File::create(&temp)
            .with_context(|| format!("creating temporary worker artifact {}", temp.display()))?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .with_context(|| format!("writing temporary worker artifact {}", temp.display()))
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    match fs::rename(&temp, &path) {
        Ok(()) => {}
        Err(error) => {
            let _ = fs::remove_file(&temp);
            if path.exists() {
                let existing = fs::read(&path).with_context(|| {
                    format!("reading existing worker artifact {}", path.display())
                })?;
                ensure!(
                    existing == bytes,
                    "worker artifact content collision for digest {digest_hex}"
                );
            } else {
                return Err(error)
                    .with_context(|| format!("persisting worker artifact {}", path.display()));
            }
        }
    }
    Ok(format!("{CONTENT_REF_PREFIX}{digest_hex}.json"))
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::process::Command;

    use fovea_scheduler::Scheduler;
    use serde_json::json;
    use tempfile::tempdir;

    use super::*;

    const HOME: &str = "home-1";

    fn git(root: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn init_repo(root: &Path) -> String {
        git(root, &["init", "-q", "-b", "main"]);
        fs::write(root.join("README.md"), "first\n").unwrap();
        git(root, &["add", "README.md"]);
        git(
            root,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                "initial",
            ],
        );
        git(root, &["rev-parse", "HEAD"])
    }

    fn commit_file(root: &Path, name: &str, content: &str) -> String {
        fs::write(root.join(name), content).unwrap();
        git(root, &["add", name]);
        git(
            root,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                name,
            ],
        );
        git(root, &["rev-parse", "HEAD"])
    }

    fn worker(repository: &Path, data_dir: &Path) -> Worker {
        Worker::new(
            &WorkerProfile {
                home_id: HOME.to_string(),
                repository: repository.to_path_buf(),
                capability: GIT_INSPECT_CAPABILITY.to_string(),
                poll_interval_ms: None,
                program: None,
                args: Vec::new(),
                timeout_ms: None,
                forge_repository: None,
                forge_provider: None,
            },
            data_dir.to_path_buf(),
        )
    }

    fn create_instruction(
        scheduler: &mut Scheduler,
        dependencies: Vec<(&str, &str)>,
        criteria: &[&str],
        max_attempts: u32,
    ) -> String {
        let dependencies: Vec<Value> = dependencies
            .into_iter()
            .map(|(kind, key)| json!({ "kind": kind, "key": key }))
            .collect();
        let criteria: Vec<Value> = criteria
            .iter()
            .map(|id| json!({ "id": id, "description": format!("{id} check") }))
            .collect();
        let created = scheduler
            .rpc(
                HOME,
                "instructions.create",
                json!({
                    "title": "Inspect local Git state",
                    "requiredCapability": GIT_INSPECT_CAPABILITY,
                    "maxAttempts": max_attempts,
                    "dependencies": dependencies,
                    "acceptanceCriteria": criteria,
                }),
            )
            .unwrap();
        created["instruction"]["id"].as_str().unwrap().to_string()
    }

    fn instruction(scheduler: &mut Scheduler, id: &str) -> InstructionView {
        let value = scheduler
            .rpc(HOME, "instructions.get", json!({ "instructionId": id }))
            .unwrap();
        serde_json::from_value(value["instruction"].clone()).unwrap()
    }

    fn attention(scheduler: &mut Scheduler) -> Value {
        scheduler
            .rpc(HOME, "attention.list", Value::Object(Default::default()))
            .unwrap()
    }

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn condition_keys_are_a_restricted_git_observation_grammar() {
        assert_eq!(
            parse_condition_key("git:branch:feature/task-1"),
            Some(GitCondition::Branch("feature/task-1".to_string()))
        );
        assert_eq!(
            parse_condition_key("git:commit:0123456789abcdef"),
            Some(GitCondition::Commit("0123456789abcdef".to_string()))
        );
        for invalid in [
            "pr-42",
            "git:branch:",
            "git:branch:-upload-pack=evil",
            "git:branch:../main",
            "git:branch:main..other",
            "git:branch:/main",
            "git:branch:main/",
            "git:branch:.hidden",
            "git:branch:main.lock",
            "git:branch:main//other",
            "git:commit:HEAD",
            "git:commit:zzzz",
            "git:commit:abc",
            "git:commit:abc def",
        ] {
            assert!(
                parse_condition_key(invalid).is_none(),
                "key must be rejected: {invalid}"
            );
        }
    }

    #[test]
    fn explicit_grant_real_observation_artifact_acceptance_and_attention() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let base = init_repo(&repo);
        git(&repo, &["checkout", "-q", "-b", "feature"]);
        let head = commit_file(&repo, "feature.txt", "feature\n");
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();

        let id = create_instruction(
            &mut scheduler,
            vec![
                ("condition", "git:branch:feature"),
                ("condition", &format!("git:commit:{base}")),
            ],
            &["head", "branch", "conditions", "digest"],
            2,
        );

        // Conditions are observed for real, but the missing capability keeps
        // the instruction in needsHuman; the worker never grants implicitly.
        let first = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(first.processed, None);
        assert_eq!(first.conditions.len(), 2);
        assert!(
            first
                .conditions
                .iter()
                .all(|update| update.state == ConditionState::Satisfied)
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::NeedsHuman);
        assert_eq!(
            view.reason,
            Some(fovea_scheduler::Reason::PermissionRequired)
        );
        assert_eq!(view.attempts, 0);
        assert!(view.output_artifact.is_none());
        let list = attention(&mut scheduler);
        assert_eq!(list["counts"]["needsHuman"], 1);
        assert_eq!(list["needsHuman"][0]["id"], id);
        assert_eq!(list["needsHuman"][0]["reason"], "permissionRequired");

        // An explicit trusted-host grant unlocks the same observed task.
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();
        let second = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            second.processed,
            Some(ProcessedInstruction {
                instruction_id: id.clone(),
                outcome: Outcome::Completed,
            })
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Completed);
        assert_eq!(view.attempts, 1);
        assert_eq!(
            view.acceptance_state,
            fovea_scheduler::AcceptanceState::Passed
        );
        let artifact = view.output_artifact.as_ref().unwrap();
        assert_eq!(artifact.artifact_id, format!("git-inspect-{id}"));
        assert_eq!(artifact.version, 1);
        let acceptance = view.latest_acceptance.as_ref().unwrap();
        assert!(acceptance.passed);
        assert_eq!(acceptance.verified_by, GIT_VERIFIER_ID);
        assert_eq!(acceptance.digest, artifact.digest);
        assert_eq!(acceptance.version, 1);
        assert!(acceptance.results.iter().all(|result| result.passed));

        let content_ref = artifact.content_ref.as_deref().unwrap();
        let (path, hex) = parse_content_ref(&data_dir, content_ref).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert_eq!(format!("sha256:{hex}"), artifact.digest);
        assert_eq!(format!("sha256:{}", sha256_hex(&bytes)), artifact.digest);
        let report: GitReport = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(report.schema_version, REPORT_SCHEMA_VERSION);
        assert_eq!(report.head, head);
        assert_eq!(report.branch.as_deref(), Some("feature"));
        assert_eq!(
            report.conditions,
            BTreeMap::from([
                ("git:branch:feature".to_string(), true),
                (format!("git:commit:{base}"), true),
            ])
        );

        let list = attention(&mut scheduler);
        assert_eq!(list["counts"]["needsHuman"], 0);
        assert_eq!(list["counts"]["machine"], 0);
        assert_eq!(list["counts"]["settled"], 1);
        assert_eq!(list["settled"][0]["id"], id);
        assert_eq!(list["settled"][0]["status"], "completed");
    }

    #[test]
    fn failed_condition_returns_to_attention_and_recovers_when_repo_changes() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let head = init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();

        let id = create_instruction(
            &mut scheduler,
            vec![("condition", "git:branch:later")],
            &["head", "branch", "conditions", "digest"],
            2,
        );

        let first = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(first.processed, None);
        assert_eq!(first.conditions.len(), 1);
        assert_eq!(first.conditions[0].state, ConditionState::Failed);
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::NeedsHuman);
        assert_eq!(view.reason, Some(fovea_scheduler::Reason::DependencyFailed));
        assert!(
            view.detail
                .as_deref()
                .unwrap()
                .contains("local branch 'later' does not exist")
        );
        let list = attention(&mut scheduler);
        assert_eq!(list["counts"]["needsHuman"], 1);
        assert_eq!(list["needsHuman"][0]["id"], id);
        assert_eq!(list["needsHuman"][0]["reason"], "dependencyFailed");

        // The real repository changes; the next cycle observes the new fact
        // and completes the same instruction.
        git(&repo, &["branch", "later", &head]);
        let second = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(second.conditions.len(), 1);
        assert_eq!(second.conditions[0].state, ConditionState::Satisfied);
        assert_eq!(
            second.processed,
            Some(ProcessedInstruction {
                instruction_id: id.clone(),
                outcome: Outcome::Completed,
            })
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Completed);
        assert_eq!(view.attempts, 1);
        let content_ref = view
            .output_artifact
            .as_ref()
            .unwrap()
            .content_ref
            .as_deref()
            .unwrap();
        let (path, _) = parse_content_ref(&data_dir, content_ref).unwrap();
        let report: GitReport = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(report.conditions.get("git:branch:later"), Some(&true));
    }

    #[test]
    fn missing_commit_condition_is_reported_failed() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        let missing = "0".repeat(40);
        let key = format!("git:commit:{missing}");
        let id = create_instruction(
            &mut scheduler,
            vec![("condition", &key)],
            &["conditions"],
            1,
        );
        let report = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(report.conditions.len(), 1);
        assert_eq!(report.conditions[0].state, ConditionState::Failed);
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::NeedsHuman);
        assert!(
            view.detail
                .as_deref()
                .unwrap()
                .contains(&format!("local commit {missing} does not exist"))
        );
    }

    #[test]
    fn worker_never_claims_unscoped_or_unrequired_instructions() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();
        scheduler.grant_permission(HOME, "git.inspect").unwrap();

        // No requiredCapability at all: never claimed by this worker.
        let unscoped = scheduler
            .rpc(
                HOME,
                "instructions.create",
                json!({
                    "title": "No capability",
                    "acceptanceCriteria": [{ "id": "head", "description": "head" }],
                }),
            )
            .unwrap()["instruction"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        // Different capability: never claimed by this worker.
        let other = scheduler
            .rpc(
                HOME,
                "instructions.create",
                json!({
                    "title": "Other capability",
                    "requiredCapability": "shell.exec",
                    "acceptanceCriteria": [{ "id": "head", "description": "head" }],
                }),
            )
            .unwrap()["instruction"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let report = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(report.processed, None);
        assert_eq!(instruction(&mut scheduler, &unscoped).attempts, 0);
        assert_eq!(instruction(&mut scheduler, &other).attempts, 0);
        assert_eq!(instruction(&mut scheduler, &unscoped).status, Status::Ready);
        assert_eq!(
            instruction(&mut scheduler, &other).status,
            Status::NeedsHuman
        );
        assert!(!data_dir.exists(), "no artifact may be written when idle");
    }

    #[test]
    fn failed_acceptance_retries_with_versioned_artifacts_then_exhausts() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();

        let id = create_instruction(&mut scheduler, vec![], &["head", "unknown-check"], 2);
        let first = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            first.processed,
            Some(ProcessedInstruction {
                instruction_id: id.clone(),
                outcome: Outcome::RetryPending,
            })
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Ready);
        assert_eq!(view.reason, Some(fovea_scheduler::Reason::RetryPending));
        assert_eq!(view.attempts, 1);
        assert_eq!(view.output_artifact.as_ref().unwrap().version, 1);
        assert!(
            view.last_error
                .as_deref()
                .unwrap()
                .contains("unknown-check")
        );
        let acceptance = view.latest_acceptance.as_ref().unwrap();
        assert!(!acceptance.passed);
        assert!(
            acceptance
                .results
                .iter()
                .any(|result| result.criterion_id == "unknown-check" && !result.passed)
        );
        // Retry pending is machine work, not human attention.
        let list = attention(&mut scheduler);
        assert_eq!(list["counts"]["needsHuman"], 0);
        assert_eq!(list["counts"]["machine"], 1);

        let second = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            second.processed,
            Some(ProcessedInstruction {
                instruction_id: id.clone(),
                outcome: Outcome::Failed,
            })
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Failed);
        assert_eq!(view.reason, Some(fovea_scheduler::Reason::RetryExhausted));
        assert_eq!(view.attempts, 2);
        assert_eq!(view.output_artifact.as_ref().unwrap().version, 2);
        assert_eq!(view.latest_acceptance.as_ref().unwrap().version, 2);
        assert!(!view.latest_acceptance.as_ref().unwrap().passed);
        let list = attention(&mut scheduler);
        assert_eq!(list["counts"]["settled"], 1);
        assert_eq!(list["settled"][0]["id"], id);
        assert_eq!(list["settled"][0]["status"], "failed");
    }

    #[test]
    fn fixing_acceptance_criteria_allows_retry_to_complete() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();

        let id = create_instruction(&mut scheduler, vec![], &["unknown-check"], 2);
        let first = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            first.processed.as_ref().map(|processed| processed.outcome),
            Some(Outcome::RetryPending)
        );
        scheduler
            .rpc(
                HOME,
                "instructions.update",
                json!({
                    "instructionId": id,
                    "acceptanceCriteria": [
                        { "id": "head", "description": "head matches" },
                        { "id": "branch", "description": "branch matches" },
                        { "id": "conditions", "description": "conditions match" },
                        { "id": "digest", "description": "digest matches" }
                    ]
                }),
            )
            .unwrap();
        let updated = instruction(&mut scheduler, &id);
        assert_eq!(updated.spec_version, 2);
        assert_eq!(
            updated.acceptance_state,
            fovea_scheduler::AcceptanceState::Stale
        );

        let second = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            second.processed,
            Some(ProcessedInstruction {
                instruction_id: id.clone(),
                outcome: Outcome::Completed,
            })
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Completed);
        assert_eq!(view.attempts, 2);
        assert_eq!(view.output_artifact.as_ref().unwrap().version, 2);
        let acceptance = view.latest_acceptance.as_ref().unwrap();
        assert!(acceptance.passed);
        assert_eq!(acceptance.spec_version, 2);
        assert_eq!(acceptance.version, 2);
        assert_eq!(
            view.acceptance_state,
            fovea_scheduler::AcceptanceState::Passed
        );
    }

    #[test]
    fn restart_recovery_interrupts_running_attempt_and_worker_resumes() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let data_dir = dir.path().join("data");
        let db_path = dir.path().join("scheduler.db");
        let worker = worker(&repo, &data_dir);
        let id;
        {
            let mut scheduler = Scheduler::open(&db_path).unwrap();
            scheduler
                .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
                .unwrap();
            id = create_instruction(
                &mut scheduler,
                vec![],
                &["head", "branch", "conditions", "digest"],
                2,
            );
            let claimed = scheduler
                .rpc(HOME, "instructions.claim", json!({ "instructionId": id }))
                .unwrap();
            let token = claimed["attempt"]["token"].as_str().unwrap().to_string();
            assert_eq!(claimed["instruction"]["status"], "running");
            drop(token);
            // Simulate daemon crash while the attempt is running.
        }

        let mut scheduler = Scheduler::open(&db_path).unwrap();
        let recovered = instruction(&mut scheduler, &id);
        assert_eq!(recovered.status, Status::Ready);
        assert_eq!(
            recovered.reason,
            Some(fovea_scheduler::Reason::RetryPending)
        );
        assert_eq!(recovered.attempts, 1);
        assert!(
            recovered
                .last_error
                .as_deref()
                .unwrap()
                .contains("interrupted by scheduler restart")
        );

        let report = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            report.processed,
            Some(ProcessedInstruction {
                instruction_id: id.clone(),
                outcome: Outcome::Completed,
            })
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Completed);
        assert_eq!(view.attempts, 2);
        assert_eq!(view.output_artifact.as_ref().unwrap().version, 1);
    }

    #[test]
    fn verifier_rejects_forged_reports_tampered_content_and_bad_references() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let head = init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();
        let id = create_instruction(
            &mut scheduler,
            vec![("condition", "git:branch:main")],
            &["head", "branch", "conditions", "digest"],
            2,
        );
        // Satisfy the dependency intentionally so the instruction is ready.
        scheduler
            .rpc(
                HOME,
                "instructions.resolveCondition",
                json!({
                    "key": "git:branch:main",
                    "outcome": "satisfied",
                    "detail": format!("local branch 'main' is at {head}")
                }),
            )
            .unwrap();
        let claimed = scheduler
            .rpc(HOME, "instructions.claim", json!({ "instructionId": id }))
            .unwrap();
        let token = claimed["attempt"]["token"].as_str().unwrap().to_string();
        let instruction = instruction(&mut scheduler, &id);

        // Forged executor report: valid digest and branch, but a fake HEAD.
        let forged = GitReport {
            schema_version: REPORT_SCHEMA_VERSION,
            head: "f".repeat(40),
            branch: Some("main".to_string()),
            conditions: BTreeMap::from([("git:branch:main".to_string(), true)]),
        };
        let content = serde_json::to_string(&forged).unwrap();
        let digest_hex = sha256_hex(content.as_bytes());
        let digest = format!("sha256:{digest_hex}");
        let content_ref = store_artifact_content(&data_dir, &digest_hex, &content).unwrap();
        let reported = scheduler
            .rpc(
                HOME,
                "instructions.reportArtifact",
                json!({
                    "instructionId": id,
                    "attemptToken": token,
                    "artifactId": artifact_id_for(&id, "git-inspect-"),
                    "digest": digest,
                    "version": 1,
                    "contentRef": content_ref,
                }),
            )
            .unwrap();
        let artifact: ArtifactView = serde_json::from_value(reported["artifact"].clone()).unwrap();

        let verdict = worker.verify(&instruction, &artifact);
        assert_eq!(verdict.verified_by, GIT_VERIFIER_ID);
        assert_eq!(verdict.digest, artifact.digest);
        let results: BTreeMap<&str, bool> = verdict
            .criteria
            .iter()
            .map(|result| (result.criterion_id.as_str(), result.passed))
            .collect();
        assert!(
            !results["head"],
            "independent verifier must catch fake HEAD"
        );
        assert!(results["branch"]);
        assert!(results["conditions"]);
        assert!(results["digest"]);
        let record = scheduler.record_acceptance(HOME, verdict).unwrap();
        assert!(!record.passed);
        // Completion must remain impossible with a failed acceptance record.
        let complete = scheduler.rpc(
            HOME,
            "instructions.complete",
            json!({ "instructionId": id, "attemptToken": token }),
        );
        assert!(
            complete
                .unwrap_err()
                .to_string()
                .contains("acceptance failed")
        );

        // Tampered stored content no longer matches the recorded digest.
        let (path, _) =
            parse_content_ref(&data_dir, artifact.content_ref.as_deref().unwrap()).unwrap();
        let tampered = GitReport {
            schema_version: REPORT_SCHEMA_VERSION,
            head,
            branch: Some("main".to_string()),
            conditions: BTreeMap::from([("git:branch:main".to_string(), true)]),
        };
        fs::write(&path, serde_json::to_string(&tampered).unwrap()).unwrap();
        let tampered_verdict = worker.verify(&instruction, &artifact);
        let tampered_results: BTreeMap<&str, bool> = tampered_verdict
            .criteria
            .iter()
            .map(|result| (result.criterion_id.as_str(), result.passed))
            .collect();
        assert!(!tampered_results["digest"]);
        assert!(tampered_results["head"]);
        let record = scheduler.record_acceptance(HOME, tampered_verdict).unwrap();
        assert!(!record.passed);

        // A content reference outside the content-addressed store is rejected.
        let mut bad_artifact = artifact.clone();
        bad_artifact.content_ref = Some("../outside.json".to_string());
        let bad_verdict = worker.verify(&instruction, &bad_artifact);
        let bad_results: BTreeMap<&str, bool> = bad_verdict
            .criteria
            .iter()
            .map(|result| (result.criterion_id.as_str(), result.passed))
            .collect();
        assert!(!bad_results["digest"]);
        assert!(!bad_results["head"]);
        assert!(!bad_results["branch"]);
        assert!(!bad_results["conditions"]);
    }

    #[test]
    fn verifier_fails_closed_on_unknown_criteria_and_unsupported_conditions() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();
        let id = create_instruction(
            &mut scheduler,
            vec![("condition", "pr-42")],
            &["head", "custom-check"],
            1,
        );
        // Simulate an external actor resolving the non-Git condition so the
        // instruction becomes ready; the worker must not pretend to verify it.
        scheduler
            .rpc(
                HOME,
                "instructions.resolveCondition",
                json!({ "key": "pr-42", "outcome": "satisfied" }),
            )
            .unwrap();
        let report = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            report.processed,
            Some(ProcessedInstruction {
                instruction_id: id.clone(),
                outcome: Outcome::Failed,
            })
        );
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Failed);
        let acceptance = view.latest_acceptance.as_ref().unwrap();
        assert!(!acceptance.passed);
        let results: BTreeMap<&str, bool> = acceptance
            .results
            .iter()
            .map(|result| (result.criterion_id.as_str(), result.passed))
            .collect();
        assert!(results["head"]);
        assert!(!results["custom-check"]);
        let evidence = acceptance.evidence.to_string();
        assert!(evidence.contains("unsupported acceptance criteria"));
        assert!(evidence.contains("unsupported condition dependencies"));
    }

    #[test]
    fn missing_permission_is_not_granted_by_worker_and_stays_attention() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        let id = create_instruction(&mut scheduler, vec![], &["head"], 1);
        for _ in 0..2 {
            let report = worker.run_once(&mut scheduler).unwrap();
            assert_eq!(report.processed, None);
            let view = instruction(&mut scheduler, &id);
            assert_eq!(view.status, Status::NeedsHuman);
            assert_eq!(
                view.reason,
                Some(fovea_scheduler::Reason::PermissionRequired)
            );
            assert_eq!(
                view.needed_capability.as_deref(),
                Some(GIT_INSPECT_CAPABILITY)
            );
            assert_eq!(view.attempts, 0);
            assert!(view.output_artifact.is_none());
        }
        let list = attention(&mut scheduler);
        assert_eq!(list["counts"]["needsHuman"], 1);
        assert_eq!(
            list["needsHuman"][0]["neededCapability"],
            GIT_INSPECT_CAPABILITY
        );
    }

    #[test]
    fn detached_head_is_represented_as_null_branch_and_verified() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let head = init_repo(&repo);
        git(&repo, &["checkout", "-q", "--detach", &head]);
        let data_dir = dir.path().join("data");
        let worker = worker(&repo, &data_dir);
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, GIT_INSPECT_CAPABILITY)
            .unwrap();
        let id = create_instruction(
            &mut scheduler,
            vec![],
            &["head", "branch", "conditions", "digest"],
            1,
        );
        let report = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(
            report.processed.as_ref().map(|processed| processed.outcome),
            Some(Outcome::Completed)
        );
        let view = instruction(&mut scheduler, &id);
        let content_ref = view
            .output_artifact
            .as_ref()
            .unwrap()
            .content_ref
            .as_deref()
            .unwrap();
        let (path, _) = parse_content_ref(&data_dir, content_ref).unwrap();
        let report: GitReport = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(report.head, head);
        assert_eq!(report.branch, None);
    }

    #[test]
    fn unsupported_capability_registration_is_rejected_by_worker() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let worker = Worker::new(
            &WorkerProfile {
                home_id: HOME.to_string(),
                repository: repo,
                capability: "shell.exec".to_string(),
                poll_interval_ms: Some(10),
                program: None,
                args: Vec::new(),
                timeout_ms: None,
                forge_repository: None,
                forge_provider: None,
            },
            dir.path().join("data"),
        );
        assert_eq!(worker.poll_interval(), Duration::from_millis(10));
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        let error = worker.run_once(&mut scheduler).unwrap_err();
        assert!(error.to_string().contains("unsupported worker capability"));
    }
    #[test]
    fn configured_command_capability_executes_and_independently_verifies() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        #[cfg(windows)]
        let (program, args) = (
            PathBuf::from(std::env::var_os("ComSpec").expect("ComSpec")),
            vec!["/C".to_string(), "exit".to_string(), "0".to_string()],
        );
        #[cfg(not(windows))]
        let (program, args) = (PathBuf::from("/bin/true"), Vec::new());
        let worker = Worker::new(
            &WorkerProfile {
                home_id: HOME.to_string(),
                repository: repo,
                capability: automation::COMMAND_VERIFY_CAPABILITY.to_string(),
                poll_interval_ms: None,
                program: Some(program),
                args,
                timeout_ms: Some(10_000),
                forge_repository: None,
                forge_provider: None,
            },
            dir.path().join("data"),
        );
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, automation::COMMAND_VERIFY_CAPABILITY)
            .unwrap();
        let created = scheduler
            .rpc(
                HOME,
                "instructions.create",
                json!({
                    "title": "Run configured verification",
                    "requiredCapability": automation::COMMAND_VERIFY_CAPABILITY,
                    "maxAttempts": 1,
                    "acceptanceCriteria": [
                        {"id":"exitCode","description":"command exits successfully"},
                        {"id":"output","description":"fresh output digests match artifact"},
                        {"id":"conditions","description":"no unsatisfied dependencies"},
                        {"id":"digest","description":"artifact digest matches"}
                    ]
                }),
            )
            .unwrap();
        let id = created["instruction"]["id"].as_str().unwrap().to_string();
        let report = worker.run_once(&mut scheduler).unwrap();
        assert_eq!(report.processed.unwrap().outcome, Outcome::Completed);
        let view = instruction(&mut scheduler, &id);
        assert_eq!(view.status, Status::Completed);
        let artifact = view.output_artifact.unwrap();
        assert!(artifact.artifact_id.starts_with("command-verify-"));
        assert!(
            view.latest_acceptance
                .is_some_and(|record| record.verified_by == "fovead-command-verifier")
        );
    }
    #[test]
    #[ignore = "requires authenticated gh CLI and network access"]
    fn real_github_forge_inspection_observes_live_pr() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let worker = Worker::new(
            &WorkerProfile {
                home_id: HOME.to_string(),
                repository: repo,
                capability: automation::FORGE_INSPECT_CAPABILITY.to_string(),
                poll_interval_ms: None,
                program: None,
                args: Vec::new(),
                timeout_ms: None,
                forge_repository: Some("cli/cli".to_string()),
                forge_provider: Some("github".to_string()),
            },
            dir.path().join("data"),
        );
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, automation::FORGE_INSPECT_CAPABILITY)
            .unwrap();
        let created = scheduler
            .rpc(
                HOME,
                "instructions.create",
                json!({
                    "title": "Observe real public CI checks",
                    "requiredCapability": automation::FORGE_INSPECT_CAPABILITY,
                    "maxAttempts": 1,
                    "dependencies": [{"kind":"condition","key":"forge:pr:1:merged"}],
                    "acceptanceCriteria": [
                        {"id":"pr","description":"real PR is merged"},
                        {"id":"conditions","description":"observed conditions are still true"},
                        {"id":"digest","description":"artifact digest matches"}
                    ]
                }),
            )
            .unwrap();
        let id = created["instruction"]["id"].as_str().unwrap().to_string();
        let report = worker.run_once(&mut scheduler).unwrap();
        let view = instruction(&mut scheduler, &id);
        assert_eq!(
            report.processed.unwrap().outcome,
            Outcome::Completed,
            "{:?}",
            view.last_error
        );
        assert_eq!(view.status, Status::Completed);
    }
    #[test]
    #[ignore = "requires authenticated gh CLI and network access"]
    fn real_github_forge_inspection_observes_live_checks() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let worker = Worker::new(
            &WorkerProfile {
                home_id: HOME.to_string(),
                repository: repo,
                capability: automation::FORGE_INSPECT_CAPABILITY.to_string(),
                poll_interval_ms: None,
                program: None,
                args: Vec::new(),
                timeout_ms: None,
                forge_repository: Some("rust-lang/cargo".to_string()),
                forge_provider: Some("github".to_string()),
            },
            dir.path().join("data"),
        );
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, automation::FORGE_INSPECT_CAPABILITY)
            .unwrap();
        let created = scheduler
            .rpc(
                HOME,
                "instructions.create",
                json!({
                    "title": "Observe real public CI checks",
                    "requiredCapability": automation::FORGE_INSPECT_CAPABILITY,
                    "maxAttempts": 1,
                    "dependencies": [{"kind":"condition","key":"forge:checks:18009"}],
                    "acceptanceCriteria": [
                        {"id":"checks","description":"real PR checks pass"},
                        {"id":"conditions","description":"observed checks remain passed"},
                        {"id":"digest","description":"artifact digest matches"}
                    ]
                }),
            )
            .unwrap();
        let id = created["instruction"]["id"].as_str().unwrap().to_string();
        let report = worker.run_once(&mut scheduler).unwrap();
        let view = instruction(&mut scheduler, &id);
        assert_eq!(
            report.processed.unwrap().outcome,
            Outcome::Completed,
            "{:?}",
            view.last_error
        );
        assert_eq!(view.status, Status::Completed);
    }
    #[test]
    #[ignore = "requires authenticated cafe CLI and network access"]
    fn real_gitcafe_forge_inspection_observes_live_merged_pr() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let worker = Worker::new(
            &WorkerProfile {
                home_id: HOME.to_string(),
                repository: repo,
                capability: automation::FORGE_INSPECT_CAPABILITY.to_string(),
                poll_interval_ms: None,
                program: None,
                args: Vec::new(),
                timeout_ms: None,
                forge_repository: Some("versecafe/parnel".to_string()),
                forge_provider: Some("gitcafe".to_string()),
            },
            dir.path().join("data"),
        );
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        scheduler
            .grant_permission(HOME, automation::FORGE_INSPECT_CAPABILITY)
            .unwrap();
        let created = scheduler
            .rpc(
                HOME,
                "instructions.create",
                json!({
                    "title": "Observe real GitCafe merged PR",
                    "requiredCapability": automation::FORGE_INSPECT_CAPABILITY,
                    "maxAttempts": 1,
                    "dependencies": [{"kind":"condition","key":"forge:pr:1:merged"}],
                    "acceptanceCriteria": [
                        {"id":"pr","description":"GitCafe PR is merged"},
                        {"id":"conditions","description":"observation remains satisfied"},
                        {"id":"digest","description":"artifact digest matches"}
                    ]
                }),
            )
            .unwrap();
        let id = created["instruction"]["id"].as_str().unwrap().to_string();
        let report = worker.run_once(&mut scheduler).unwrap();
        let view = instruction(&mut scheduler, &id);
        assert_eq!(
            report.processed.unwrap().outcome,
            Outcome::Completed,
            "{:?}",
            view.last_error
        );
        assert_eq!(view.status, Status::Completed);
    }
}
