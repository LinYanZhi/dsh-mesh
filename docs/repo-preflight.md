# 跨机 Git 只读预检

派单前在发起端运行 `dsh-mesh repo preflight --args-file FILE`。用本机和已配对执行机各自允许访问的绝对目录替换示例路径。以下 JSON 使用类 Unix 路径，Windows 可写盘符加正斜杠。

```json
{
  "local": "/work/project",
  "remote": "/work/project",
  "peer": "worker",
  "localRef": "HEAD",
  "remoteRef": "HEAD",
  "maxCommits": 200,
  "deep": false,
  "dependencies": [
    { "name": "模型服务", "location": "external", "available": true },
    { "name": "构建目录", "location": "target", "available": true }
  ]
}
```

本地编排器只向指定节点调用 `repo_inspect`。两端使用支持 `--no-lazy-fetch` 的 Git，禁用可选写锁和自动取回缺失对象。预检不运行远端 shell、不切换分支、不更新引用，也不自动派单。节点 ACL 和角色均须允许 `repo_inspect`，查看关联任务还需 `delegate_list`。自定义权限按原设置生效。

## 阅读结果

- `relation` 的 `identical`、`local_ahead`、`remote_ahead`、`diverged` 比较指定提交。`mergeBase` 是共同祖先，`localOnly` 和 `remoteOnly` 列出独有提交。`branch` 与 `upstream` 对应实际检出分支，即使选了其他 ref 也不改变检出状态。
- `unknown` 时先看 `unknownReason`。每端默认读取最近 200 个提交，单页上限 500。出现 `window_exhausted` 时可显式启用 `deep`，按页扩展至每端最多 5000 个提交。仅翻页读取父子关系，不传 Git 对象。浅历史、多条未消解的共同边界、对端离线、权限拒绝和引用变化都不能据此断言双方一致。
- `pathOverlap` 比较共同祖先至指定提交的净变化以及两端当前工作树的脏路径。相交仅供审查，不能认定合并冲突。每个工作树最多展示 200 个脏路径，`overlapLimited` 提示截断。子模块内部变化不纳入统计。
- `worktreeWarnings` 指出存在额外工作树、可见范围受限或发现关联委派的端。每端最多检查 32 个工作树，受限目录不返回路径。`dirty: null` 表示无法确认该工作树状态。`activeDelegations: null` 表示权限不足、任务目录不可读或超过扫描上限，不能推断没有在办任务。
- `offline.status` 只评估所声明的依赖。任何依赖位于 `initiator` 或显式不可用，结果为 `blocked`。当所有依赖均在 `target` 或 `external` 且标为可用时，结果为 `ready`。缺少声明、位置未知或可用性未证实时为 `unknown`。请先核实模型、代理、文件和服务的真实位置及可用性。该字段不主动联网测试，也不能单独证明派单已启动或可以合盖。

在仓库根运行 `node --test packages/dsh-mesh-node/test/repo-preflight.test.mjs`。测试在临时目录使用真实 Git，并在进程内调用对端工具处理函数，不涉及真实设备。
