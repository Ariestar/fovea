//! Fovea 本地存储闭环（`fovea-store`）。
//!
//! 这一层只负责本地持久化与离线迁移，不涉及网络、执行环境或前端：
//!
//! - 一个数据目录（`Store::open(path)`）下有一个 `catalog.json` 和多个 Home，每个 Home
//!   一个独立 SQLite 数据库（`homes/<home_id>/home.db`）。首次打开自动创建一个默认 Home。
//! - 所有创作线、消息都必须显式传入 `home_id`，不同 Home 的数据物理隔离。
//! - 创作线不绑定项目；消息按行内连续 `seq` 排序。
//! - `fork_line` 事务性地从父创作线分出一条可独立收发消息的新创作线，携带选中的上下文
//!   消息 ID（必须属于父创作线）和来源关系（`parent_line_id`）。
//! - `merge_line` 事务性地记录一次手动合流：把子线选中的结论采纳回目标线，生成不可变的
//!   `MergeRecord`。合流只写记录，不改动、不删除任何创作线或消息；`list_merges` 可按创作线
//!   查询参与 source 或 target 的记录。
//! - 每个 Home 的 SQLite schema 使用 `PRAGMA user_version` 管理：新库直接建为版本 4，打开
//!   旧版本时自动事务迁移（v1 → v2 增加 `merges`，v2 → v3 增加项目、Agent 配置、对话范围、
//!   ACP 会话与 Run 历史表，v3 → v4 增加工作区绑定版本与 Run 增量表，v4 → v5 增加持久化提示队列，不改动既有数据）。
//! - 迁移是**离线**的单文件导出/导入：导出为带 SHA-256 校验的 JSON bundle（格式版本 3，
//!   包含执行配置、范围与 Run 历史），导入仍兼容旧版 version 1/2 bundle，先完整校验再落盘，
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
mod model;
mod queue;
mod store;

pub use bundle::{BUNDLE_FORMAT, BUNDLE_FORMAT_VERSION, MAX_BUNDLE_BYTES, sha256_hex};
pub use error::StoreError;
pub use execution::RunHistoryPage;
pub use model::{
    AgentProfile, AgentSession, ConversationScope, Home, Line, MergeRecord, Message, MessageRole,
    MessageSearchHit, Project, QueuedPromptRecord, RunRecord, RunStatus,
};
pub use queue::{QueuedConfigValue, QueuedPromptRequest};
pub use store::{CREDENTIALS_FILE_NAME, ExportSummary, ImportSummary, MessageHistoryPage, Store};
