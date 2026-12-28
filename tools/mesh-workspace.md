# 双机工作区核验

在 dsh-mesh 仓库根目录用 PowerShell 7 运行。两端需有 Node 22+、Git 和可信的 Windows Python 虚拟环境。对端需已允许 shell_run。只对可信工作区运行，探针会执行其中的 Python。节点别名须与主机名一致。

```powershell
$pair = 'laptop','worker-pc','D:/Code/example','D:/Code/example','28100'
$before = node tools/mesh-workspace.cjs check @pair
$before
$before | node tools/mesh-workspace.cjs finish @pair
node --test tools/mesh-workspace.test.cjs
```

参数依次为本机名、对端名、本机仓库根、对端仓库根、两端共同健康端口。末尾可追加 Python 相对路径，默认 backend/.venv/Scripts/python.exe。检查 GET /api/health 的 HTTP 2xx，不跟随跳转，不输出响应正文。两端分别执行 Python 检查版本和虚拟环境前缀，记录 Node 版本，版本差异供人工判断。

Git 仅使用本地缓存的上游引用，不 fetch。两端都需有分支、上游、零领先落后、干净工作树，且分支名、HEAD、上游名和提交相同。远端别名不同也会提示。dirty 列出 Git 状态及路径，不含文件正文，已脏文件再次编辑后状态可能不变。快照含路径，请妥善保管。

## 已获授权时发起新委托

仅 delegate 会真实投递。每次重新检查，通过后以对端目录新建会话。输入只接受 goal，以及可选的 scope、acceptance；其他字段直接拒绝，不再静默改写调用方的请求。三者去掉首尾空白后传给对端，workspace 固定为已验证的对端目录。任务描述会进入 CLI 参数，禁止包含密钥。下例将回执保留在当前 PowerShell 变量中。

```powershell
$receipt = @{ goal = '在目标仓库执行已约定的只读检查并报告结果' } | ConvertTo-Json | node tools/mesh-workspace.cjs delegate @pair
$receipt
# 工作结束后使用同一回执
$receipt | node tools/mesh-workspace.cjs finish @pair
```

delegate 不把一次 RPC 返回当作已接管任务。它要求回执含合法 taskId、非空 conversationId/sessionId/instance/requestPath、workspace 与已核验目录一致、createdSession=true、delivery.kind=prompt 且 accepted=true、verification.started=true；随后只读查询 delegate_status，确认同一 taskId 和有效状态，并写入 peerTaskState。issues 中的 receipt-*、duplicate-task、not-fresh-session、delivery-unconfirmed、start-unconfirmed 或 verify-status 均为未通过，不能当作新任务已启动。

对端按同一 goal 防重时，回执可能是旧的未终态任务，本工具报 duplicate-task 并保留 taskId，但不会再派一单。出现投递后通信异常、verify-status 或其它回执问题时，不自动重试 delegate；有 taskId 时先查 delegate_status/delegate_list，核对任务号和目录，没有可靠任务号时停下来人工确认，避免重复投递。对端已有的 fresh-session 防重窗口不是分布式锁，两个不同 goal 的并发调用或“检查后、调用前”的仓库变化仍可能发生。

finish 必须带上 delegate 输出（或同一 config 下同形的报告），至少含 taskId、config 和两端 source/target 快照；缺少任务号、config 不一致或没有快照会在采样和访问对端前失败。它先查 delegate_status，仅接受 taskId 相同且属于已知状态集合的响应；响应缺失、任务号不符或未知状态返回 status-invalid、task-not-done，不把该轮写为验收快照。仅 state=done 通过任务状态门禁，其余状态继续等待后重试。changed 逐端列出相对初始快照的变化字段，具体路径对照前后 dirty。源文件变动即使符合预期也需复核。检查和发送之间无锁。

退出码 0 表示核验通过，2 表示 issues 需处理，1 表示输入、采样或通信失败。核验通过不等于任务内容已验收，仍需人工或上层审查 changed 和任务回执。此工具不提交、不推送、不部署、不修改 ACL，不影响直接调用原有 Mesh 接口。可复用的版本化交付仍应以共同提交、干净工作树或带 SHA-256 的发布清单为准，不能靠临时改远端文件。
