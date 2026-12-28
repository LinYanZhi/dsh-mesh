# dsh-mesh 独立工作区

本仓维护节点通信、宿主桥接、跨机委托、文件传输和运维工具。政策筛选、OCR 质量门禁和业务目录规则留在调用方仓库。跨仓问题先用最小通用样例定位责任层。

## 开工与验收

1. 在仓库根执行 `git status -sb`、`git remote -v`，确认工作区、已有改动和远端归属。只暂存本任务涉及的路径。独立维护计划见[版本路线图](docs/ROADMAP.md)。
2. 改协议、工具或连接生命周期前，按[架构说明](docs/ARCHITECTURE.md)定位两端入口。修缺陷先写能复现的测试。使用根包和相关子包声明的运行环境。
3. 从仓库根运行下列 PowerShell 回归。涉及其他包时补跑相应测试。交付时分别说明源码测试、安装文件核验和真实进程验证，注明未覆盖项。

```powershell
node --test 'tools/mesh-*.test.*' packages/dsh-mesh-node/test/delegation-report.test.mjs packages/dsh-mesh-node/test/peer-bridge-recovery.test.mjs packages/dsh-mesh-node/test/server-concurrency.test.mjs packages/dsh-mesh-node/test/session-history.test.mjs
git diff --check
```

- 跨机派单先做[工作区预检](tools/mesh-workspace.md)。需要唤醒来源会话时按[委托回报](docs/delegation-report.md)登记，疑似停滞时查[进度与心跳](tools/mesh-progress.md)。
- 改动落在源码仓。内部版安装前后按[发布核验](tools/mesh-overlay.md)检查真实加载路径、差异和备份。未知差异先核对来源。发布、推送和重启按用户授权范围执行。
- 安装公开版查[代理安装指南](docs/INSTALL-FOR-AGENTS.md)。以下命令以 web profile 为例，操作前确认实际目标，避免覆盖内部版。

## Quick path (installing on a DSH host)

```sh
# 1. check prerequisites
node --version                 # compare with package.json engines
dsh --version

# 2. install the bundle into the user's profile
dsh plugin --profile web add @linyanzhi/dsh-mesh

# 3. verify package files landed
ls ~/.dsh/profiles/web/node_modules | grep dsh-mesh

# 4. restart the DSH instance (ask the user first), then check the left-sidebar **AI 网络** page

# 5. verify host bridge + nodes from the global CLI
dsh-mesh host status
dsh-mesh cluster status
```

Windows uses the same commands (PowerShell); profile path is `$env:USERPROFILE\.dsh\profiles\web`.

## Hard rules

- **Never print tokens/pairing codes into chat** unless the user explicitly asks; write them to files instead.
- **Never enable desktop control (`pcControl`) without explicit user consent** — it is off by default.
- **Ask before restarting DSH**; never kill unrelated processes.
- Never commit `~/.dsh-mesh/` (config, secrets, audit) to any repository.
- If a step fails twice, stop and report the exact error.

## Permissions & roles (never hand-edit ACLs)

Tokens use **role capability packs** instead of per-tool allowlists:

| Role | Capabilities | Default use |
|---|---|---|
| `observer` | read-only status/files/git/logs + delegation list | watch-only nodes |
| `controller` | observer + `delegate*` + `host_session_create/prompt` + `pc_*` desktop control | phones / nodes that initiate delegation |
| `operator` | controller + `file_write_chunk` (file transfer writes) | explicitly authorized operators |
| `node` | inherit the node ACL (legacy-compatible) | normal PC nodes |
| `admin` | reserved; equals node today (real escalation still needs node ACL change) | explicit admin ops |

- Roles only **narrow** the node ACL (intersection); they can never exceed it.
- `controller` intentionally **excludes** `host_call`, `service_restart`, `mesh_config_patch`, `plugin_install`, `fs_write`, `shell_run`. Dangerous cross-machine work must be delegated to the target machine's AI (which runs locally), never auto-granted.
- Enrollment: `dsh-mesh pair --code --role controller` → the peer redeems the code and receives that role; the peer cannot pick its own role.
- Inspect / migrate: `dsh-mesh token list`, `dsh-mesh token migrate-roles [--yes]` (auto-infers observer/controller/node from legacy ACLs, backs up `secrets.json` first, keeps custom ACLs).
- If a call returns `E_DENIED`, do **not** retry in a loop: either switch the token role or delegate the action to the target machine's AI.

## File transfer (quota-limited)

- `file_read_chunk` / `file_write_chunk` move base64 chunks: **4 MB per chunk, 256 MB per file, 2 GB per day** by default (`config.transfer`).
- `file_hash` (sha256) and `transfer_usage` verify and report usage. Prefer LAN/direct links; relay bandwidth is limited.
- `find_files` uses Everything `es.exe` when present, else `fd`; `search_text` uses `ripgrep`; `tool_inventory` lists what the node has.

## Verify after install

```sh
dsh-mesh host status            # host bridge alive inside DSH
dsh-mesh host tools --instance dsh0
```

Web UI check: left-sidebar **AI 网络** page visible, LAN onboarding card opens, no console errors. The server-side route `GET /api/dsh-mesh/status` on the DSH web port should return JSON with `"ok": true`.

## Repo conventions

- Do not add secrets, personal paths, private IPs or credentials to this repository.
- License: MIT.
