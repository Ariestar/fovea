# fovea-store

Fovea 的本地存储闭环库：Home 协调、无项目创作线与消息、事务性分行（携带选中上下文与来源关系）、手动合流记录（MergeRecord）、离线 Home 迁移。纯库，无网络、无前端、无执行环境，不调用任何模型。

## 数据布局

```text
<data_root>/
  catalog.json                     # Home 列表 + 默认 Home（version 1）
  homes/<home_id>/
    home.db                        # 每个 Home 独立的 SQLite 数据库（rusqlite bundled，schema user_version 4）
    credentials.json               # 预留给本地凭据；库不创建、不读取、不迁移
```

- 首次 `Store::open(path)` 自动创建一个默认 Home（名称为 `Home`）。
- Home / Line / Message / MergeRecord 均使用稳定字符串 ID：`home_` / `line_` / `msg_` / `merge_` + UUIDv4。
- 所有记录类型均可 serde 序列化；时间戳为 UTC RFC 3339（毫秒）。
- 所有数据访问都显式传 `home_id`；每个 Home 一个数据库文件，跨 Home 访问返回 not found。
- 消息在行内 `seq` 从 1 连续递增。
- 每个 Home 数据库使用 `PRAGMA user_version` 记录 schema 版本：新库直接创建为版本 4；旧库按顺序事务迁移（v1 增加 `merges`，v2 增加执行配置表，v3 增加工作区绑定版本与 `run_chunks` 增量表），不修改既有行与消息；未知的新版本返回 `CorruptHome`，不自动改写。

## 创作线与分行

`Line` 字段：

```rust
pub struct Line {
    pub id: String,
    pub title: String,
    pub parent_line_id: Option<String>,       // 来源创作线；根线为 None
    pub selected_message_ids: Vec<String>,    // 选中的上下文消息 ID（有序、无重复）
    pub created_at: String,
}
```

- `create_line(home_id, title)`：创建根创作线（`parent_line_id = None`、上下文为空）。
- `fork_line(home_id, parent_line_id, title, selected_message_ids)`：在一个 SQLite 事务内校验并创建新创作线：
  - 父线必须存在于同一 Home；
  - 每个选中上下文消息必须存在且属于父线；不允许重复或非法 ID；
  - 新线记录 `parent_line_id` 与选中上下文快照，失败则什么都不写。
- 分行后是完整独立的创作线：`add_message` / `list_messages` 直接作用于新线，不影响父线；父线的新消息也不会进入新线。可以对分行再次 `fork_line`。

## 手动合流（MergeRecord）

`MergeRecord` 字段：

```rust
pub struct MergeRecord {
    pub id: String,                 // merge_ + UUIDv4
    pub source_line_id: String,     // 来源线（通常为子分支）
    pub target_line_id: String,     // 采纳目标线（通常为父分支）
    pub summary: String,            // 非空，最多 2000 字符
    pub message_ids: Vec<String>,   // 选中的来源线消息 ID（有序、无重复，可为空）
    pub created_at: String,
}
```

- `merge_line(home_id, source_line_id, target_line_id, summary, selected_message_ids)` 在单个 SQLite 事务内校验并写入一条记录：
  - 两条创作线必须都存在且属于该 Home（跨 Home 返回 `LineNotFound`）；拒绝 `source == target` 自合流；
  - `summary` 非空且有界（2000 字符）；
  - `message_ids` 允许为空（仅记录摘要），否则每个 ID 必须格式合法、无重复且属于 source 线（不存在返回 `MessageNotFound`，属于其他线返回 `InvalidInput`）；
  - 只追加 `merges` 行：不修改 source/target，不改写、不搬移、不删除任何消息或创作线；失败不写任何内容；
  - source 与 target 的父子关系不设限（可反向、可任意两线）；同一 source 可多次合入，每次生成独立的 `merge_` UUID 记录。
- `list_merges(home_id, conversation_id)`：不传 `conversation_id` 返回该 Home 全部记录；传入时返回该创作线作为 source 或 target 参与的全部记录，均按创建顺序；不存在的 ID 返回空列表。Home 之间严格隔离。
- schema 版本 2 曾新增 `merges` 表（`source_line_id` / `target_line_id` 外键引用 `lines`，`CHECK (source_line_id <> target_line_id)`）与 `idx_merges_source` / `idx_merges_target` 索引；版本 1 的 Home 库在 `Store::open` / 打开连接时自动迁移到 2，既有数据无损。
- 不提供删除、更新或自动改写消息的方法；合流记录只是手动采纳结论的持久化凭据。

## 离线迁移

`Store::export_home(home_id, out_path)` 输出单文件 JSON bundle：

```json
{
  "format": "fovea.home.bundle",
  "format_version": 3,
  "exported_at": "...",
  "checksum": { "algorithm": "sha256", "digest": "<64 hex>" },
  "payload": { "home": {}, "lines": [], "messages": [], "merges": [], "projects": [], "agents": [], "scopes": [], "runs": [] }
}
```

`lines` 中保留 `parent_line_id` / `selected_message_ids`，`messages` 保留全部行内消息，`merges` 保留全部手动合流记录（含 `message_ids` 数组）。校验和按 `payload` 的紧凑 JSON 字段顺序（`home, lines, messages, merges, projects, agents, scopes, runs`）计算；导出前同样校验合流记录，被篡改的库会以 `CorruptHome` 拒绝导出且不留下输出文件。

`Store::import_home(data_root, bundle_path)` 是关联函数（不要求先 `open`）：

- 先完整解析并校验：JSON 结构、format / format_version、SHA-256 校验和、ID 格式、消息归属与连续 `seq`、分行父线存在且无环、选中上下文属于父线、合流记录 ID 唯一且 source/target 存在且不同、`message_ids` 属于 source 线、无重复 ID 等；校验阶段不触碰目标目录。
- 当前版本（`format_version = 3`）严格拒绝未知字段；旧版 `format_version = 1/2` bundle（payload 仅 `home / lines / messages`，校验和按旧字段顺序计算）仍可导入，`merges` 为空；version 1 若夹带 `merges` 字段会被拒绝，不静默丢弃数据；未知/更新版本返回 `IncompatibleBundle`。
- 目标已有同 ID Home 或同名目录 → `HomeConflict`，不覆盖、不修改目标。
- 先在 `<data_root>/.home-*.tmp/` 建库并校验（外键延迟到提交检查，行顺序无关），再原子改名为 `homes/<home_id>`，最后原子写 `catalog.json`；若最后一步失败则回滚已发布的 Home 目录并清理空目录。
- 导入到空数据目录时，导入的 Home 成为默认 Home；已初始化的数据目录保留原默认 Home，只追加导入的 Home。
- 不修改、不删除源 bundle 与源数据目录。
- 不复制凭据或 Home 目录下其他文件：只迁移数据库逻辑内容（`homes/<home_id>/credentials.json` 永不进入 bundle，也永远不会被导入创建）。
- 上限：单个 bundle 64 MiB；导出拒绝覆盖已存在的输出文件。

### 边界（不是在线迁移）

- 仅支持手动、离线、一次性导出/导入；**不**做在线迁移、增量同步、双向合并、冲突合并、热切换或后台复制。
- `MergeRecord` 只持久化手动合流记录；**不**自动合并、改写或删除创作线与消息。
- 不加密 bundle；SHA-256 只用于发现损坏/不一致，不做签名或来源认证。
- 导入按单 Home 整体进行；同一 bundle 不能重复导入同一数据目录（即为冲突）。

## 用法

```rust
use fovea_store::{MessageRole, Store};

fn main() -> Result<(), fovea_store::StoreError> {
    let mut store = Store::open("fovea-data")?;
    let home = store.default_home()?;

    let line = store.create_line(&home.id, "无项目想法")?;
    let m1 = store.add_message(&home.id, &line.id, MessageRole::User, "先记录一下")?;
    let _ = store.add_message(&home.id, &line.id, MessageRole::Assistant, "已记录")?;

    // 从父线带选中上下文中分出一条可独立收发消息的新线
    let forked = store.fork_line(&home.id, &line.id, "另一条思路", &[m1.id.clone()])?;
    let fork_msg = store.add_message(&home.id, &forked.id, MessageRole::User, "从新方向继续")?;
    assert_eq!(fork_msg.seq, 1);
    assert_eq!(store.get_line(&home.id, &forked.id)?.parent_line_id.as_deref(), Some(line.id.as_str()));

    // 手动把子分支结论合入父线（只追加记录，不改写任何消息）
    let merged = store.merge_line(&home.id, &forked.id, &line.id, "采纳新方向结论", std::slice::from_ref(&fork_msg.id))?;
    assert_eq!(store.list_merges(&home.id, Some(&line.id))?, vec![merged]);

    let work = store.create_home("Work")?;
    store.set_default_home(&work.id)?;

    let summary = store.export_home(&home.id, "home-export.fovea.json")?;
    println!("exported {} messages and {} merges to {}", summary.messages, summary.merges, summary.path.display());

    let imported = Store::import_home("another-data-dir", &summary.path)?;
    println!("imported home {} (default now {})", imported.home.id, imported.default_home_id);
    Ok(())
}
```

## 测试

在仓库根的 workspace 中：

```sh
cargo test -p fovea-store
cargo clippy -p fovea-store --all-targets -- -D warnings
cargo fmt -p fovea-store --check
```
