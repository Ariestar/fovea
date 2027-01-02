//! Fovea 本地存储闭环（`fovea-store`）。
//!
//! 这一层只负责本地持久化与离线迁移，不涉及网络、执行环境或前端：
//!
//! - 一个数据目录（`Store::open(path)`）下有一个 `catalog.json` 和多个 Home，每个 Home
//!   一个独立 SQLite 数据库（`homes/<workspace_id>/home.db`）。首次打开自动创建一个默认 Home。
//! - 所有创作线、消息都必须显式传入 `workspace_id`，不同 Home 的数据物理隔离。
//! - 创作线不绑定项目；消息按行内连续 `seq` 排序。
//! - `fork_line` 事务性地从父创作线分出一条可独立收发消息的新创作线，携带选中的上下文
//!   消息 ID（必须属于父创作线）和来源关系（`parent_line_id`）。
//! - `merge_line` 事务性地记录一次手动合流：把子线选中的结论采纳回目标线，生成不可变的
//!   `MergeRecord`。合流只写记录，不改动、不删除任何创作线或消息；`list_merges` 可按创作线
//!   查询参与 source 或 target 的记录。
//! - 每个 Home 的 SQLite schema 使用 `PRAGMA user_version` 严格匹配当前版本 10；新库直接按当前
//!   完整 schema 创建，v5、v7、v8 与 v9 数据库在打开时升级，其他旧版本直接拒绝，不做兼容。
//! - 离线转移是单文件导出/导入：导出为带 SHA-256 校验的 JSON bundle（格式版本 6，
//!   包含执行配置、范围与 Run 历史），仅接受当前版本 bundle，先完整校验再落盘，
//!   不覆盖冲突、不删除源、不复制凭据、失败不留半成品。它不是在线迁移，不做同步、自动
//!   合并或热切换。
//!
//! # 最小示例
//!
//! ```no_run
//! use fovea_store::{MessageRole, Store};
//!
//! fn main() -> Result<(), fovea_store::StoreError> {
//!     let mut store = Store::open("fovea-data")?;
//!     let home = store.create_home("Work")?;
//!     let line = store.create_line(&home.id, "First idea")?;
//!     let first = store.add_message(&home.id, &line.id, MessageRole::User, "hello")?;
//!     let forked = store.fork_line(&home.id, &line.id, "Follow-up", &[first.id.clone()])?;
//!     store.add_message(&home.id, &forked.id, MessageRole::Assistant, "forked reply")?;
//!     store.set_default_home(&home.id)?;
//!     let summary = store.export_home(&home.id, "work.fovea.json")?;
//!     println!("exported {} lines", summary.lines);
//!     Ok(())
//! }
//! ```

#![forbid(unsafe_code)]

mod bundle;
mod error;
mod execution;
mod horizon;
mod model;
mod queue;
mod store;

pub use bundle::{BUNDLE_FORMAT, BUNDLE_FORMAT_VERSION, MAX_BUNDLE_BYTES, sha256_hex};
pub use error::StoreError;
pub use execution::RunHistoryPage;
pub use model::{
    AgentProfile, AgentSession, AttentionHorizon, ConversationScope, Home, Line, MergeRecord,
    Message, MessageRole, MessageSearchHit, Project, ProjectReference, QueuedPromptRecord,
    RunRecord, RunStatus,
};
pub use queue::{QueuedConfigValue, QueuedPromptRequest};
pub use store::{CREDENTIALS_FILE_NAME, ExportSummary, ImportSummary, MessageHistoryPage, Store};
