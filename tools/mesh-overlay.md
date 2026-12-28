# Mesh 内部版升级核验

在保留 55cbc49 和 0f84bee 两个 Git 对象的可信仓库根目录运行，使用 Node 22.10+ 和 Git。升级前后各查一次，指定实际发布目录。先确认 root 和 modules 指向预期位置，尤其注意 node_modules 可能联接到桌面配置，多个 release 共享同一运行副本。

```powershell
$release = Join-Path $env:USERPROFILE '.dsh-mesh\releases\0f84bee'
node tools/mesh-overlay.mjs $release check
```

默认只读。退出 0 表示一致，2 表示有已知覆盖，3 表示含未知冲突，1 表示路径、参数、Git 对象或读写错误。还须保留目标提交 `c9ed53e`。检查覆盖 55cbc49 至 c9ed53e 改过的 host/lib、node/src、node/scripts 和进度脚本。完整嵌套安装检查 71 项。若嵌套包缺失或目录为空，仅在 Node 确实从顶层解析依赖时检查 49 项。工具从 Git 对象读取目标内容，接受原内部版本及已知进度脚本摘要。比较忽略 CRLF 与 LF 差异。清单外文件不在此基线内。普通 npm 包可能缺少内部版所需依赖，应先核查完整安装，禁止强行重放冲突项。

只有已知旧内容、基线新增文件缺失或进度脚本退回短编号版时才允许重放。缺目录、内部链接、未知新代码需先人工复核和移植。确认目标可信、版本兼容，确保升级器和其他写入者已退出。仅在获准变更后执行下列命令，将占位值换为上一步结果。

```powershell
node tools/mesh-overlay.mjs $release apply '<check 输出的 plan>'
node tools/mesh-overlay.mjs $release check
node tools/mesh-overlay.mjs $release restore '<apply 输出的 backup>'
```

最后一行只用于回退。plan 绑定真实目录和差异摘要。工具先在 release 根写入 `.mesh-overlay-<backup>.json`，再逐文件替换和回读校验。保存 backup 摘要和原发布目录，恢复会校验备份、路径与现状，移除重放新增文件并恢复原始字节。硬链接通过替换目录项断开，不恢复链接关系或 ACL。写入异常时尝试回滚，进程中断后可用备份文件名中的摘要恢复。禁止并发写入，整批操作不具备跨文件原子性。校验只说明文件内容，未验证运行进程加载状态。工具不会重启服务。

夹具测试使用 `node --test tools/mesh-overlay.test.mjs`，仅在临时目录写入。
