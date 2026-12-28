# 模型列表与分工提案

在本机 Mesh 的 `delegation.modelPool` 中配置候选列表。模型标识应从目标宿主的 `host_models` 读取。以下示例只展示字段格式。

```json
{
  "delegation": {
    "modelPool": [
      {"id":"builder","provider":"example","model":"code/v1","reasoning_effort":"high","roles":["dev"],"enabled":true}
    ],
    "roleDefaults": {"dev":"builder"}
  }
}
```

每项必须有唯一的 `id`、`provider` 和 `model`。省略 `reasoning_effort` 表示使用宿主默认强度。`roles` 为空时可参与任意角色的提案。`enabled` 默认开启。`label`、`costTier`、`notes` 可作本地备注，勿填写凭据。空列表保留旧派发行为，关闭列表中的全部条目会禁止按池选模的新委派。

每次分工前调用 `delegate_propose_division`，将每项任务、目标实例、模型、强度、选择理由和备选项展示给用户。这个工具只规划本节点的任务。跨节点提案由发起端分别查询已配对节点，不允许通过被委派节点中转。

```json
{
  "goal":"完成回归验证",
  "tasks":[{"role":"dev","task":"编写隔离测试","preferredModelId":"builder"}],
  "offlinePolicy":"continue-independent"
}
```

指定的候选优先于角色默认值。两者均未指定时按列表顺序推荐第一个符合条件的模型。指定项不可用时只展示备选，不替换或派发。`available` 表示目标目录声明支持该路由与强度，不能保证推理请求成功。`unverified` 表示目录不完整、不可达或缺少元信息。`unavailable` 表示无匹配项。确认后按 `selection` 精确派发至对应实例，重新核对回执。续接旧会话沿用原模型。

`continue-independent` 表示离线期间遇到问题可继续已授权的独立任务，`wait` 表示遇到待决问题暂停等待。执行方应将已确认的策略写入委派要求。两个选项都不授权自动换模、修改权限或部署。提案本身不启动会话，也不撤销执行权。
