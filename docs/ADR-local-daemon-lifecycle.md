# ADR: 持久本机 daemon 生命周期

- 状态：接受并实现
- 日期：2026-12-30
- 关联：架构评审 #18（窗口/应用生命周期与后台任务耦合）

## 决策

桌面端自动连接一个独立持久化运行的本机 `fovead`，不再把 daemon 作为窗口进程的附属子进程。

- 应用自动启动 `fovead --local --persistent`。首次启动持数据目录锁、监听固定回环端口并输出 `persistent=true, serve=true` 握手。
- 之后每次启动/重启应用仍运行同一命令；第二个进程发现锁被持有，读取同一系统凭据并确认回环端口可达，输出 `persistent=true, serve=false` 握手后退出。客户端把该握手子进程视为生命周期通知，不将它误判为 daemon 退出。
- daemon 独立于窗口和应用进程：关闭窗口隐藏到托盘；显式 Quit 或应用崩溃不会停止 daemon，正在执行、已排队和验收中的任务继续。下次启动即可恢复连接和活动 Run。
- 凭据由 Windows Credential Manager（Generic Credential，`CRED_PERSIST_LOCAL_MACHINE`，仅当前用户可读）保存。token 为 64 位随机十六进制，经私有 stdout 管道交给 app；不写明文配置文件、环境变量、日志或源码。非 Windows 上的持久模式显式返回不支持，不回退到明文持久化。
- 应用正常显式退出时仍做偏好 flush；不再终止 daemon。停止后台服务由独立 daemon/service 管理入口负责，应用 Quit 的托盘文案明确“后台任务继续”。

## 边界

- 本机 daemon 目前服务当前操作系统用户；Credential Manager 的同一用户边界也是信任边界，其他同用户进程可读取该凭据。
- 应用自身崩溃不影响 daemon；机器重启后 daemon 不会自动向系统注册为开机登录服务，首次启动 Fovea 时恢复连接。后台服务安装/卸载和登录自启属于发行打包领域，未静默修改系统计划任务或服务配置。
- 外部独立部署的 `fovead <config>` 与本机持久模式采用同一执行层；应用显式连接远程实例时不会启动本地 daemon。
- Linux/macOS 目前使用原有显式部署或 ephemeral `--local` 测试路径；真实持久模式仅在 Windows 工具链验证。

## 验证

- `cargo nextest` 与 `nsh test` 覆盖握手解析、persistent handle 不被 kill、应用 Quit 策略、队列后台执行与恢复。
- Windows GNU 构建真实运行持久 daemon：首次握手为 serving 且进程存活；第二次启动在同一数据目录复用 Credential Manager token/URL，helper 退出；测试只清理自己启动的精确 PID。原先已由用户运行的 Fovea 进程未终止。
