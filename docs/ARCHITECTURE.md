# dsh-mesh 架构与故障定位

从[工作区指南](../AGENTS.md)进入开发流程。这里记录可从源码验证的运行关系，拟议改动统一放在[版本路线图](ROADMAP.md)。

## 一次跨机调用经过哪里

| 位置 | 入口 | 责任与排查证据 |
|---|---|---|
| 来源机 | [CLI](../packages/dsh-mesh-node/src/cli.js) 和 [MCP 桥](../packages/dsh-mesh-node/src/peer-bridge.js) | CLI 可直接调用对端。共享桥接把本地 stdio 请求转给已配对节点，检查所选 peer 和握手结果。 |
| 执行机 | [服务端](../packages/dsh-mesh-node/src/server.js) 和 [工具注册](../packages/dsh-mesh-node/src/tools/index.js) | 按节点 ACL 和令牌权限约束工具。文件及 Git 操作以执行机的路径为准。 |
| 执行机的 DSH 实例 | [宿主桥](../packages/dsh-mesh-host/README.md) | 创建会话、投递消息、唤醒指定会话。节点在线后还要核对实例、工作区和会话 ID。 |
| 启动与展示 | [自动启动](../packages/dsh-mesh-autostart/README.md) 和 [主插件](../packages/dsh-mesh/README.md) | 分别检查服务监听进程和界面状态。替换磁盘文件后，已启动的服务和长驻桥接可能仍在使用旧代码。 |

同一 MCP Server 同时只能绑定一个 transport。服务端在连接前占用缓存实例，重叠请求使用独立实例。桥接失效后并发调用共享重连，只有明确列入只读名单的请求可重放一次。写入或派单遇到断线时，先查文件摘要或任务号，防止重复执行。

## 委托的文件归属

以[会话内委托 CLI](../packages/dsh-mesh-node/scripts/mesh-delegate.mjs)为例，两机即使使用相同的用户名和绝对路径，也拥有各自的磁盘。

1. 来源机保留 `request.json`。需要回报时，来源会话登记通知路由，确认 `notification=registered`。
2. 执行机在本机 `.mesh/tasks/<taskId>/` 更新 `status.json`。需要决策时写 `question`，完成时先写 `result.json`，再更新终态。
3. 来源机的[回报扫描器](../packages/dsh-mesh-node/src/core/delegation-report.js)读取对端状态并向来源会话投递。`delivery=accepted` 表示宿主收件。验收还要核对任务号、执行机、回执和未决问题，详见[回报协议](delegation-report.md)。

## 排障顺序

- **没有通知**。先查执行机任务目录，再查来源机 `reports` 下的路由和投递记录。只有来源机同名目录出现结果时，先核实写入位置。
- **任务疑似停滞**。先读终态和回执，再看[工作进程心跳](../tools/mesh-progress.md)。会话退出可能发生在成功交付之后。
- **历史读取失败**。检查[历史工具](../packages/dsh-mesh-node/src/tools/session-history.js)与[解码进程](../packages/dsh-mesh-node/src/core/session-history.mjs)是否位于同一安装副本，并用真实会话限读一条验证。
- **升级后行为不变**。按[安装核验](../tools/mesh-overlay.md)区分源码、发布目录、顶层包和嵌套依赖。核对实际解析路径后，分别验证服务端和来源桥接进程。

## 上游组件概览

以下保留上游对中继、桌面控制和安全边界的说明。直连节点可独立运行，中继是可选部署方式。

## Layers

1. **DSH engine** (per instance): runs agents, sessions, tools.
2. **mesh server** (`node src/cli.js serve`): MCP-over-HTTP server per node, exposes tools to peer nodes.
3. **host bridge** (DSH host plugin): lets the mesh server drive local DSH instances (create sessions, prompt, channel wake).
4. **relay / control plane** (one VPS, self-hostable): frps tunnels so nodes behind NAT are reachable; enrollment + token issuance; peers directory.
5. **controller tools**: `pc_*` direct desktop control (Windows), phone-side CLI/daemon.

## Delegation

A controller node sends a task envelope to a target node. The target's AI runs in a new DSH session and writes `status.json` / `result.json` into the task directory; the coordinator reads them. States: submitted -> working -> (question) -> done/failed/cancelled.

## Direct control

`pc_action` (lock, show-desktop, task-manager, media/volume keys, sleep, shutdown/restart with confirm), `pc_app` (list/start/close whitelisted apps), `pc_window` (list/focus/minimize/close via WM_CLOSE), `pc_browser` (open URL, CDP tabs on loopback). All are whitelisted enumerations - not a remote shell/keyboard.

Session-0 note: mesh servers may run as a service (session 0) and cannot see the interactive desktop. dsh-mesh ships an optional per-user helper (`pc-desktop-helper`) that the mesh forwards desktop operations to.

## Security

Per-node tokens with explicit allow-lists; deny-by-default ACL; audit log; rate limits; TLS fingerprint pinning; optional invite-code enrollment.
