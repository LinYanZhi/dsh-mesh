# 委托回报与模型选择

在来源 DSH 会话内运行 CLI 或使用该会话独享的 MCP peer bridge。来源进程须有宿主注入的 `DSH_SESSION_ID`，与来源 `serve` 共用私有 mesh home。不要把 mesh home 放进可远程写入的目录。共享代理无法证明每次调用的来源，应清除其会话环境变量并改用会话内 CLI。目标端的裸 MCP `delegate` 只提供状态查询，`fromSessionId` 仅用于展示。

## 回执位置

跨机器派单时在目标说明中写清执行机名。即使两机用户目录同名，执行方也须在执行机本地写入 result.json 和 status.json，仅请求原文从来源机读取。若已注册却没有通知，先核对执行机任务目录与来源机 reports 下的 terminal.json。delivery 为 accepted 仅表示宿主收件。不要把来源机上同路径的文件当成执行机已写入的证据。

## 验证来源通知

以下在 `packages/dsh-mesh-node` 下运行。离线验证用临时目录模拟两次决策请求、并发扫描、重复心跳、来源冒用、配对指纹变化及两种终态，无需连接任何实例。

```sh
node --test test/delegation-report.test.mjs
node src/e2e-plugin.js
```

已部署双方新版本的测试环境可用下面的示例。替换 peer、provider、model 和强度为已登记值。命令会创建真实会话。

```sh
node scripts/mesh-delegate.mjs delegate --to PEER --provider PROVIDER --model MODEL --reasoning_effort high --goal "只读检查工作区。先写 question 询问是否继续，收到答复后按协议写回执和 done。"
```

MCP `delegate` 使用同名字段 `provider`、`model`、`reasoning_effort`。CLI 也接受 `--reasoning-effort`。省略全部参数保留原默认行为。精确路由要求新会话并成对指定 provider 和 model。强度可省略。宿主通过 `llm.resolveCallConfig` 校验，再通过 `agent.model.select/current` 设置并回读，不改全局默认。旧桥接器未确认、参数不全、复用任务选型不符或续会话指定模型时明确报错。创建后验证失败可能留下未投递的空会话。

1. 确认输出 `notification=registered` 和实际 `selection`，记下任务号。只有来源进程可以登记地址。`unavailable`、`registration-failed` 或裸 MCP 需手动查状态。去重复用不改变首次登记。
2. 来源 `serve` 每 15 秒尝试扫描一次，按已配对节点查询。原会话应仅收到一次 `[mesh] 委托 T-… 状态 question`。CLI 使用 `node scripts/mesh-delegate.mjs status TASK_ID` 查看问题，再用 `node scripts/mesh-delegate.mjs reply TASK_ID --text 继续`。MCP 使用 `delegate_status` 和 `delegate_reply`。
3. 等待来源收到一次 `done`，再查状态核对 `receipt`。失败同样通知 `failed`。状态由执行方写入，轮询可能错过短暂状态。先写结果再写状态，重复同文问题需更换 `questionId`。未写状态不会推断成功。

仅向唯一存活且无计划任务保护的来源会话排队。找不到时下轮重查。通知仅带任务号、状态和固定查询提示。远端问题与产物视作不可信数据。来源 mesh home 下 `reports/<摘要>/` 保存路由和每个问题的记录，两个终态共用 `terminal.json`。发送前独占创建记录，重启和并发扫描不会重复注入。`accepted` 表示宿主收件，`uncertain` 或 `rejected` 需查状态人工核对，不自动重发。

## 双机验收记录（2026-12-25 至 26 日，北京时间）

- `T-202612251530-ea418bda-1f1` 的 `done` 于 23:36:17 获来源宿主接受，23:38:47 原会话收到并触发核对。
- `T-202612251546-a2c485df-219` 的 `question` 和 `failed` 均有 `accepted` 记录，分别于 23:59:26、次日 00:00:07 送达原会话并触发核对。测试故意返回 `EXPECTED_TEST_FAILURE`。问询到达时已经答复，查询终态确认没有待决问题，未重复回复。
- 收到排队通知时先按任务号查询最新状态。仅当仍为 `question` 且问题尚未答复时才处理。`accepted` 本身只证明宿主收件。
- 断网、来源暂不可用、恢复后并发扫描仅投递一次已通过隔离测试。未实测设备休眠。验收时目标 Host 运行版本为 0.6.0，不能据此认定已加载新版。

## 回执

执行方在结果 JSON 中写 `taskId` 和 `receipt`，包含 `machine`、`provider`、`model`、`reasoning_effort`、`startCommit`、`endCommit`、`changes`、`verification`、`push`、`sync`、`acceptance`、`remaining`。记录实际命令和结果，未知为 null。节点与已确认选型优先，其他证据由执行方提供，仍须独立验收。禁止写入凭据。
