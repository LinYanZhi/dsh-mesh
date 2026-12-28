# 只读查看委托进度

在仓库根运行 `node tools/mesh-progress.cjs T-202612251530-ea418bda-1f1 worker-pc`。省略节点名时读取当前目录下的 `.mesh/tasks`。兼容旧四位后缀和八位加三位的长号。

`updatedAt` 表示委托心跳或结束时间。`lastProgressAt` 只计父子会话成功的 write、edit、apply_patch 或标记 done 的 progress_update。活动任务从开始、最后进展和工作进程心跳三者中的最新时间起满 15 分钟，`warnings` 增加 `stalled`。普通委托心跳和查询不会清除告警，告警不会取消任务。

活动任务默认读取 `.mesh/tasks/<任务号>/01_work/run_status.json`。可用 `node tools/mesh-progress.cjs T-202612251530-ea418bda-1f1 worker-pc "D:\批次目录"` 指定任务所在机器的批次根目录，脚本读取其 `01_work/run_status.json`。本机查询时把节点名换成 `-`。每个任务应使用独立目录，建议生产端设置 `POLICY_KB_TASK_ID`，避免复用目录时混入其他任务。

心跳须有 `status=running`、带时区的 ISO 时间 `updated_at` 和整数 `0 ≤ done ≤ total`。文件缺失、损坏、超过 64 KiB、任务号不匹配、时间早于任务开始或晚于当前时间时忽略。`worker` 只输出阶段、计数和时间，`summary` 展示阶段和计数。未知阶段显示为 `worker`，错误原文与进程号不回传。心跳说明进程仍在报告，不能证明计数在增长。

没有会话 ID 时，按日志修改时间距结束时间或心跳的远近检查最多 32 个候选，累计读取候选文件最多 32 MiB。仅用收件事件的完整任务号定位，从命中处开始统计。未找到会话或子日志时保留 `log-missing`。没有子代理时 `agents` 为空。

运行 `node --test tools/mesh-progress.test.cjs` 做离线回归。
