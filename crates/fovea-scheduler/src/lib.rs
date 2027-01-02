//! # fovea-scheduler
//!
//! 持久化"条件指令"（conditional instructions）与注意力查询（attention）的 Rust 库，供
//! `fovead` 进程内调用。设计依据 `docs/DESIGN.md`：
//!
//! - 一条指令 = 可修改、可取消的意图：触发条件（`dependencies`）、引用的数据版本
//!   （`dataRefs`）、验收标准（`acceptanceCriteria`）。条件未满足时安静等待；上游
//!   关闭/取消或失败时说明原因并交还给人，绝不冒充完成。
//! - **依赖与数据引用分开**：`dependencies` 决定*何时*可以执行（等待条件或上游指令）；
//!   `dataRefs` 决定*用什么数据*执行，不参与就绪判定，只在 `claim` 时解析为具体版本。
//! - **验收绑定产物版本**：指令只产出**一个**输出产物（可报告多个不可变版本）。验收由
//!   受信任宿主通过 [`Scheduler::record_acceptance`] 记录，绑定 `specVersion` +
//!   产物 id + 版本号 + 内容 `digest`。任何新版本或定义修改都会使旧验收过期（stale）。
//! - **权限不足不执行**：指令可声明 `requiredCapability`；授权只能由受信任宿主通过
//!   [`Scheduler::grant_permission`] 写入。未授权时状态为 `needsHuman`，`claim`
//!   直接拒绝且不消耗重试次数。
//! - **有限重试**：`maxAttempts`（默认 1）是总尝试次数上限；每次 `claim` 消耗一次，
//!   `failAttempt` 在预算耗尽时进入终态 `failed`，不会无限重试。
//! - **取消**：非终态指令可取消；运行中的 attempt 同时作废，之后不能再报告产物、
//!   失败或完成。下游依赖它的指令变为 `needsHuman`（原因 `dependencyFailed`）。
//! - **区分等机器与等人**：`waitingMachine` / `ready` / `running` 等待机器；
//!   `needsHuman` 等待人的决定或授权（缺少权限、上游失败/取消）。
//! - **注意力查询**：`attention.list` 直接从指令事实派生三组列表，不维护第二套任务表。
//! - **重启恢复**：所有状态存于 SQLite；`Scheduler::open` 在事务内把上次遗留的
//!   `running` attempt 标为 `interrupted`。它不会被当作完成：预算未耗尽则可重新
//!   `claim`（消耗下一次尝试），耗尽则进入 `failed`。
//!
//! ## 持久化与事务
//!
//! 使用 `rusqlite`（bundled SQLite）。每个写 RPC 在 `BEGIN IMMEDIATE` 事务中执行；
//! 所有表都以 `workspaceId` 为隔离键，任何跨 home 的读写都查不到对方数据（包括同名条件、
//! 同名产物、同名权限）。指令 id (`instr-N`) 全局唯一。
//!
//! ## 信任边界（禁止普通客户端伪造权限或验收）
//!
//! `rpc` 只暴露 `instructions.*` 与 `attention.*`。它**不能**授权，也**不能**记录验收：
//!
//! - 授权只存在于 [`Scheduler::grant_permission`] / [`Scheduler::revoke_permission`]；
//! - 验收只存在于 [`Scheduler::record_acceptance`]（要求 `digest` 与已报告产物版本的
//!   摘要一致），由校验器/守护进程在进程内调用，绝不经由 RPC 暴露；
//! - `instructions.complete` 只接受 `instructionId` + 当前运行 attempt 的 `attemptToken`，
//!   服务端重新核对依赖、权限与验收记录；缺少验收、验收失败或验收过期都会报错，
//!   指令保持未完成；
//! - 所有 RPC 参数结构均 `deny_unknown_fields`，客户端夹带 `status`、`granted`、
//!   `authorized`、`accepted`、`passed` 等字段会被拒绝；`instructions.complete` 也不接受
//!   任何客户端提供的验收/证据字段。
//!
//! ## 状态（`InstructionView.status`）
//!
//! | 状态 | `waitingOn` | 含义 |
//! |---|---|---|
//! | `waitingMachine` | `machine` | 有依赖尚未满足（条件 pending 或上游指令未完成），安静等待 |
//! | `needsHuman` | `human` | 需要人：`permissionRequired`（缺授权）或 `dependencyFailed`（上游失败/取消或条件失败） |
//! | `ready` | `machine` | 依赖与权限均已满足，可被 `claim`；若之前失败过且还有预算则 `reason=retryPending` |
//! | `running` | `machine` | 有运行中的 attempt |
//! | `completed` | `null` | 终态：仅当验收通过且绑定当前规格与最新产物版本 |
//! | `failed` | `null` | 终态：重试预算耗尽（`reason=retryExhausted`） |
//! | `cancelled` | `null` | 终态：已取消（`reason=cancelled`） |
//!
//! 只有 `completed` / `failed` / `cancelled` 落库为 phase；其余状态每次读取时从事实
//! 重新推导，因此条件被重新报告、权限被授予/撤销、上游完成/取消后状态立即反映。
//!
//! ## RPC 方法一览
//!
//! 所有方法签名：`Scheduler::rpc(workspace_id, method, params)`，失败返回 `Err`，成功返回
//! JSON 对象。字段与状态值为 camelCase。`params` 可为 `null`（等价于 `{}`，仅适用于
//! `attention.list`）。
//!
//! ### `instructions.create`
//!
//! 创建指令。请求字段（未知字段拒绝）：
//!
//! | 字段 | 必填 | 说明 |
//! |---|---|---|
//! | `title` | 是 | 非空标题 |
//! | `description` | 否 | 非空描述 |
//! | `requiredCapability` | 否 | 执行所需能力（例如 `publish`）。只是需求声明，不是授权 |
//! | `maxAttempts` | 否 | 总尝试次数上限，默认 `1`，必须 ≥ 1 |
//! | `dependencies` | 否 | 依赖数组，默认 `[]`：`{"kind":"condition","key":"pr-42"}` 或 `{"kind":"instruction","instructionId":"instr-1"}` |
//! | `dataRefs` | 否 | 数据引用数组，默认 `[]`：`{"artifactId":"summary","version":2}`，`version` 可省略表示 claim 时取最新 |
//! | `acceptanceCriteria` | 是 | 非空数组 `{"id":"build","description":"CI build passes"}`，id 唯一 |
//!
//! 响应：`{"instruction": InstructionView}`。依赖的上游指令必须已存在于同一 home；
//! 拒绝自依赖与依赖环。当前规格版本 `specVersion = 1`。
//!
//! ### `instructions.update`
//!
//! 修改 `waitingMachine` / `needsHuman` / `ready`（非运行中、非终态）的指令。请求：
//! `instructionId`（必填）加任意一个或多个字段：`title`、`description`（传 `null`
//! 清空）、`requiredCapability`（传 `null` 清空）、`maxAttempts`（若有已消耗尝试，
//! 必须大于 `attempts`）、`dependencies`、`dataRefs`、`acceptanceCriteria`。
//! 不允许运行中修改（先取消）。每次成功修改 `specVersion + 1`，使旧验收立即过期；
//! 已消耗的尝试次数不重置。
//!
//! 响应：`{"instruction": InstructionView}`。
//!
//! ### `instructions.get`
//!
//! 请求：`{"instructionId":"instr-1"}`。响应：`{"instruction": InstructionView}`。
//!
//! ### `instructions.list`
//!
//! 请求（可省略/null 参数对象）：`{"status"?: "needsHuman"|"waitingMachine"|"ready"|"running"|"completed"|"failed"|"cancelled", "limit"?: 正整数}`。
//! 按创建顺序返回。响应：`{"instructions": [InstructionView, ...]}`。
//!
//! ### `instructions.cancel`
//!
//! 请求：`{"instructionId":"instr-1","reason"?: "..."}`。取消活动指令：运行中的
//! attempt 同时作废；重复取消已取消指令幂等返回当前视图；已完成/已失败指令拒绝取消。
//! 响应：`{"instruction": InstructionView}`。
//!
//! ### `instructions.resolveCondition`
//!
//! 报告一个被观察的外部条件（系统/工具/CI 的观察事实，不是权限或验收）。
//! 请求：`{"key":"pr-42","outcome":"satisfied"|"failed","detail"?: "..."}`。
//! `outcome=failed` 表示条件以否定方式结束（例如 `detail: "PR closed without merge"`），
//! 依赖它的指令进入 `needsHuman` / `dependencyFailed` 并在 `detail` 中说明原因。
//! 同一 `key` 可被重新报告（覆盖旧状态，例如 PR 重新打开后合并）；条件按 home 隔离。
//! 响应：`{"condition": {"key","state","detail","updatedAt"}}`。
//!
//! ### `instructions.claim`
//!
//! 请求：`{"instructionId":"instr-1"}`。仅当状态为 `ready` 时成功：
//! 依赖全部满足且所需能力已授权。成功后 `attempts + 1`、创建运行中的 attempt 并返回
//! 令牌；同时把 `dataRefs` 解析为具体产物版本（固定版本不存在或最新引用的产物尚无
//! 版本时失败，且不消耗尝试）。等待依赖、缺权限、运行中或终态均报错，不消耗尝试。
//!
//! 响应：`{"instruction": InstructionView, "attempt": {"attemptNo":1,"token":"...",
//! "resolvedDataRefs":[{"artifactId":"summary","version":2,"digest":"..."}],"startedAt":0}}`。
//! 之后 `instructions.reportArtifact` / `instructions.failAttempt` /
//! `instructions.complete` 必须携带该 `attemptToken`。
//!
//! ### `instructions.reportArtifact`
//!
//! 请求：`{"instructionId","attemptToken","artifactId","digest","version"?, "contentRef"?}`。
//! 必须匹配当前运行中的 attempt。一条指令只产出一个输出产物；后续版本追加到同一
//! `artifactId`。版本不可变：重复版本号只有在摘要与所属指令都相同时幂等；显式
//! `version` 必须是下一个版本号；省略则自动取最新 + 1。`digest`（如 sha256）是验收
//! 绑定的内容指纹。不接受任何验收字段。响应：
//! `{"artifact": ArtifactView, "instruction": InstructionView}`。
//!
//! ### `instructions.failAttempt`
//!
//! 请求：`{"instructionId","attemptToken","error":"..."}`。把运行中的 attempt 标为
//! 失败。若 `attempts < maxAttempts`，指令保持活动并变为 `ready`（`reason=retryPending`，
//! `detail=error`），可再次 `claim`；否则进入终态 `failed`（`reason=retryExhausted`）。
//! 响应：`{"instruction": InstructionView}`。
//!
//! ### `instructions.complete`
//!
//! 请求：仅 `{"instructionId","attemptToken"}`（任何额外字段如 `accepted`/`passed`/
//! `evidence` 都被拒绝）。成功必须同时满足：
//!
//! 1. 指令活动且该 token 对应当前运行中的 attempt；
//! 2. 所有依赖当前均为 satisfied；
//! 3. 若声明了 `requiredCapability`，该能力当前仍已授权（通过测试不等于获得发布权限）；
//! 4. 已报告输出产物，且存在一条**通过**的验收记录，绑定当前 `specVersion`、该产物
//!    的**最新版本**与相同 `digest`。
//!
//! 否则返回错误（`acceptance missing` / `acceptance failed` / `acceptance is stale` /
//! `dependency failed` / `capability ... has not been granted` 等），指令状态不变，
//! 不会伪造完成。成功进入终态 `completed`。响应：`{"instruction": InstructionView}`。
//!
//! ### `attention.list`
//!
//! 请求：`{}`（或省略/null）。从指令实时派生，按 home 隔离。响应：
//!
//! ```json
//! {
//!   "workspaceId": "home-1",
//!   "needsHuman": [InstructionView, ...],
//!   "machine": [InstructionView, ...],
//!   "settled": [InstructionView, ...],
//!   "counts": {"needsHuman": 0, "machine": 0, "settled": 0}
//! }
//! ```
//!
//! - `needsHuman`：需要人判断/授权的事，优先展示（`dependencyFailed` 先于
//!   `permissionRequired`）；每个条目带 `reason`、`detail`、`neededCapability`、
//!   `availableActions`（人此刻能通过 RPC 改变什么：`update`、`cancel`）。
//! - `machine`：安静等待或自动推进的事（`waitingMachine` / `ready` / `running`）。
//! - `settled`：`completed` / `failed` / `cancelled`，最近更新的在前，用于回来后说明
//!   "完成了什么、什么没动、下一步由谁负责"。
//!
//! ## 受信任宿主 API（不走 RPC）
//!
//! - [`Scheduler::grant_permission`] / [`Scheduler::revoke_permission`]：按
//!   `(workspaceId, capability)` 授予/撤销能力。
//! - [`Scheduler::record_acceptance`]：记录校验器对某产物版本的验收结果。必须与已报告
//!   产物的 `instructionId`、`artifactId`、`version`、`digest` 完全匹配；所有
//!   `acceptanceCriteria` 都通过才记为通过，缺失的标准视为失败，未知标准 id 报错。
//!
//! ## 重启恢复
//!
//! [`Scheduler::open`] 打开已有数据库后，在一个 `IMMEDIATE` 事务里把所有遗留
//! `running` attempt 标为 `interrupted`。对应活动指令：若 `attempts >= maxAttempts`
//! 则进入终态 `failed`（`reason=retryExhausted`，`detail="attempt interrupted by
//! scheduler restart"`）；否则保留活动状态并把该错误写入 `lastError`，等待下一次
//! `claim`。已完成的指令、已记录的条件/产物/验收/权限原样保留。
//!
//! ## 示例
//!
//! ```rust,no_run
//! use fovea_scheduler::{AcceptanceReport, CriterionResult, Scheduler};
//! use serde_json::json;
//!
//! fn main() -> anyhow::Result<()> {
//!     let mut scheduler = Scheduler::open("fovea-scheduler.db")?;
//!
//!     // "等 PR 合并，用最终摘要更新文档；构建通过且链接有效才算完成。"
//!     let created = scheduler.rpc(
//!         "home-1",
//!         "instructions.create",
//!         json!({
//!             "title": "Update docs with final summary",
//!             "requiredCapability": "doc.update",
//!             "maxAttempts": 3,
//!             "dependencies": [{ "kind": "condition", "key": "pr-42" }],
//!             "dataRefs": [{ "artifactId": "summary", "version": 2 }],
//!             "acceptanceCriteria": [
//!                 { "id": "build", "description": "CI build passes" },
//!                 { "id": "links", "description": "All links resolve" }
//!             ]
//!         }),
//!     )?;
//!     let id = created["instruction"]["id"].as_str().unwrap().to_string();
//!     assert_eq!(created["instruction"]["status"], "waitingMachine");
//!
//!     scheduler.rpc("home-1", "instructions.resolveCondition", json!({
//!         "key": "pr-42", "outcome": "satisfied"
//!     }))?;
//!     // 状态变为 needsHuman（缺权限），授权只能由受信任宿主完成：
//!     scheduler.grant_permission("home-1", "doc.update")?;
//!     let claimed = scheduler.rpc("home-1", "instructions.claim", json!({ "instructionId": id }))?;
//!     let token = claimed["attempt"]["token"].as_str().unwrap().to_string();
//!
//!     scheduler.rpc("home-1", "instructions.reportArtifact", json!({
//!         "instructionId": id, "attemptToken": token,
//!         "artifactId": "docs", "digest": "sha256:abc"
//!     }))?;
//!     scheduler.record_acceptance("home-1", AcceptanceReport {
//!         instruction_id: id.clone(),
//!         artifact_id: "docs".into(),
//!         version: 1,
//!         digest: "sha256:abc".into(),
//!         criteria: vec![
//!             CriterionResult { criterion_id: "build".into(), passed: true },
//!             CriterionResult { criterion_id: "links".into(), passed: true },
//!         ],
//!         evidence: json!({"url": "https://ci.example/run/1"}),
//!         verified_by: "ci-verifier".into(),
//!     })?;
//!     let done = scheduler.rpc("home-1", "instructions.complete", json!({
//!         "instructionId": id, "attemptToken": token
//!     }))?;
//!     assert_eq!(done["instruction"]["status"], "completed");
//!     Ok(())
//! }
//! ```

mod engine;
mod model;

use std::time::Duration;

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use model::{
    AttentionListParams, CancelParams, ClaimParams, CompleteParams, CreateParams,
    FailAttemptParams, GetParams, ListParams, ReportArtifactParams, ResolveConditionParams,
    UpdateParams,
};

pub use model::{
    AcceptanceCriterion, AcceptanceRecordView, AcceptanceReport, AcceptanceState, ArtifactView,
    AttemptView, AttentionCounts, AttentionList, ConditionState, ConditionView, CriterionResult,
    DataRef, Dependency, DependencyState, DependencyStatus, InstructionView, Reason,
    ResolvedDataRef, Status, WaitingOn,
};

/// Persistent conditional-instruction scheduler.
///
/// See the [crate-level documentation](crate) for the RPC method reference, trust
/// boundary, state model, and restart recovery semantics.
pub struct Scheduler {
    conn: Connection,
}

impl Scheduler {
    /// Open (creating if needed) the SQLite database at `path`, initialize the
    /// schema, and recover attempts interrupted by a previous process.
    ///
    /// Missing parent directories are created. `":memory:"` is supported but does
    /// not survive reopening. Existing rows are upgraded in place with
    /// `CREATE TABLE IF NOT EXISTS`.
    pub fn open(path: impl AsRef<std::path::Path>) -> anyhow::Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
            && !parent.exists()
        {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("creating scheduler database directory {}", parent.display())
            })?;
        }
        let mut conn = Connection::open(path)
            .with_context(|| format!("opening scheduler database {}", path.display()))?;
        configure_conn(&conn)?;
        conn.execute_batch(engine::SCHEMA)
            .context("initializing scheduler schema")?;
        {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            engine::recover(&tx)?;
            tx.commit()?;
        }
        Ok(Self { conn })
    }

    /// Dispatch one JSON-RPC-style call scoped to `workspace_id`.
    ///
    /// Only methods prefixed with `instructions.` or `attention.` are accepted;
    /// unknown methods return an error. Every write runs in a single
    /// `BEGIN IMMEDIATE` transaction. Requests containing unknown fields are
    /// rejected, so ordinary clients cannot forge permissions or acceptance.
    ///
    /// See the [crate-level method reference](crate#rpc-方法一览) for every method's
    /// request/response schema.
    pub fn rpc(
        &mut self,
        workspace_id: &str,
        method: &str,
        params: serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        validate_home(workspace_id)?;
        let params = if params.is_null() {
            Value::Object(Default::default())
        } else {
            params
        };
        match method {
            "instructions.create" => {
                let params: CreateParams = parse_params(params)?;
                let instruction =
                    self.write(|conn| engine::create_instruction(conn, workspace_id, params))?;
                Ok(json!({ "instruction": instruction }))
            }
            "instructions.update" => {
                let params: UpdateParams = parse_params(params)?;
                let instruction =
                    self.write(|conn| engine::update_instruction(conn, workspace_id, params))?;
                Ok(json!({ "instruction": instruction }))
            }
            "instructions.get" => {
                let params: GetParams = parse_params(params)?;
                let instruction =
                    engine::get_instruction(&self.conn, workspace_id, &params.instruction_id)?;
                Ok(json!({ "instruction": instruction }))
            }
            "instructions.list" => {
                let params: ListParams = parse_params(params)?;
                let instructions = engine::list_instructions(
                    &self.conn,
                    workspace_id,
                    params.status,
                    params.limit,
                )?;
                Ok(json!({ "instructions": instructions }))
            }
            "instructions.cancel" => {
                let params: CancelParams = parse_params(params)?;
                let instruction = self.write(|conn| {
                    engine::cancel_instruction(
                        conn,
                        workspace_id,
                        &params.instruction_id,
                        params.reason,
                    )
                })?;
                Ok(json!({ "instruction": instruction }))
            }
            "instructions.resolveCondition" => {
                let params: ResolveConditionParams = parse_params(params)?;
                let condition = self.write(|conn| {
                    engine::resolve_condition(
                        conn,
                        workspace_id,
                        &params.key,
                        params.outcome,
                        params.detail,
                    )
                })?;
                Ok(json!({ "condition": condition }))
            }
            "instructions.claim" => {
                let params: ClaimParams = parse_params(params)?;
                let (instruction, attempt) = self.write(|conn| {
                    engine::claim_instruction(conn, workspace_id, &params.instruction_id)
                })?;
                Ok(json!({ "instruction": instruction, "attempt": attempt }))
            }
            "instructions.reportArtifact" => {
                let params: ReportArtifactParams = parse_params(params)?;
                let (artifact, instruction) =
                    self.write(|conn| engine::report_artifact(conn, workspace_id, params))?;
                Ok(json!({ "artifact": artifact, "instruction": instruction }))
            }
            "instructions.failAttempt" => {
                let params: FailAttemptParams = parse_params(params)?;
                let instruction = self.write(|conn| {
                    engine::fail_attempt(
                        conn,
                        workspace_id,
                        &params.instruction_id,
                        &params.attempt_token,
                        &params.error,
                    )
                })?;
                Ok(json!({ "instruction": instruction }))
            }
            "instructions.complete" => {
                let params: CompleteParams = parse_params(params)?;
                let instruction = self.write(|conn| {
                    engine::complete_instruction(
                        conn,
                        workspace_id,
                        &params.instruction_id,
                        &params.attempt_token,
                    )
                })?;
                Ok(json!({ "instruction": instruction }))
            }
            "attention.list" => {
                let _params: AttentionListParams = parse_params(params)?;
                let list = engine::attention_list(&self.conn, workspace_id)?;
                serde_json::to_value(list).context("serializing attention list")
            }
            other => bail!("unknown method '{other}'; expected instructions.* or attention.*"),
        }
    }

    /// Trusted host API: grant `capability` for `workspace_id`.
    ///
    /// Never reachable through [`Scheduler::rpc`]. Idempotent; re-granting
    /// refreshes the timestamp.
    /// Moves all legacy Home-scoped scheduler rows into one workspace.
    ///
    /// Instruction IDs are globally unique. Condition and artifact keys that
    /// collide across Homes abort the migration before anything is committed.
    pub fn consolidate_homes(&mut self, canonical: &str) -> anyhow::Result<()> {
        validate_home(canonical)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (table, sql) in [
            (
                "conditions",
                "SELECT 1 FROM conditions a JOIN conditions b ON a.key = b.key WHERE a.home_id <> ?1 AND b.home_id = ?1 LIMIT 1",
            ),
            (
                "artifact_versions",
                "SELECT 1 FROM artifact_versions a JOIN artifact_versions b ON a.artifact_id = b.artifact_id AND a.version = b.version WHERE a.home_id <> ?1 AND b.home_id = ?1 LIMIT 1",
            ),
        ] {
            let conflict = tx.query_row(sql, [canonical], |_| Ok(())).optional()?;
            if conflict.is_some() {
                anyhow::bail!("legacy scheduler {table} key conflict during workspace migration");
            }
        }
        tx.execute(
            "UPDATE instructions SET home_id = ?1 WHERE home_id <> ?1",
            [canonical],
        )?;
        tx.execute(
            "UPDATE conditions SET home_id = ?1 WHERE home_id <> ?1",
            [canonical],
        )?;
        tx.execute(
            "UPDATE artifact_versions SET home_id = ?1 WHERE home_id <> ?1",
            [canonical],
        )?;
        tx.execute(
            "UPDATE attempts SET home_id = ?1 WHERE home_id <> ?1",
            [canonical],
        )?;
        tx.execute(
            "UPDATE acceptance_records SET home_id = ?1 WHERE home_id <> ?1",
            [canonical],
        )?;
        // Never promote legacy grants to the shared workspace.
        tx.execute("DELETE FROM permissions WHERE home_id <> ?1", [canonical])?;
        tx.commit()?;
        Ok(())
    }

    pub fn grant_permission(&mut self, workspace_id: &str, capability: &str) -> anyhow::Result<()> {
        validate_home(workspace_id)?;
        self.write(|conn| engine::grant_permission(conn, workspace_id, capability))
    }

    /// Trusted host API: revoke `capability` for `workspace_id`.
    ///
    /// Returns `true` if a grant existed. Never reachable through
    /// [`Scheduler::rpc`].
    pub fn revoke_permission(
        &mut self,
        workspace_id: &str,
        capability: &str,
    ) -> anyhow::Result<bool> {
        validate_home(workspace_id)?;
        self.write(|conn| engine::revoke_permission(conn, workspace_id, capability))
    }

    /// Trusted host API: record a verifier's acceptance verdict for an
    /// instruction's output artifact version.
    ///
    /// This is the only way acceptance enters the system; it is never reachable
    /// through [`Scheduler::rpc`]. The report's `digest` must equal the digest
    /// stored for `(artifactId, version)`, and `artifactId` must be the
    /// instruction's output artifact. The verdict is bound to the instruction's
    /// current `specVersion`, the artifact id, version, and digest; any later
    /// artifact version or instruction update makes it stale. The record passes
    /// only when every criterion in the instruction's `acceptanceCriteria` has a
    /// passing verdict; missing criteria count as failed and unknown criterion
    /// ids are rejected.
    pub fn record_acceptance(
        &mut self,
        workspace_id: &str,
        report: AcceptanceReport,
    ) -> anyhow::Result<AcceptanceRecordView> {
        validate_home(workspace_id)?;
        self.write(|conn| engine::record_acceptance(conn, workspace_id, report))
    }

    fn write<T>(&mut self, action: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = action(&tx)?;
        tx.commit()?;
        Ok(value)
    }
}

/// Applies connection pragmas for the long-lived scheduler connection.
///
/// WAL keeps reads non-blocking and avoids rewriting the whole database file
/// on every commit; `synchronous = NORMAL` is the SQLite-recommended pairing
/// for WAL (crash-safe, may only lose the most recent commit on power loss).
/// In-memory databases cannot switch journal mode and report `memory`.
fn configure_conn(conn: &Connection) -> Result<()> {
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if mode != "wal" && mode != "memory" {
        bail!("scheduler database could not enable WAL journal mode (got '{mode}')");
    }
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    Ok(())
}

fn validate_home(workspace_id: &str) -> Result<()> {
    if workspace_id.trim().is_empty() {
        bail!("workspaceId must not be empty");
    }
    Ok(())
}

fn parse_params<T: DeserializeOwned>(params: Value) -> Result<T> {
    serde_json::from_value(params).context("invalid params")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static WAL_TEST: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn file_databases_use_wal_and_normal_synchronous() {
        let dir = std::env::temp_dir().join(format!(
            "fovea-scheduler-wal-{}-{}",
            std::process::id(),
            WAL_TEST.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("scheduler.db");

        // `Scheduler::open` applies the WAL setting, which persists in the file.
        let scheduler = Scheduler::open(&path).unwrap();
        drop(scheduler);
        let conn = Connection::open(&path).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");

        configure_conn(&conn).unwrap();
        let synchronous: i64 = conn
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        assert_eq!(synchronous, 1, "synchronous must be NORMAL");
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn in_memory_scheduler_still_opens_and_serves_rpcs() {
        let mut scheduler = Scheduler::open(":memory:").unwrap();
        let listed = scheduler
            .rpc("home-1", "attention.list", Value::Null)
            .unwrap();
        assert_eq!(listed["counts"]["needsHuman"], 0);
    }
}
