# 注意力时界：Attention Horizon

> Fovea 的时间维度，属于 attention-first，不是新模块。
>
> `docs/DESIGN.md` 已有的承诺：离开时说明哪些会继续、哪些会停、何时再看；回来给简短交接。不靠红点、动效和不确定更新吸引反复检查，也不把注意力保护做成一组需要人维护的模式。

**状态**：已实现单向时界、收尾闸门和返回交接。重复节律不在本轮范围内。交互演示：[attention-horizon.html](prototypes/attention-horizon.html)。

## 1. 一句话

人只声明一个事实：**我什么时候回来看、回来先看什么**。其余全部从已有的意图、执行事实和这个时界派生；注意力队列始终是唯一的交接界面。

不引入「工作窗 / 番茄钟 / 专注模式」实体，也不维护独立的任务或交接对象。

## 2. 模型：三件事不变，时间是一个输入

attention-first 只有三个名词：

```
意图 Intent ─┐
             ├─► attentionModel(意图, 执行事实, horizon) ─► 同一个注意力队列 ─► 人
执行 Execution ┘
```

- **意图**：对话里的目标、验收、以及已有的「回来先看」return note。
- **执行**：run、队列、scheduler 指令、证据；不因时界改变归属。
- **注意力**：永远由前两者派生；判断规则不变——「此刻由我介入，能改变什么？必须现在处理吗？推迟有何代价？」
- **时界 horizon**：人对「下一次采样时刻」的声明，是 attentionModel 的一个输入，不是第四种对象。

### 2.1 唯一新增的事实

每个 workspace 至多一条 `attention_horizon`：

```ts
type AttentionHorizon = {
  workspaceId: string;
  returnAt: string;          // 我预计什么时候回来（唯一必填时间）
  reserveSeconds: number;    // 收尾预算；缺省 min(180, 10% 离开时长)
  intent: string | null;     // 复用「回来先看」内容；不另存一份
  createdAt: string;
};
```

全部其余状态都是派生，不落库：

| 派生量 | 规则 |
|---|---|
| `wrapAt` | `returnAt - reserveSeconds`；到达后只影响队列是否启动新 run |
| `away` | `now < returnAt` 且 horizon 存在 |
| `returned` | `now >= returnAt` 且 horizon 仍存在（人还没做任何处理） |
| `present` | 没有 horizon |

没有 `focus / wrap / review / closed` 持久状态，没有 `work_windows` 表，没有阶段迁移历史。客户端只读投影，daemon 用 wall clock 判定；重启或休眠唤醒后按当前时间一次对齐。

### 2.2 清除规则

- **提前回来**：人做出承诺性动作——发送消息、批准/拒绝权限、处理某条注意力事项、明确点「结束」——立即删除 horizon。该动作本身照常执行，队列回到普通模式。
- **到点回来**：horizon 保留到人处理或主动清除；期间注意力队列处于 `returned` 形态，就是交接。
- 没有单独的「我离开了 / 我回来了」开关。人不在时什么都不会发生；人一动手，系统就知道人回来了。

## 3. attentionModel：同一份派生，多一个输入

现有 `apps/fovea/src/attention/model.ts` 已从 permissions / instructions / settled instructions / run outcomes 派生 `decisions / results / deferred`，并复用 `attentionRead` / `attentionDeferred` 版本化 receipts。时界只给这个模型加一维输入：

```ts
attentionModel({
  now,
  needsHuman,
  permissions,
  settled,
  runs,
  deadlines,
  deferred,
  read,
  horizon,        // 新增：AttentionHorizon | null
})
```

输出仍是同一组条目，外加一个由这些条目派生的 `reentry` 摘要视图（不是新卡片类型）：

| 状态 | 需要决定 `decisions` | 结果 `results` | 队列 / 执行 |
|---|---|---|---|
| `present` | 照常 | 照常，分区「等待审阅」 | 队列照常 |
| `away` | 照常进入——权限请求、needsHuman、失败、依赖失效这些真正阻塞且推迟有代价的事不因离开而消失 | 新增结果归入「离开期间」，旧结果不冒充新结果；按对话折叠，不逐条冒泡 | `now >= wrapAt` 后暂停未开始队列；在跑 run 不杀 |
| `returned` | 照常，排在前面 | 同一批 `results` 保持分组；顶部出现由 entries 派生的简短摘要与既有 return note | 不自动恢复暂停队列，也不自动启动任何下一轮 |

`reentry` 只是现有条目的投影：

```ts
type ReentrySummary = {
  since: string;             // horizon.createdAt
  until: string;             // returnAt
  intent: string | null;     // 现有 return note
  conversations: number;     // results 里去重后的对话数
  completed: number;         // 从 createdAt 到当前可见的新增未读结果数
  recentRows: number;        // 按对话折叠后的新增行数
  running: number;           // 不含等待审批和正在取消的运行
  pendingDecisions: number;  // decisions 数
  pausedQueue: number;       // 因时界暂停的队列条目数
  latest: AttentionEntry | null; // 供一行摘要使用，不新增正文
};
```

没有独立交接卡、没有第二套已读/稍后/暂缓状态：决定、结果、稍后、已阅全部沿用现有 `AttentionEntry`、`versionKey` 与 receipts。摘要只说变化与未决，不复述日志。

### 3.1 执行侧的三个规则（都不是新子系统）

1. **队列闸门**：daemon 的队列 worker 在 `horizon` 存在且 `now >= wrapAt` 时，不为该 workspace 启动新的排队 prompt；复用现有 pause + reason（`horizon-wrap`）。已在跑的 run 继续运行，不取消、不伪装完成。
2. **Prompt 时间提示**：时界内启动的 run，由 daemon 在拼 prompt 上下文时追加一句很短的约束（「人将在 HH:mm 回来；请在 HH:mm 前收尾、总结并保留证据」）。这是 daemon 从 horizon 派生的上下文，**不新增 prompt wire 字段**，不进入 target 冻结与漂移比较。
3. **到点唤醒**：复用 daemon 的队列调度；有待启动项时才检查时界，在实际准入前复查。客户端只为两个边界约一次刷新，系统唤醒时重新按墙钟对账。没有专属轮询周期。

## 4. 前端：仍然只有一条注意力队列

### 4.1 唯一的交接界面是注意力队列

没有新的交接页面或交接卡。左侧注意力队列按状态自然变化：

- 顶部静态一行时界事实：
  - `away`：`离开至 14:30`（可带次级说明 `14:27 起暂停排队任务`）
  - `returned`：`已到约定时间 14:30`
  - 提前回来 / 清除后：不再显示，回到普通模式
- `returned` 时，队列顶部增加一行由 `reentry` 派生的摘要，例如：`2 项新结果 · 1 项待决定 · 1 项仍在运行`。它是一行文字，不是新卡片。
- 既有分区继续使用：
  - **需要决定**：权限请求、needsHuman、失败/依赖失效。离开期间照常出现。
  - **离开期间**只含有新增结果的行；其他行归入「之前未读」。没有新增时沿用「等待审阅」。同一对话新旧混合只显示一行，摘要只计新增，原有条目身份和版本键保持不变。
  - 稍后、已阅沿用原交互。
- 间隔、等待、机器自动推进默认安静；没有红点、没有倒计时跳动、没有通知轰炸。

### 4.2 时界的入口复用「回来先看」

- 已有命令面板 / 会话的「回来先看」对话框（`return-note`）增加一个可选字段：**何时回来**。
- 保存后：`intent` 就是原来的回来先看文本，`returnAt` 写入 horizon。不是新的模式开关，也不需要每次使用。
- Composer 控制面不变：仍然是 Agent/Model、Effort、Mode、Project/Branch；时间不属于执行控制条，不新增「计时模式」Chip。
- 提前回来不需要按钮：发消息、审批、处理注意力事项本身就会清除 horizon。

### 4.3 与现有界面元素的关系

| 已有元素 | 关系 |
|---|---|
| 回来先看（return note） | 就是 `horizon.intent`，文案与位置不变；`returned` 时仍在会话原处显示 |
| 注意力队列 | 唯一交接界面；时界只改变分组与一行摘要 |
| 队列暂停 / 恢复 | 复用现有 queue pause 状态与手动恢复，不新增自动续跑 |
| 阅读位置 / 你离开的位置 | 原样工作；与 horizon 无关 |
| 稍后 / 已阅 | 原样工作；不因回来重置或复制 |
| Spotlight | 原样工作；离开期间不靠 Spotlight 拉人 |
| Scheduler 指令 | 原样工作；其 `needsHuman` 结果进入 `decisions`，完成结果进入 `results` |

## 4.4 Attention Policy：干预价值而不是事件类型

纯逻辑位于 `apps/fovea/src/attention/`，不新增持久化实体：

| 文件 | 职责 |
|---|---|
| `model.ts` | 从 permissions / instructions / settled / runs / horizon 派生候选与交接摘要 |
| `graph.ts` | instruction 依赖 DAG；直接解除、传递下游、阻塞数、相同决定 key |
| `evidence.ts` | 版本绑定的验收证据与工具/补丁证据分类 |
| `policy.ts` | 干预价值、解释、相同决定聚合、MMR 去重、稳定排序、0-1 背包预算 |
| `history.ts` | 有界本地历史：估算处理成本、轻微偏好修正 |

- **干预价值**：决定的基础价值、直接解除阻塞、下游影响、截止时间裕量、离开期间阻塞等待、风险与证据缺口；结果按证据充分性排序。界面显示可解释原因，不展示伪精确概率。
- **相同决定聚合**：共享失败上游或相同缺失 capability 的指令折叠为一个 `group:*`，保留子条目的身份与版本键，展开后可逐项操作。
- **证据充分性**：验收记录必须匹配 specVersion、outputArtifact 版本与 digest；缺失、过期、失败分别计数。运行结果只报告工具/补丁证据，不冒充语义测试结论。
- **预算**：默认每批 120 秒（设置可选 60/120/180），0-1 背包在预算内最大化总干预价值；折叠时只展示选中项，展开可看全部。
- **稳定排序**：分数按 10 分桶迟滞；同桶保持上次顺序，新条目排在旧条目之后，避免 Agent 更新导致列表抖动。
- **偏好与成本**：`UiPrefs.attentionHistory` 记录 read/open/decide/defer 次数与耗时样本，用于有界成本估计（5–300 秒）和偏好修正（0.8–1.15）；不跨 workspace 混淆。
- **MMR**：相似结果保留身份但降低边际优先级，避免同质摘要占满注意力预算。

## 5. 为什么这是 attention-first 的时间维度

- **采样而不是计时**：人对外层回路的观测发生在 `returnAt` 这些采样点；Agent 在两次采样之间自主运行。时界声明的是采样时刻，不是番茄钟周期。
- **离开只调整阈值与批处理**：不在场时，只有真正阻塞、推迟有代价的事进入注意力；可延迟的完成结果留在同一队列的「离开期间」分组，回来一次看完。这仍是「人能改变下一步吗？必须现在吗？推迟有何代价？」。
- **唯一交接面**：交接不是新产物，而是同一个注意力队列在 `returned` 时刻的样子。
- **工作记忆友好**：摘要只有一行计数与 latest 线索，回到原对话、原位置展开证据；最多四个组块（变化 / 证据 / 待决定 / 下一步由条目自然给出），不新增模板负担。
- **不需要维护模式**：没有「开始专注 / 结束专注」状态机；人只要正常使用 Fovea，时界自动清除。

## 6. 数据、协议与实现层次

- **存储**：`fovea-store` 的 Home 数据库新增单行表 `attention_horizon`（按 workspace 隔离；schema v10，create-only 迁移）。删除 horizon 即删行；不保存历史阶段。导出/导入沿用 bundle 全量逻辑（bundle 版本随 schema 变更一起提升）。
- **Daemon RPC**：`attention.horizon.set`（`{ workspaceId, returnAt, reserveSeconds?, intent? }`）、`attention.horizon.clear`；`attention.list` 响应附带 `horizon`（派生 `away/wrap` 阶段由客户端按 `now` 计算，或由 daemon 给出只读投影）。不新增 `workWindow.*` 一族接口。
- **Daemon 后台**：复用现有 queue worker 与一次性的 wall-clock 唤醒；`wrapAt` 触发暂停未开始队列，`returnAt` 不触发任何自动执行，只让 UI 的派生视图进入 `returned`。
- **Prompt 上下文**：在现有 `agent_prompt_text` 拼装处追加时界提示；daemon 读取当前 horizon，不改 `contracts/wire.json` 的 prompt 字段。
- **客户端**：`attentionModel` 增加 `horizon` 输入并输出 `reentry`；`AttentionQueue` 渲染时界静态行、离开期间分组与 `reentry` 一行摘要；「回来先看」对话框增加「何时回来」；`UiPrefs` 里的 `attentionRead/attentionDeferred` 不变。

**删除 / 避免的上一版设计**：`work_windows` 表、`focus → wrap → review → closed` 状态机、独立交接卡（四格模板）、独立 `workWindow.*` RPC 族、Composer 的时界模式 Chip、独立的已读/交接回执。只保留一个 `attention_horizon` 事实。

## 7. 落地切片与验收

### Slice 1：单向时界 + 队列闸门 + 同一队列的 returned 形态

- 存储 `attention_horizon`；`attention.horizon.set/clear`；`attention.list` 携带 horizon。
- daemon：`wrapAt` 暂停未开始队列（reason `horizon-wrap`）；时界内 prompt 追加一句时间约束；提前回来/清除时恢复普通模式（暂停队列由人手动恢复，不自动续跑）。
- 客户端：`attentionModel` 接受 horizon；在 `returned` 时顶部显示静态 `已到约定时间 HH:mm`、一行 `reentry` 摘要、结果归入「离开期间」；「回来先看」对话框增加「何时回来」。
- 测试：提前回来清除、到点无自动动作、`wrapAt` 队列暂停且不杀在跑 run、重启/休眠后按 wall clock 对齐、权限请求在 away 期间仍进入 decisions、`returned` 只改变呈现不改变条目版本键。

### Slice 2：回来后能接着做

- 「回来先看」提供 15 / 30 / 60 分钟快捷填写和本地时间输入；保存前预览今天或明天、收尾时间。只改备注不重置计数起点。
- 到点只说明约定时间已到，不假设人在场。摘要不推断测试数或目标是否全部完成。只看权限详情、跳转进行中的对话，不等于已处理。
- 已暂停的对话保留入口，结束时界也不会消失。进入原对话查看排队内容，逐条恢复；正在运行的对话只在到点后显示入口。
- 休眠后即使用户先于 worker 操作，清除时界也在同一事务中先暂停待启动项。运行中和因其他原因暂停的项不改写。

### Slice 3（可选）：重复节律

- 若数据证明需要，再允许保存「工作日常用回来时间」之类的预设；预设只负责写入 `horizon.returnAt`，仍然复用同一个模型、同一张表、同一个界面。

### 验收场景

1. 离开 30 分钟：14:27 后队列不启动新任务；14:30 同一注意力队列出现 `已到约定时间 14:30`、一行摘要和「离开期间」结果；没有 Work Window 页面/卡片，也没有新 Chip。
2. 离开期间 Agent 请求权限：它照常立即出现在「需要决定」，不因时界被压住；回来时仍在最前。
3. 提前 10 分钟发消息：horizon 立即删除；该消息正常执行；结果分组从「离开期间」回到「等待审阅」，没有残留模式。
4. 12 分钟全部完成：结果条目更新；不启动填充任务；到 14:30 回来只看到同一结果，摘要显示新增结果，不凭空推断目标完成。
5. 到点仍在跑：不取消 run；对话入口与摘要标「仍在运行」；用户决定继续等或停止。
6. 关闭窗口跨过 `wrapAt` / `returnAt`：重新打开后按 wall clock 派生正确形态，不补发中间状态。
7. 已有 read / deferred 回执在离开前后仍指向同一 `versionKey`；回来不会把已读条目重新变成未读。

## 8. 非目标

- 番茄钟 25/5、强制休息、连续打卡。
- 自动开始下一轮、自动续跑被暂停的队列。
- 新交接卡、新工作流页面、独立「专注模式」。
- 按对话拆分时界、为每个 Agent 设计时器。
- 红点、倒计时动效、推送式提醒、靠鼠标/键盘活动猜测在场。
- 给 Fovea 增加任何新的权限或执行模式。
