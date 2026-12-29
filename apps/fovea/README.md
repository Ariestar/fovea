# fovea · NSH + TSX 原生前端（第一版）

这是 fovea 的真实原生界面：TSX 由 NSH 的 QuickJS 运行时执行，视图是原生 View/Text/Input，不是 React DOM，也不是 HTML 页面。手机与桌面共用同一套会话状态与交互，只按窗口宽度换布局。

## 运行

需要：

- `nsh` 0.11.x（本机已有 0.11.1）与 Rust 工具链（仅为原生宿主构建需要）
- 一个正在运行的 `fovead`，它监听本机受保护的 WebSocket，并打印形如
  `Fovea listening on ws://127.0.0.1:47831/ws` 的地址
- `fovead` 配置中的访问令牌（至少 32 字节）

在仓库根目录：

```sh
nsh check apps/fovea        # 类型检查（真实 App.tsx，经 src/bridge.ts 边界）
nsh test apps/fovea         # 无头测试：模型、客户端、完整 UI 流程
nsh build apps/fovea        # 打包为 QuickJS 字节码
nsh run apps/fovea          # 桌面窗口（Windows: Win32 host）
bun tools/desktop.ts <配置文件路径>  # 本机开发，自动连接已运行的 fovead
```

手机目标按 NSH 的方式运行，例如 `nsh run apps/fovea --target ios` 或
`--target android`（需要相应 SDK；界面本身已按 390×844 的手机视口测试）。

本项目没有 npm/pip 依赖；唯一工具链是 `nsh`。桥接层直接使用 NSH 的
`WebSocket`，不经过 Bun 或 Node。

## 首次连接

直接运行 NSH 时，离线输入会存入本机暂存。点右上角「连接」打开连接面板。

使用 `tools/desktop.ts` 时，仅向本地开发宿主传入端口和令牌，地址固定为 `127.0.0.1`，不会把令牌发给上次选择的远端。只在可信源码、可信开发环境中使用。启动器不负责停止后台，关闭窗口不会终止运行中的任务。

- 地址：`ws://127.0.0.1:47831/ws`（`fovead` 打印的那个）
- 令牌：只保存在本次会话的内存里，**不写入磁盘**；断开或退出后需重新输入

成功后会加载 `homes.list`，选默认 Home（或上次使用的 Home），随后是
`agents.list`、`conversations.list`、`messages.list`。

## 数据与交互边界

界面只使用 fovead 的真实协议，没有假数据或临时兼容层：

| 用途 | 请求 |
| --- | --- |
| Home 列表 / 新建 | `homes.list` / `homes.create` |
| Agent 列表 | `agents.list { homeId }` |
| 分支列表 / 新建 / 分叉 | `conversations.list { homeId }` / `conversations.create { homeId, title, parentId?, messageIds? }` |
| 消息 | `messages.list { homeId, conversationId }`、`messages.add { … }` |
| 让 agent 回复 | `prompt { id, homeId, conversationId, agentId, text }` |
| 取消 | `cancel { id }`（同一个 prompt id） |

要点：

- **自由输入不需要仓库。** Home 是隔离单元，不是 Git 仓库；空白分支可直接写字。
- **首次使用默认仅记录。** 选择 agent 时消息由服务端保存并执行；选「仅记录，不执行」时
  走 `messages.add`，只有文字，不会有回复。
- **快速分支。** 顶栏分叉按钮开启空白子分支，第一句话决定标题。原分支草稿保留，返回上级后可继续编辑。
- **分叉保留来源。** 分叉时记录 `parent_line_id` 与选中的消息 id；新分支不复制
  整段历史，来源原文在右侧「来源上下文」只读展示。选中 id 之外的会话内容不会
  被展示，也不会被伪装成 agent 已知的上下文。
- **返回恢复。** 每条分支记住阅读位置（`List.measureScrollPosition`）与离开时
  的消息数；回来时在离开处显示标记，淡化旧内容，只提示期间新增的条数。
- **安静。** 流式输出就地出现；错误、取消、断线只作为本机运行状态行展示，
  不弹窗、不抢焦点。`取消` 发送 `{ type: "cancel", id }`，随后安静显示「已取消」。
- **令牌不落盘。** 本机持久化（NSH `Storage`）只保存地址、草稿、暂存、阅读位置
  和外观，不保存 token。

## 布局

- 桌面：左侧「找回工作」栏按需可收起；中间对话；右侧「上下文与证据」默认关闭，
  按需打开。右侧只展示真实存在的东西：会话元信息、来源上下文、运行状态、本机
  运行记录；没有伪造的 diff、测试或证据。
- 手机：单栏聚焦。侧栏与证据变为从边缘滑出的面板，输入框随安全区与软键盘上移。

## 沉思与暂存

- 沉思是纯本机的自由书写，不发送、不执行；每条可以「暂存」或「放到输入框」，
  是否执行始终由人明确决定。
- 暂存持久化在本机（最多 100 条），可放回输入框或删除；离线输入直接进入暂存。

## 代码结构

- `App.tsx` — 入口；异步读取本机偏好后挂载
- `src/ui/` — Root、Shell、Sidebar、Topbar、Conversation、RightPanel、dialogs、atoms
- `src/store.ts` — 所有界面状态与动作（信号），不直接碰 WebSocket
- `src/client.ts` — RPC 关联、prompt 事件路由、超时与关闭
- `src/model.ts` — 纯函数：Line 映射、分支树、乐观消息合并、离开位置
- `src/protocol.ts` — 应用侧使用的帧类型与 `TransportLike` 边界
- `src/persistence.ts` — NSH Storage（地址、草稿、暂存、阅读位置；无 token）
- `src/testing/` — 仅测试用的进程内 transport 与入口
- `src/transport.ts`、`src/bridge.ts`、`src/bridge.test.ts` — 传输层；
  本界面只通过 `createTransport(config?)` 与 `Transport` 类型对接

## 测试覆盖

`nsh test apps/fovea` 的覆盖范围：

- 模型：snake_case 映射、分支深度、悬挂父节点、乐观消息去重、离开位置、标题截断、
  上下文顺序
- 客户端：RPC id 关联、错误事件转为 reject、prompt/cancel 原样透传、关闭时拒绝未决请求
- UI（真实 NSH 视图 + 进程内 transport）：离线暂存、连接后流式回复与取消、
  仅记录模式、从消息分叉并查看来源上下文、空白分支首发消息、Home 切换

## 已知边界（第一版）

- `conversations.*` 没有改名/删除接口，分支标题在创建时确定。
- 服务端的 `prompt` 只携带文本，不带 `selected_message_ids`；来源上下文是给人看的，
  不会自动塞进 agent 的提示。
- 桥接层不做自动重连；断线后未完成的运行明确标为「结果未知」，随后输入回到离线暂存。
- 右侧没有 diff/测试证据可展示，因为当前服务端协议没有这些数据；宁可不显示，
  也不生成占位内容。
- 沉思不调用模型；它刻意只做本机书写。
