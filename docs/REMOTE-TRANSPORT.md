# Mesh 同账号设备互通

本次交付为 Mesh 0.3.59 本地候选包。配套 Host 0.0.6、Node 0.0.25 和 Autostart 0.0.15。四个 npm 包一起使用。尚未发布到 npm。压缩包不含 Remote、DSH、本机配置或账号凭据。

## 设备接入

1. 两端启用提供 `plugin.stream.v1` 的 ds-harness-remote 0.6.13，登录同一账号。目标端启用 Host，发起端启用 Client。仅安装 0.6.12 时无法使用本通道。Mesh 服务必须能从本机回环访问。
2. 在目标端 Remote 的「第三方插件授权」中，为 `dsh-mesh-host` 开启 `stream dsh-mesh/stream`。在「AI 网络 → Remote 同账号设备」选择配对权限，生成一次性配对码。默认允许控制与委派，传文件到对方需要选择允许写入文件的角色。角色仍受目标节点 ACL 和文件目录限制。
3. 在发起端刷新设备，选中在线设备与本机实例，输入不与现有节点冲突的别名和目标端的配对码。点击「Remote 配对」。需要反向发起任务时，交换两端做一次配对。
4. 确认拓扑显示 Remote，并用 `dsh-mesh peer tools --to <别名>` 检查工具。要在 DSH 暴露该节点的独立 MCP 工具，使用 `dsh-mesh peer patch --to <别名> --transport stdio` 生成配置并按已有流程加载。

CLI 也支持 `dsh-mesh peer remote-devices` 和 `dsh-mesh peer add-remote --device <设备ID> --instance <本机实例> --name <别名>`。配对码经标准输入传入并以 EOF 结束。推荐用面板的密码框，避免将配对码写进命令历史。

## 故障和边界

- 仅覆盖 Mesh 探测、配对和 MCP。没有通用网络代理。Remote 断开时不会切换到同名直连节点。保留原直连节点可以手动切回。
- 发起端未就绪时检查本机 Host 桥、Remote 版本、登录和 Client 模式。接收端就绪只表示端点已注册，目标机仍须授权。分享设备不会出现在列表中。
- 每个请求使用一条流。单次上传先限长收齐，响应分片返回。MCP 请求上限为 6 MiB，默认文件块为 4 MiB。高时延或中继链路建议减小块大小。写操作中断后先查任务或文件状态，避免重复提交。
- 停用时可在节点管理禁用 Remote 节点，并在目标端撤销对应 Mesh 令牌和 Remote 端点授权。不要在唯一管理链路上停用 Tailscale。

## 隔离验证

解压后在独立空目录中用 PowerShell 验证安装。不要在 DSH 的实际 profile 中执行。需要 Node.js 24 和 npm 依赖源或缓存。

```powershell
$packages = (Get-ChildItem -File *.tgz).FullName
npm install --prefix ./check --ignore-scripts --legacy-peer-deps @packages
npm ls --prefix ./check dsh-mesh-node dsh-mesh-host dsh-mesh-autostart
```

源码仓的 `tools/remote-contract.test.mjs` 通过 `MESH_REMOTE_SOURCE` 指向上游 0.6.13 源码根目录，`MESH_ESBUILD` 指向 esbuild 模块目录。用 `node --test tools/remote-contract.test.mjs` 运行。未设置源码目录时两项测试跳过。本次使用上游提交 `563ab63`。测试使用真实上游授权策略、流实现、Mesh HTTP 和 MCP，通过内存转交 RPC 帧，模拟设备列表和 DSH 会话。验证了委派投递和状态读取、4 MiB 文件往返及 SHA-256、撤权。未验证真实账号、跨网链路、真实模型执行、真实回报唤醒及浏览器渲染。
