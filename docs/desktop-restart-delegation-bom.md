# Windows Desktop 重启与委托 JSON 兼容性补丁

基线为公开镜像 `main` 的 `55cbc49`。本补丁覆盖两个相互独立的故障，可以分别回滚。

## 委托进度

Windows PowerShell 可能在 UTF-8 文件头写入 BOM。旧版读取器直接调用 `JSON.parse` 后捕获异常，导致任务被误报为未回报或仍在执行。公开镜像基线已经调用 `stripBom`，本次将委托读取和集群统计统一到 `readJsonFile`，保留原来的缺失文件和非法 JSON 回退行为。无需改写存量文件。已发布的同版本安装包可能与镜像不同，升级前应以实际测试为准。

## Windows Desktop 重启

`restart.flag` 只请求 Mesh serve 重载。保留该机制，另提供 `tools/ops/restart-dsh-instance.mjs` 作为可选的桌面重启命令。安装时将脚本放在用户控制的 Mesh 重启目录，用 Node 22 或更高版本执行。先备份已有脚本和命令映射。此脚本随源码分发，不会自动替换已有安装。

适用条件为默认用户目录、默认 9100 回环桥、当前用户安装的 DeepSeek Harness 和 Windows PowerShell。任务计划程序根目录须有 `DSH-Relaunch`，以同一交互用户运行，唯一动作直接启动 `%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe`，执行路径须展开成绝对路径，无参数。预检会拒绝本地自定义的批处理启动器。不要将现有批处理路径或任何凭据加入公开补丁。

先执行 `node tools/ops/restart-dsh-instance.mjs --check` 只读预检。确认通过后，使用现有运维入口把 `dsh-desktop-restart` 关联到安装后的脚本，命令不带参数，建议超时 120 秒。无需放宽 ACL。仅在允许重启且已保存工作时执行。脚本核对监听进程及 Electron 父进程，重复检查会话空闲，尝试关闭窗口，6 秒后仍存活会终止该目标进程。启动失败可能需要手动打开桌面应用。

人工验收时先记录桥接宿主 PID。忙碌时应拒绝执行且 PID 不变。空闲时执行一次，核对返回的 `before` 和 `after` 不同、桥接工具列表非空，并新建会话确认可回复。若 Mesh 连接中断，先重新查询宿主，避免重复重启。回滚时恢复备份脚本和命令映射。委托读取改动可单独还原两个工具模块后重载 Mesh 服务。

## 回归测试

在仓库根目录使用 Node 22 或更高版本执行以下命令。

```sh
npm --prefix packages/dsh-mesh-node install --ignore-scripts --no-package-lock --omit=dev --workspaces=false
node --test packages/dsh-mesh-node/test/delegation-bom.test.mjs tools/ops/restart-dsh-instance.test.mjs
```

两种编码均应正确返回中文进度、完成结果和活动任务数。重启测试注入模拟宿主，覆盖忙碌或异常响应、预检期间换 PID、启动失败、旧 PID 或空工具列表、短暂离线后恢复。测试不会关闭应用，不能替代上述 Windows 实机验收。基线的全量自测入口还依赖公开镜像中缺失的 `packages/dsh-mesh-node/scripts/lib/plugin-version.mjs`，故本组测试可独立运行。
