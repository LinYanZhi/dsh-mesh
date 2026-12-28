# 离线委派命令行

以下命令使用新版 `dsh-mesh`。从源码运行时，可在仓库根目录用 `node packages/dsh-mesh-node/src/cli.js` 替换 `dsh-mesh`。`--args-file` 读取本机 UTF-8 JSON 文件，支持 BOM。请将文件放在仓库外，不要包含凭据。

## 预检和分工

```sh
dsh-mesh repo preflight --args-file check.json
dsh-mesh models list --to build
dsh-mesh models pool
dsh-mesh models pool --args-file pool.json
dsh-mesh models propose --args-file plan.json
```

`check.json` 使用两端各自允许的仓库路径。将 `build` 换成已配对节点名称，按需指定 `localRef` 与 `remoteRef`。

```json
{
  "local":"/workspace/project",
  "remote":"/build/project",
  "peer":"build",
  "dependencies":[{"name":"compiler","location":"target","available":true}]
}
```

查看 `relation`、`unknownReason` 和 `offline.status` 后再决定是否派发。依赖由调用者声明，须覆盖模型服务、文件、构建工具、数据库等实际依赖。`initiator` 表示依赖发起端，`target` 表示执行端，`external` 表示独立服务。无法确认时使用 `unknown`。预检不会自动发出任务。

`models list` 省略 `--to` 时查询本机，可追加 `--instance`。`models pool` 单独运行仅查看，指定文件则校验并整体替换发起端的候选列表。`pool.json` 顶层为数组，示例见[模型配置](models.md)中的 `modelPool`。空数组恢复兼容选模，禁用所有条目则拒绝新会话选模。`plan.json` 采用同一文档中的分工示例，每项任务可额外指定 `targetPeer`。每次分工先展示提案，确认后将选定的 `selection` 字段放入各自的派单文件，并在任务要求里写明离线遇到问题时的处理策略。

## 发起与找回

`request.json` 使用 `delegate` 参数，加上本机核验用的 `dependencies`。下例假设模型池为空。设置模型池后，新会话需提供匹配的 `provider`、`model` 和对应的 `reasoning_effort`。

```json
{
  "goal":"只读检查构建环境，遇到缺少的依赖就记录并继续独立检查。",
  "workspace":"/build/project",
  "dependencies":[{"name":"compiler","location":"target","available":true}]
}
```

```sh
dsh-mesh delegate send --to build --args-file request.json
dsh-mesh delegate inbox
dsh-mesh delegate inbox --refresh
dsh-mesh delegate read --id ID --event KEY
```

- 新命令要求对端支持 `requestId` 和 `delegate_lookup`。旧节点仍可使用原有 `mesh-delegate.mjs delegate`，该路径不提供新请求去重保证。
- 每次新任务可先生成并在文件中固定唯一的 UUID `requestId`。省略时自动生成，发送前记入本地台账。若未收到确认，先补查收件箱。同一节点与原编号再次提交相同内容时只查询，换新编号可能重复执行。
- 只有 `offline.safeToSleep` 为 `true`，才表示对端确认接受并启动、支持查回，且声明的依赖均可独立使用。它无法识别漏报的依赖，也不保证任务最终成功。命令退出码 0 表示已取得结果，请检查返回状态。
- `inbox` 默认只读本机。`--refresh` 请求补查，断网期间可能仍为上次状态。查看回执后，使用对应的 `id` 和 `eventKey` 标为已读。事件已变化时重新查看，避免将新问题误标为已读。
