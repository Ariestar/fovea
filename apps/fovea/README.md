# fovea · NSH + TSX 原生前端

这是 Fovea 的原生客户端：TSX 由 NSH（QuickJS + Rust 引擎）执行，视图使用 NSH 原生 `View` / `Text` / `Input` / `Canvas` 与 `nsh/base` 组件，不是 React DOM 或 HTML 页面。桌面与手机共用状态与交互，只按窗口宽度切换布局。

## 工具链

需要：

- [NSH](https://nsh.dev/) 0.11.x
- Rust stable 工具链（原生宿主与 `fovead` 构建）
- Bun（协议与后台集成测试）
- 可选：pnpm（根目录任务脚本）

仓库根目录提供统一任务脚本，同时保留直接命令：

```sh
nsh run apps/fovea          # 唯一的开发启动方式，原生 Windows 窗口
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

再运行 `nsh run apps/fovea`。应用默认离线，可以在本机 Park 想法；点击右上角「连接」输入 `fovead` 地址（默认 `ws://127.0.0.1:47831/ws`）和令牌。令牌只保存在当前进程内存，不写入磁盘。启动流程不经过任何包装脚本，也不读取隐藏连接环境变量。

`fovead.json` 使用绝对路径数据目录和至少 32 字节随机令牌；Agent 配置见 [fovea-acp](../crates/fovea-acp/README.md)。Agent 使用 daemon 用户的系统权限运行，不是沙箱。

## 已接通的真实能力

- Home、分支、选中上下文分叉、手动合流记录与离线 Home 迁移。
- ACP Agent 会话：流式回复、工具调用、Plan、权限请求/决策、Ask/Full access 策略、取消；多个 Agent 会话独立运行。
- 对话拓扑、Markdown 阅读、快速分叉、右键分叉菜单、证据查看与复制。
- Attention 指令队列、条件指令创建/取消、注意力数据刷新。
- Park / Parked、Contemplate、原生设置面板（跟随系统/浅色/深色与按模式风格）、原生系统菜单。
- 全局快捷键：`P` Park、`T` Contemplate、`Mod+K` 命令面板（如当前版本提供）。

## 代码结构

- `App.tsx` — 加载本机偏好并挂载客户端；没有隐藏连接通道。
- `src/ui/` — 原生界面；`Shell` 负责外壳与浮层，`Conversation`、`Composer`、`Attention`、`RightPanel` 等按职责组织。
- `src/store.ts` — 应用状态与动作（信号），不直接触碰 WebSocket。
- `src/client.ts` — RPC 关联、run 事件路由、权限决策、超时与关闭。
- `src/model.ts` — 纯数据映射与派生。
- `src/protocol.ts` / `src/transport.ts` — 线协议类型与传输抽象。
- `src/bridge.ts` — NSH WebSocket 传输实现；严格校验、认证、`seq`/缺口/显式 `resume`。
- `src/theme.ts` / `src/ui/motion.ts` — 语义设计令牌与统一动效封装。
- `src/persistence.ts` — NSH Storage 本机偏好（地址、草稿、Parked、阅读位置、外观；不含 token）。
- `src/testing/` — 仅测试使用的 transport 与测试入口。

## 测试边界

无头 UI 测试使用进程内 `fake-transport` 验证真实 NSH 视图、状态与交互；通信层使用假服务端验证握手与校验；后台集成测试会启动真实 `fovead` 二进制并通过 WebSocket 通信；ACP 行为由 Rust 侧 mock ACP 进程验证。真实外部 Agent（OpenCode/Codex/Claude 等）与真机移动端仍需单独集成验收。

## 当前已知边界

- `conversations` 尚无重命名/删除接口；分支标题在首句或创建时确定。
- 部分 Agent 的 `model` 仅作为配置展示，ACP v1 会话未提供通用模型设置字段。
- daemon 重启会结束内存中的 Agent 会话；实时 run 事件/工具结果尚未全部持久化。
- 原型中的 Git/PR、Diff、Worktree 图、Proof/Before-After 等证据面板尚未接入真实数据源。
- `fovea-connect` 的 SSH/Tailscale 能力仍是独立工具，客户端多环境连接管理还在重构中。
