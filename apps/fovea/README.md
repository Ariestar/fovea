# fovea · NSH + TSX 原生前端

这是 Fovea 的原生客户端：TSX 由 NSH（QuickJS + Rust 引擎）执行，视图使用 NSH 原生 `View` / `Text` / `Input` / `Canvas`、官方 `nsh-ui` 完整样式控件层，以及 `nsh/base` 的原生编辑器、终端、Diff 与标题栏等专用基础组件，不是 React DOM 或 HTML 页面。桌面与手机共用状态与交互，只按窗口宽度切换布局。

## 工具链

需要：

- [NSH](https://nsh.dev/) 0.12.x
- Rust stable 工具链（原生宿主与 `fovead` 构建）
- Bun（协议与后台集成测试）
- 可选：pnpm（根目录任务脚本）

仓库根目录提供统一任务脚本（无依赖）：`bun run dev` 会先构建 `fovead` 再执行 `nsh run apps/fovea`，另有 `check`、`test`、`build`；也可用 `pnpm` 运行同名脚本。直接运行 `nsh run apps/fovea` 前需确保 `target/debug/fovead.exe` 已构建并可由 PATH 找到（仓库外的 Scoop `fovead` shim 默认指向该路径）。

```sh
nsh run apps/fovea          # 唯一的正式启动方式，原生宿主窗口（Windows: Win32）
nsh check apps/fovea        # 类型检查
nsh build apps/fovea        # QuickJS 字节码构建
nsh test apps/fovea         # 无头原生 UI / 模型 / 客户端测试
bun test apps/fovea/src/bridge.test.ts
```

手机目标按 NSH 方式运行：`nsh run apps/fovea --target ios` 或 `--target android`（需要对应 SDK）。本项目没有 npm/pip 运行时依赖；桥接层直接使用 NSH `WebSocket`。

## 连接后台

先启动一个 `fovead`，例如在仓库根目录：

```sh
cargo build --locked -p fovead
cargo run --locked -p fovead -- path/to/fovead.json
```

再运行 `nsh run apps/fovea`。桌面端启动时会自动拉起 app-owned 的 `fovead --local`（需 `fovead` 在 PATH 中，开发环境可用 `scoop shim add fovead <repo>/target/debug/fovead.exe`），通过私有 stdout 管道接收一次性握手并自动连接，无需手动启动 daemon 或输入令牌；数据保存在每一用户目录（Windows `%LOCALAPPDATA%\Fovea\daemon`）。若本机无法自动启动，应用保持离线，可点击右上角「Connect」或设置中的 Connection 连接远程/SSH 转发的 daemon。自动启动的令牌只在内存中生成并通过管道传给应用，不写入磁盘、日志或环境变量；启动流程不经过任何包装脚本。

## 后台运行与显式退出

默认 app-owned 本地模式下，关闭窗口不会结束任务：窗口隐藏到系统托盘，应用与 `fovead --local` 继续运行，正在执行的 Run 与终端不受影响。点击托盘图标或菜单「显示 Fovea」、再次启动应用（`singleInstance` 的 `reopen`），或由系统重新激活，都会显示并聚焦原来的窗口。

显式退出路径：托盘菜单「退出 Fovea（停止本机守护进程）」或系统 Quit（`Cmd+Q` / `Ctrl+Q`，经 `quitRequest`）会先停止 app-owned daemon（`ChildProcess.kill()` 并最多等待 750ms 退出）再退出应用；系统注销/关机触发的 `quit` 事件也会停止该 daemon。显式退出会中断正在运行的 Run；需要任务继续时请隐藏窗口而不是退出。

本地模式启动持久 daemon，凭据保存在 Windows Credential Manager，经私有 stdout 管道进入内存；应用重启或异常退出后后台任务继续并可恢复连接。窗口关闭隐藏到托盘，显式退出不再停止 daemon。决策记录见 [ADR-local-daemon-lifecycle](../../docs/ADR-local-daemon-lifecycle.md)。 工作区、事务和协议边界见 [ADR-execution-ownership](../../docs/ADR-execution-ownership.md)。

`fovead.json` 使用绝对路径数据目录和至少 32 字节随机令牌；Agent 配置见 [fovea-acp](../crates/fovea-acp/README.md)。Agent 使用 daemon 用户的系统权限运行，不是沙箱。

## 能力与网络边界

`nsh.json` 只保留必要能力：`clipboard`（复制消息/证据）、`notifications`、仅限 `fovead` 的 `process.execute`、受限的 `network.http` 规则，以及 NSH 托盘与退出生命周期所需的 `application`；未授予 `fs`、`windows` 或 `process.env`/`process.exit`。`singleInstance` 仅用于二次启动唤回已有隐藏窗口。`process` 环境变量能力已移除。客户端不读取 `FOVEA_LOCAL_*` 或任何隐藏注入的令牌，连接入口只有连接面板，令牌只保存在当前进程内存。

WebSocket 握手是 HTTP GET，因此网络规则只放行 `GET /ws`：

- 回环地址 `127.0.0.1`、`localhost`、`::1` 的 `http`（即 `ws`），用于本机 `fovead` 或 `fovea-connect ssh --local-port` 的本地转发端口（端口可变，故不固定端口）。
- 任意主机的 `https`（即 `wss`），用于用户显式输入的远程 daemon（Tailscale Serve 或 TLS 反向代理）。这条宽主机规则是有意保留的远程连接面；`src/bridge.ts` 在创建 socket 前拒绝远程明文 `ws`、URL 中的凭据、查询串与片段，并限定路径为 `/ws`，其余方法/协议均未放行。

## 已接通的真实能力

- 支持空白对话、重命名、从消息分叉和合流。
- 在 Composer 或设置中打开本地文件夹，或通过 HTTPS 仓库地址 Clone 到所选父目录。认证交给系统 Git。
- Composer 工具条只保留一个统一的 Agent/模型选择器。点击 Agent 或模型打开同一面板：左栏是并列的「星标」子页面与各 Agent 页面，右栏只列当前页的模型；点 Agent 只预览其模型，点某个模型才原子地提交 Agent 与模型，Agent 页不再混入其他 Agent 的星标项。Effort/Reasoning 等 Agent 声明的非模型配置不再折叠进模型面板，而是作为底部独立控件与访问模式并排展示。访问模式直接列出来自 Agent 的原生模式（含 Default、Accept edits、Plan 等）；Fovea 不维护自己的权限模式，只转交权限请求。星标按工作区保存。首次展开通过 `agents.models` 初始化已配置的 Agent 查询目录，不发送消息；ACP 可能创建空会话，Codex 直接分页调用 `model/list`。同一个可执行文件与参数在每个工作区只配置一次，并发发现会收敛到同一 Agent。设置 → 工作区与 Agent → Agent 设置新对话的默认 Agent；编辑具体 Agent 设置默认模型。
- ACP Agent 会话：流式回复、折叠的流式思考（`agent_thought_chunk`）、工具调用、Plan、权限请求/决策、Agent 原生访问模式切换、取消；Fovea 只上报权限请求，不再持有或发送权限模式；多个 Agent 会话独立运行。权限请求携带工具 kind、命令/参数详情、文件位置与统一 Diff 预览。模型选择按 Agent 声明使用 ACP `session/set_config_option` 或 `session/set_model`，`config` / `available_commands_update` 声明按工作区、对话、Agent 与执行范围持久化并在重启后恢复，`commands` 事件把斜杠命令送到输入区；`available_commands_update` 声明的斜杠命令在输入 `/` 时按前缀过滤并可点击填入；`configOptions` 中的非模型 select 项（如 Reasoning）与 ACP `modes` 会话模式显示为输入区选择器，按对话持久化并在 prompt 前通过 `session/set_config_option` / `session/set_mode` 应用。
- Composer 底部默认显示 Project 与 Branch。可写任务共享当前 checkout 时，runtime 在 Agent 启动前为第二个独立任务创建语义命名的 Worktree 并提高作用域代际；同一任务更换 Agent 继续使用自己的目录，显式共享仍有活跃任务的 linked worktree 会被拒绝。Worktree 仅在真正隔离后显示，允许查看并返回 Main checkout。
- Attention 展示权限、指令与按对话归并的真实运行成果。启动时读取工作区最近 128 条已完成且有回复的运行摘要，并结合本地已加载历史；每区默认展示 3 项，稍后和已阅按版本保存。
- 每个 Dock 窗格可独立固定或跟随，选择按布局保存。Evidence 展示聚焦消息对应的工具详情与运行结束时冻结的已跟踪文件 Diff。缺少基线、超出大小限制和未跟踪文件不生成可回放证据，不能将缺失视为无修改。
- ACP 会话与 Run 历史：命令面板可确认重置当前 Agent 会话 id（保留对话记录，下一条消息启动新会话）；按 `(conversation, agent, cwd)` 持久化 ACP session id，新进程启动时支持 `session/load` 恢复；Run 的正文、工具调用、Plan、状态与错误落库并在转写中恢复。主对话保留轨道节点，Agent 图标位于执行摘要的折叠位置：默认显示图标，悬停或键盘聚焦时变为方向箭头，点击展开或收起过程。Plan 与工具调用作为同一条正文轨道的较淡子层展开，子层从运行节点分出并汇入回答节点，使用更细的线条与更小的节点；仍在上运行时子层线以竖向虚线继续向下；已结束且有回答节点时直接汇入回答节点，没有后续节点时才以 Git 原点收束。工具详情在原步骤下展开。历史 Plan 与工具调用默认折叠，摘要显示进度、调用次数及失败项；窗口重新加载可发现活动 Run 并通过 `resume` 重挂载；daemon 重启会把未结束 Run 标记为中断。
- 对话拓扑、Markdown 阅读、快速分叉、右键分叉菜单、证据查看与复制；焦点在消息上或全局 `Shift+F10` 均可打开消息操作菜单（含复制消息、分叉与 Park）。
- 右栏 Workspace 是可持久化的递归 Dock：`Overview` / `Files` / `Git` / `Terminal` / `Preview` 面板可在任意水平或垂直方向递归拆分，标签支持拖拽跨窗格移动、拖入窗格边缘水平/垂直拆分、同窗格排序、关闭、添加与全窗口最大化；非焦点窗格自动 dim；对话始终是不可关闭的锚点，伴随面板切换保留上一上下文，关闭可返回；布局是用户可保存/切换/删除的文档（默认布局 + 自定义布局），窄窗格拒绝横向硬拆，支持一键重置为单窗格；默认 Evidence，只展示当前工作区的 Changes 与 PR checks；待处理决策只在页面级 Attention Gate 出现，不再在侧栏或 Overview 复制；文件编辑器只在需要时打开。文件目录浏览、全工作区路径搜索与文本内容搜索、代码查看与编辑保存（`Editor`）、新建空文件、安全重命名与两步确认删除；Git 工作区状态、逐文件与全量 Diff（`DiffView`）、逐文件及全部暂存/取消暂存、commit、非强制 push、提交历史与 commit patch、本地分支切换（脏工作树或运行中 Agent 会拒绝）；数据来自当前对话绑定的 worktree / project（回退 Agent 默认项目）。路径限定在工作区内；文件读取与写入上限 512 KiB、Diff 512 KiB 截断；保存为原子替换并校验打开时的版本，文件被外部改动时拒绝覆盖；未跟踪文件也能查看新增内容 Diff。
- 桌面工作区可以上下分屏。宽度足够时，可临时加宽工作区，再恢复拖拽设定的宽度。文件树在没有文档时占满窗格，打开文件后可从路径栏收起或恢复。点击工作区分支名进入 Git，选中文件后先查看差异和批注，再提交。文件标签支持固定、拖动、前进与后退。编辑器和 Git 批注可一起追加到当前草稿。
- 用 Control 加反引号切换终端面板。收起面板保留终端。双击或 `F2` 重命名，拖动或 `Alt+←/→` 排序。关闭运行中的终端需要确认。
- `Terminal`：通过 `portable-pty` 在对话绑定的工作目录启动原生 Shell，输出由 `nsh/base` 的 `Terminal` 仿真渲染；输入在客户端按终端 FIFO 合批串行发送，尺寸同步；终端由 daemon 保留有界输出缓冲，断线重连后 `terminal.attach` 重放快照并继续推流，显式关闭或进程退出才结束。
- 左栏支持项目、最近、思路树三种视图。搜索项可跳到对应消息；Ctrl+K 同时搜索命令、文件、项目、Agent 和消息。
- 左栏集中展示待处理事项与权限请求。指令详情在左栏内打开，Esc 返回列表，不替换对话或切换右栏。
- 失败/断线提示支持一键重试上一条消息，通知设置提供测试通知。
- 基于 `nsh-ui` 的 `ResizablePanelGroup`/`ResizablePanel` 可拖拽并持久化侧栏、右栏与文件树高度；统一控件层使用官方 `nsh-ui` 的 `Button`、`Tooltip`、`Select`、`Switch`、`Checkbox`、`Input`、`Textarea`、`Tabs`、`Command`、`Popover`、`DropdownMenu`、`Accordion`、`Tree` 与 `ResizablePanelGroup`，`nsh/base` 只保留编辑器、Diff、终端、TextView 与 TitleBar 等专用原生组件；完整矢量图标集与扩展设计 token 同步到 nsh-ui；空会话与空终端使用统一空状态卡片。
- 全屏设置页：Appearance（含对话宽度与按模式配色）、Conversation、Notifications、Keyboard shortcuts、Workspace & Agents（项目/Agent 配置、项目目录检查、可执行文件 `--version` 检查、PATH 上 ACP adapter 自动发现、会话声明的模型展示）、Connection（含本机 daemon 自动启动状态与诊断）、Storage & data、About。
- Park / Parked、Contemplate、原生系统菜单、命令面板（含按标题/ID 跳转分支、复制当前分支 Markdown 记录、重置 Agent 会话与留下"回来先看"交接备注，备注在分支对话上方显示并可清除）。
- 全局快捷键：`F6` / `Shift+F6` 在可见工作区之间切换、`Mod+K` 命令面板、`Mod+P` 按路径快速打开工作区文件、`P` Park、`T` Contemplate、`F` Spotlight、`?` / `Ctrl+/` 快捷键说明、`Esc` 关闭（输入时不抢焦点）。
- Git 按面板实际宽度布局。Changes 列表独立滚动，文件名优先显示，悬停可查看完整路径。内容区达到 800 pt 且有变更和 Diff 时，两者并排显示。部分 Stage 的文件在 All 下同时提供 Stage 和 Unstage。
- 对话正文使用多轨分支图：直接分支挂在选取的最后一条已加载消息下，后代按父子关系展开。仅有实际 Merge 记录时绘制回流线；若来源节点不在当前图中，只显示 Merge 节点。轨道按可见关系复用。分支标题打开子会话，标题旁的箭头在原位按页读取执行记录。每条有消息来源的分支在原消息上独立显示一个小标记，不额外占行。点击只展开这条分支。可见分支显示活动 Run，历史 Run 按需展开。计划、工具、待决权限、可用的 Run Diff 和结果各自占用轨道节点。顺序基于 Run 快照的语义分组，不代表精确事件时间线；没有分支标识的全局指令不归入任意分支。
- Sidebar 直接呈现递归分支树：父子连线、折叠时的后代数量、运行/错误状态、Snooze 和双击内联重命名；不再使用独立 Worktree 页面。搜索结果保留父级标题，跳转会展开目标路径。新对话通过空白会话创建，不弹出命名表单。
- Spotlight：聚焦当前对话，淡化侧栏次要操作、后台活动、工作区和较早的对话。需要处理的决策保持可见，输入框内按 `F` 不触发。
- 断线自动重连：非预期断线按有界退避重连，重连后只对活动 run 发送 `resume { id, after }` 续传，不重发 prompt，并重新附着仍存活的终端；凭据只保留内存。

## 代码结构

- `App.tsx` — 加载本机偏好并挂载客户端；没有隐藏连接通道。
- `src/ui/` — 原生界面；`Shell` 负责外壳与页面状态，`PageDialog` 承载全页表面，`Conversation`、`Composer`、`Attention`、`RightPanel`、`SettingsPage`、`WorkspacePanel` 等按职责组织。
- `src/connection.ts` — 连接生命周期、内存凭据、有界重连与 run 游标/续传。
- `src/store.ts` — 与视图对接的应用门面，组合对话、执行和偏好状态。
- `src/runtime/workspace.ts` — 工作区文件、文档冲突、索引与 Git 的独立所有者；
- `src/runtime/terminal.ts` — PTY 会话、输入合批与断线重连；`runs.ts`、`prompt-queue.ts`、`capabilities.ts` 管理执行实例、冻结目标队列与范围能力。
- `src/local-daemon.ts` — app-owned `fovead --local` 启动、内存握手与幂等停止（不落盘/不入环境）。
- `src/desktop-lifecycle.ts` — NSH 桌面生命周期：托盘、窗口隐藏/恢复、显式退出与 `reopen`。
- `src/client.ts` — RPC 关联、run 事件路由、权限决策、超时与关闭。
- `src/model.ts` — 纯数据映射与派生。
- `src/protocol.ts` / `src/transport.ts` — 线协议类型与传输抽象。
- `src/bridge.ts` — NSH WebSocket 传输实现；严格校验、认证、`seq`/缺口/显式 `resume`。
- `src/theme.ts` / `src/ui/motion.ts` / `src/ui/Morph.tsx` — 语义设计令牌、统一动效封装与全局共享元素 morph（设置、全页弹层、指令详情、分叉上下文）；`PageDialog` 与来源控件通过同一共享边界完成进入与返回。
- `src/persistence.ts` — NSH Storage 本机偏好（草稿、Parked、阅读位置、外观、会话选项与"回来先看"备注；不含 token，连接地址也不会持久化）。
- `src/testing/` — 仅测试使用的 transport 与测试入口。

## Agent 接入与系统级资源

- Codex 使用本机 `codex app-server`，通过标准输入输出创建或恢复线程，处理增量回复、工具、模型、审批和中断。仅对该命令启用 App Server。旧的自定义 ACP 配置不会自动更改。
- Claude Code 通过本机 `claude-agent-acp` 运行。适配器调用 Claude Agent SDK。Fovea 不安装第二份 SDK，命令范围以适配器的会话声明为准。
- OpenCode 使用本机 v2 API 读取命令、模型、模式、MCP 和技能目录。执行会话使用 `opencode acp`。目录以用户主目录为范围。项目会话声明优先。
- 其他 ACP 程序从 PATH 发现。维护者可用 `bun scripts/sync-acp-registry.ts` 更新本地命令清单，检查可执行文件名和参数的变化后再纳入版本控制。应用启动时不下载、不安装、不执行注册表中的发布包。
- 设置中的资源清单仅用于查看。它展示用户配置中的服务名和技能目录名，不能证明服务已启动。客户端不接收配置中的请求头、令牌或命令行。项目配置、信任决策和技能加载交给各 Agent。Fovea 不会将项目 MCP 命令转为受信任的客户端配置，也不把技能清单拼入用户首条消息。

## 测试边界

无头 UI 测试使用进程内 `fake-transport` 验证真实 NSH 视图、状态与交互（`App.test.tsx` 经 `src/testing/app-entry.tsx` 挂载真实界面，不创建 socket；`Lifecycle.test.tsx` 验证窗口隐藏/恢复、显式退出与 daemon 停止，`src/desktop-lifecycle.test.ts` 与 `src/local-daemon.test.ts` 覆盖策略和幂等停止）；`src/bridge.test.ts` 使用进程内假 WebSocket 服务端验证握手与校验；`tests/daemon.test.ts` 启动真实 `fovead` 二进制并通过 Bun WebSocket 客户端通信；ACP 行为由 Rust 侧 mock ACP 进程验证，不是真实外部 Agent。真实外部 Agent（OpenCode/Codex/Claude 等）与真机移动端仍需单独集成验收。CI 覆盖 Rust、客户端（NSH 类型检查/构建/测试）、跨端协议与 Windows 原生测试；本机复现命令见 [AGENTS.md](../../AGENTS.md)。

## 当前已知边界

- 分支可从顶栏标题重命名；尚无删除/归档分支的接口（Snoozed 为客户端持久化的延迟状态）。
- 模型优先通过 ACP `session/set_config_option` 的模型选择项应用；非模型 select 配置项与 `modes` 同样只对 Agent 明确声明的选项生效，未声明时保持 Agent 默认并在界面说明。未声明 `loadSession` 的 Agent 在 daemon 重启、会话驱逐或“重置 Agent 会话”后会新建 ACP Session（Fovea 消息历史仍在，Agent 上下文不保证恢复）。
- daemon 重启会结束进行中的 Agent 进程；已落库的 Run 会标记为 interrupted，支持 `session/load` 的 Agent 在下一次发送时恢复 ACP 会话。
- 隐藏窗口依赖 NSH 系统托盘：Linux GNOME 需要 AppIndicator 扩展才能看到托盘图标；打包后的 Windows/Linux/macOS 应用通过 `singleInstance` + `Application.on("reopen")` 再次启动唤回隐藏窗口，`nsh run` 开发宿主不启用 `singleInstance`。显式退出会停止 app-owned daemon 并中断运行中的 Run，不支持跨应用重启重连；崩溃或强制结束进程不在显式退出保证内。
- Git 面板只用于查看 Changes、Diff、历史、PR 状态和提交审阅反馈，不提供 Stage、Commit、Push 或创建 PR 的表单。
- 工作区文件读取/写入上限 512 KiB、Diff 512 KiB 截断；内容搜索跳过依赖/构建目录、二进制与超过 256 KiB 的文件，结果上限 50 条并可截断。
- Worktree 删除会先关闭占用它的对话 Agent 会话；Linux/macOS 上终端与项目目录行为尚未真机验证。
- `fovea-connect` 的 SSH/Tailscale 能力仍是独立工具，客户端多环境连接管理还在重构中；浏览器预览限本机服务，用量统计尚未接入。系统级 MCP/Skills 已按 Agent 原生配置发现（见下节），但真实外部 Agent 会话中的实际加载仍待单独集成验收。
