//! Wire and domain types shared by the scheduler engine and its JSON-RPC surface.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Derived lifecycle status of an instruction.
///
/// Only `Completed`, `Failed`, and `Cancelled` are persisted terminal states. The
/// other statuses are computed from persisted facts (dependencies, permission
/// grants, running attempts, retry budget) on every read, so they can never drift
/// out of sync with the underlying facts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Active, but at least one dependency is still pending. Quietly waiting on
    /// the machine / outside world.
    WaitingMachine,
    /// A human decision or authorization is needed: a dependency failed
    /// (for example an upstream PR closed unmerged) or a required capability has
    /// not been granted.
    NeedsHuman,
    /// Dependencies are satisfied and permission (if required) is granted; the
    /// next executor claim may start an attempt. Retries that still have budget
    /// also land here.
    Ready,
    /// An executor holds a running attempt.
    Running,
    /// Terminal: a passing acceptance record was verified for the instruction's
    /// current spec version and latest output artifact version.
    Completed,
    /// Terminal: retry budget exhausted. Never used as a shortcut for
    /// "acceptance failed" or "condition failed".
    Failed,
    /// Terminal: cancelled by a human or parent workflow.
    Cancelled,
}

impl Status {
    /// Whether this status waits on a human, a machine, or nothing (settled).
    pub fn waiting_on(self) -> Option<WaitingOn> {
        match self {
            Self::WaitingMachine | Self::Ready | Self::Running => Some(WaitingOn::Machine),
            Self::NeedsHuman => Some(WaitingOn::Human),
            Self::Completed | Self::Failed | Self::Cancelled => None,
        }
    }
}

/// Who (or what) an active instruction is waiting on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WaitingOn {
    Human,
    Machine,
}

/// Machine-readable explanation for the current status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// Waiting for one or more dependencies (conditions or upstream instructions).
    ConditionsPending,
    /// A condition or upstream instruction failed / was cancelled; a human must
    /// revise or cancel the instruction.
    DependencyFailed,
    /// The instruction's required capability has not been granted by the host.
    PermissionRequired,
    /// A previous attempt failed and retry budget remains.
    RetryPending,
    /// An executor attempt is currently running.
    Running,
    /// Retry budget was exhausted; see `lastError` / `detail`.
    RetryExhausted,
    /// The instruction was cancelled.
    Cancelled,
}

/// State of acceptance for the instruction's current spec and latest output
/// artifact version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AcceptanceState {
    /// No acceptance has ever been recorded for this instruction.
    None,
    /// The latest acceptance matching the current spec and latest artifact
    /// version/digest passed.
    Passed,
    /// The latest acceptance matching the current spec and latest artifact
    /// version failed at least one criterion.
    Failed,
    /// An acceptance exists, but it was recorded for an older spec version or an
    /// older output artifact version/digest. It cannot be used to complete.
    Stale,
}

/// Persisted state of an observed condition ("PR merged", "build green", ...).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConditionState {
    Satisfied,
    Failed,
}

/// Status of a single dependency while evaluating an instruction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DependencyStatus {
    Pending,
    Satisfied,
    Failed,
}

/// A gate that must be satisfied before an instruction may execute.
///
/// Dependencies decide *when* an instruction can run. They are structurally
/// separate from [`DataRef`]s, which decide *what data* an instruction reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Dependency {
    /// Wait until condition `key` is reported satisfied. If the condition is
    /// reported failed (for example "PR closed without merge"), the dependency
    /// fails with that detail.
    Condition { key: String },
    /// Wait until upstream instruction `instructionId` reaches `completed`.
    /// Cancelling or failing the upstream instruction fails this dependency.
    Instruction { instruction_id: String },
}

/// Evaluated state of a [`Dependency`], mirroring its shape plus status/detail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DependencyState {
    Condition {
        key: String,
        status: DependencyStatus,
        detail: Option<String>,
    },
    Instruction {
        instruction_id: String,
        status: DependencyStatus,
        detail: Option<String>,
    },
}

/// Reference to an artifact version used as input data.
///
/// Data references never gate readiness. They are resolved when an attempt is
/// claimed: a pinned `version` must exist, an unpinned reference resolves to the
/// artifact's latest version at claim time. Missing data causes `claim` to fail
/// without consuming retry budget.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataRef {
    pub artifact_id: String,
    /// Pin to an exact version. `null`/absent means "latest at claim time".
    #[serde(default)]
    pub version: Option<i64>,
}

/// One acceptance criterion that must pass for the instruction's output artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptanceCriterion {
    pub id: String,
    pub description: String,
}

/// Verdict for one acceptance criterion, supplied by a trusted verifier.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CriterionResult {
    pub criterion_id: String,
    pub passed: bool,
}

/// Trusted-host input for [`crate::Scheduler::record_acceptance`].
///
/// This type is accepted only through the in-process trusted API, never through
/// [`crate::Scheduler::rpc`]. `digest` must match the digest stored for the
/// referenced artifact version, binding the verdict to that exact content.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptanceReport {
    pub instruction_id: String,
    pub artifact_id: String,
    pub version: i64,
    pub digest: String,
    /// Verdicts for criteria that were evaluated. Criteria that are omitted (or
    /// reported `passed: false`) fail. Unknown criterion ids are rejected.
    pub criteria: Vec<CriterionResult>,
    /// Free-form evidence recorded alongside the verdict (logs, URLs, checks).
    #[serde(default)]
    pub evidence: Value,
    /// Identifier of the trusted verifier that produced this verdict.
    pub verified_by: String,
}

/// Persisted acceptance verdict bound to an instruction spec version and an
/// immutable artifact version/digest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceRecordView {
    pub id: i64,
    pub instruction_id: String,
    pub spec_version: i64,
    pub artifact_id: String,
    pub version: i64,
    pub digest: String,
    pub passed: bool,
    pub results: Vec<CriterionResult>,
    pub evidence: Value,
    pub verified_by: String,
    pub created_at: i64,
}

/// One immutable version of an artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactView {
    pub artifact_id: String,
    pub version: i64,
    pub digest: String,
    pub content_ref: Option<String>,
    pub instruction_id: Option<String>,
    pub created_at: i64,
}

/// A data reference resolved against stored artifact versions at claim time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDataRef {
    pub artifact_id: String,
    pub version: i64,
    pub digest: String,
}

/// The running attempt created by `instructions.claim`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptView {
    pub attempt_no: u32,
    /// Opaque token required by `reportArtifact`, `failAttempt`, and `complete`.
    pub token: String,
    pub resolved_data_refs: Vec<ResolvedDataRef>,
    pub started_at: i64,
}

/// An observed external condition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConditionView {
    pub key: String,
    pub state: ConditionState,
    pub detail: Option<String>,
    pub updated_at: i64,
}

/// Full read model of an instruction. Returned by most `instructions.*` methods
/// and by `attention.list`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstructionView {
    pub id: String,
    pub workspace_id: String,
    pub title: String,
    pub description: Option<String>,
    pub required_capability: Option<String>,
    pub status: Status,
    pub waiting_on: Option<WaitingOn>,
    pub reason: Option<Reason>,
    pub detail: Option<String>,
    pub needed_capability: Option<String>,
    /// Client RPC actions that can currently change this instruction.
    pub available_actions: Vec<String>,
    pub max_attempts: u32,
    pub attempts: u32,
    pub attempts_remaining: u32,
    pub dependencies: Vec<Dependency>,
    pub dependency_states: Vec<DependencyState>,
    pub data_refs: Vec<DataRef>,
    pub acceptance_criteria: Vec<AcceptanceCriterion>,
    pub acceptance_state: AcceptanceState,
    /// Latest version of the instruction's output artifact, if any.
    pub output_artifact: Option<ArtifactView>,
    /// Most recently recorded acceptance, regardless of whether it is still valid.
    pub latest_acceptance: Option<AcceptanceRecordView>,
    pub spec_version: i64,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub completed_at: Option<i64>,
    pub cancelled_at: Option<i64>,
}

/// Grouped result of `attention.list`, derived live from instructions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionList {
    pub workspace_id: String,
    /// Human decisions first: permission grants and failed/cancelled dependencies.
    pub needs_human: Vec<InstructionView>,
    /// Quiet machine work: waiting conditions, ready work, running attempts.
    pub machine: Vec<InstructionView>,
    /// Completed, failed, and cancelled instructions (most recently updated first).
    pub settled: Vec<InstructionView>,
    pub counts: AttentionCounts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionCounts {
    pub needs_human: usize,
    pub machine: usize,
    pub settled: usize,
}

/// Serializer helper for patch fields where absent, `null`, and a value are
/// three distinct cases (`description` and `requiredCapability` on update).
pub(crate) fn deserialize_double_option<'de, D, T>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(deserializer)?))
}

// ---------------------------------------------------------------------------
// RPC parameter structs. Every struct denies unknown fields so ordinary clients
// cannot smuggle protected fields such as `status`, `granted`, `accepted`, or
// `passed` into a request.
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateParams {
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub required_capability: Option<String>,
    #[serde(default)]
    pub max_attempts: Option<u32>,
    #[serde(default)]
    pub dependencies: Vec<Dependency>,
    #[serde(default)]
    pub data_refs: Vec<DataRef>,
    pub acceptance_criteria: Vec<AcceptanceCriterion>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UpdateParams {
    pub instruction_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub required_capability: Option<Option<String>>,
    #[serde(default)]
    pub max_attempts: Option<u32>,
    #[serde(default)]
    pub dependencies: Option<Vec<Dependency>>,
    #[serde(default)]
    pub data_refs: Option<Vec<DataRef>>,
    #[serde(default)]
    pub acceptance_criteria: Option<Vec<AcceptanceCriterion>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GetParams {
    pub instruction_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ListParams {
    #[serde(default)]
    pub status: Option<Status>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CancelParams {
    pub instruction_id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ResolveConditionParams {
    pub key: String,
    pub outcome: ConditionState,
    #[serde(default)]
    pub detail: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ClaimParams {
    pub instruction_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReportArtifactParams {
    pub instruction_id: String,
    pub attempt_token: String,
    pub artifact_id: String,
    pub digest: String,
    #[serde(default)]
    pub version: Option<i64>,
    #[serde(default)]
    pub content_ref: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FailAttemptParams {
    pub instruction_id: String,
    pub attempt_token: String,
    pub error: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CompleteParams {
    pub instruction_id: String,
    pub attempt_token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AttentionListParams {}
