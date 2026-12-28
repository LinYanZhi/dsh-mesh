# 离线委派的状态监督

发起端按每个任务分别保存 `monitorUpdate(previous, status, { now, idleNoticeSec })` 的返回值。`now` 为毫秒时间戳，默认取当前时间。调度器用 `monitorDue(previous, now)` 判断是否到期。监督器本身不启动定时器、不发消息、不取消任务。

## 轮询与恢复

- 首次检查后间隔 15 秒。没有进展时依次增加到 30、60、120、180 秒。新阶段、摘要变化、工作计数增长、交付物变化或成员完成会重置间隔。到达 `done`、`failed` 或 `cancelled` 后停止常规轮询。缺失的终态回执由台账另行补查。
- `heartbeatAt` 取任务或工作进程最近一次可信时间范围内的心跳。`lastEffectiveProgressAt` 记录本机首次观察到进展的时间。`reportedAt` 保留对端报告的有效进展时间。重复心跳不推进后两者。
- 连接异常可传 `{ state: 'unknown', transient: true }`。保留最后已知状态并继续退避。重连可以提前查询。恢复后的第一轮若此前断网或超过预定检查时间三分钟，会重新开始观察，避免把休眠时长算作停滞。
- `delta` 仅在阶段切换、提问、错误、终态或有证据的异常时产生。摘要最多 240 个字符，完整详情另查。上层按本地授权和事件编号决定是否通知，普通等待无需模型参与。
- 默认观察阈值 900 秒。只有同时观察到活跃任务上报 `stalled`、会话明确空闲、且在观察期内没有近期心跳或进展时才提示异常。缺少会话证据时保持未知，不触发自动重派。

## 请求预算

桥接和节点对外调用通过 MCP SDK 的 `callTool(params, { timeout })` 传递毫秒预算。`delegate_status` 最多等待 25 秒，并为返回过程预留 5 秒，预算不足时直接查询。若请求被截短，成功响应带 `pollCapped` 和 `effectiveWaitSec`。对端设置更短上限时采用更短值。

状态调用超时返回 `state=unknown`、`transient=true`、`reason=bridge_timeout`。连接建立失败、认证错误和写操作异常保留原有错误处理。不能据此认定远端任务失败或重复派单。

在仓库根执行 `node --test packages/dsh-mesh-node/test/delegation-monitor.test.mjs` 可用模拟时间和安装的 SDK 验证上述规则。物理休眠和真实双机网络需另行验证。
