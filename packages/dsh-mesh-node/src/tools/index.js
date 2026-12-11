import { buildCore } from './core.js'
import { buildFs } from './fs.js'
import { buildFiles } from './files.js'
import { buildGit } from './git.js'
import { buildShell } from './shell.js'
import { buildTasks } from './tasks.js'
import { buildChannel } from './channel.js'
import { buildHost } from './host.js'
import { buildRepair } from './repair.js'
import { buildRepairFs } from './repair-fs.js'
import { buildCluster } from './cluster.js'
import { buildDelegate } from './delegate.js'
import { buildSessionHistory } from './session-history.js'
import { buildSessionRegistry } from './session-registry.js'
import { buildConfigPatch } from './config-patch.js'
import { buildAlerts } from './alerts.js'
import { buildControl } from './control.js'
import { buildControlApps } from './control-apps.js'
import { buildControlPath } from './control-path.js'
import { buildSakura } from './sakura.js'
import { denied, internal, notFound } from '../core/result.js'
import { short } from '../core/util.js'

/** Every tool spec for this node, built against the current context. */
export function buildAll(ctx) {
  return [
    ...buildCore(ctx),
    ...buildFs(ctx),
    ...buildFiles(ctx),
    ...buildGit(ctx),
    ...buildShell(ctx),
    ...buildTasks(ctx),
    ...buildChannel(ctx),
    ...buildHost(ctx),
    ...buildRepair(ctx),
    ...buildRepairFs(ctx),
    ...buildCluster(ctx),
    ...buildDelegate(ctx),
    ...buildSessionHistory(ctx),
    ...buildSessionRegistry(ctx),
    ...buildConfigPatch(ctx),
    ...buildAlerts(ctx),
    ...buildControl(ctx),
    ...buildControlApps(ctx),
    ...buildControlPath(),
    ...buildSakura(ctx)
  ]
}

export function toolNames(ctx) {
  return buildAll(ctx).map((spec) => spec.name)
}

/** Deny-by-default ACL: `deny` wins over `allow`. */
export function isAllowed(config, name) {
  const acl = config?.acl || {}
  if ((acl.deny || []).includes(name)) return false
  return (acl.allow || []).includes(name)
}

/**
 * Narrow the node-wide config by a per-token ACL (from secrets.json).
 * `allow` = intersection with the node-wide list (a peer can never gain a tool);
 * `deny` = union (a peer-specific denial always wins); `fsRoots` may only narrow.
 */
export function applyPeerAcl(config, peerAcl) {
  if (!peerAcl) return config
  const base = config?.acl || {}
  const baseAllow = base.allow || []
  const peerAllow = Array.isArray(peerAcl.allow) ? peerAcl.allow : null
  const allow = peerAllow ? baseAllow.filter((name) => peerAllow.includes(name)) : baseAllow
  const deny = [...new Set([...(base.deny || []), ...((peerAcl.deny || []))])]
  const fsRoots = Array.isArray(peerAcl.fsRoots) && peerAcl.fsRoots.length > 0 ? peerAcl.fsRoots : base.fsRoots
  return { ...config, acl: { ...base, allow, deny, fsRoots } }
}

/**
 * The single execution path for every tool call, whether it comes from a peer over MCP
 * or from the local job queue. Applies ACL, audits the attempt, and converts thrown
 * errors into structured E_INTERNAL results so a peer always gets an answer.
 */
// 只读轮询工具的结果缓存：同一 peer + 工具 + 参数在 TTL 内直接返回，避免重复付「重建 72 个工具」的成本。
// 2026-12-09 实测：其他节点轮询 mesh_self/host_self/host_instances ≈1.25 次/秒，每次 116ms CPU（单核 14%~70%）。
// 只缓存成功结果；ACL 检查仍然每次执行（配置热加载要即时生效）。TTL=0 可关（MESH_POLL_CACHE_MS=0）。
const POLL_CACHE_TTL_MS = Math.max(0, Number(process.env.MESH_POLL_CACHE_MS ?? 2000)) || 0
const POLL_CACHE_TOOLS = new Set(['mesh_self', 'host_self', 'host_instances', 'host_sessions', 'cluster_status', 'mesh_health', 'channel_agents'])
const pollCache = new Map()
function pollCacheGet(key) {
  if (POLL_CACHE_TTL_MS <= 0) return null
  const hit = pollCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > POLL_CACHE_TTL_MS) {
    pollCache.delete(key)
    return null
  }
  return hit.result
}
function pollCacheSet(key, result) {
  if (POLL_CACHE_TTL_MS <= 0) return
  if (pollCache.size > 500) pollCache.clear()
  pollCache.set(key, { at: Date.now(), result })
}

export async function dispatch(ctx, name, args = {}, { signal, jobId } = {}) {
  const specs = buildAll(ctx)
  const spec = specs.find((s) => s.name === name)
  if (!spec) return notFound(`unknown tool: ${name}`)
  return runSpec(ctx, spec, name, args, { signal, jobId })
}

/**
 * 执行一个已解析的 tool spec（2026-12-09 拆出）：注册路径直接传 spec，避免每次调用都 buildAll(ctx)
 * 重新构造 72 个工具（含 zod schema）——实测那是 mesh serve 每请求最大的一笔 CPU。
 */
async function runSpec(ctx, spec, name, args = {}, { signal, jobId } = {}) {
  const config = ctx.getConfig()
  if (!isAllowed(config, name)) {
    await ctx.audit({ peer: ctx.peerId, tool: name, ok: false, code: 'E_DENIED', jobId, args: Object.keys(args || {}) })
    return denied(`${name} is not allowed by local ACL`, { allow: config.acl?.allow || [] })
  }
  const started = Date.now()
  const cacheKey = POLL_CACHE_TOOLS.has(name) ? `${ctx.peerId || '-'}|${name}|${JSON.stringify(args || {})}` : null
  if (cacheKey) {
    const cached = pollCacheGet(cacheKey)
    if (cached) {
      await ctx.audit({ peer: ctx.peerId, tool: name, ok: true, ms: 0, code: 'CACHED', jobId, args: Object.keys(args || {}) })
      return cached
    }
  }
  try {
    const result = await spec.handler(args, { signal, jobId, peerId: ctx.peerId })
    if (cacheKey && result && !result.isError) pollCacheSet(cacheKey, result)
    await ctx.audit({
      peer: ctx.peerId,
      tool: name,
      ok: !result?.isError,
      code: result?.isError ? 'E_TOOL' : undefined,
      ms: Date.now() - started,
      jobId,
      args: Object.keys(args || {})
    })
    return result
  } catch (error) {
    await ctx.audit({
      peer: ctx.peerId,
      tool: name,
      ok: false,
      code: 'E_INTERNAL',
      ms: Date.now() - started,
      jobId,
      message: short(error?.message || error)
    })
    return internal(`${name} failed: ${short(error?.message || error)}`)
  }
}

/** Register every tool on an McpServer; each callback funnels through dispatch(). */
export function registerTools(server, ctx) {
  for (const spec of buildAll(ctx)) {
    server.registerTool(
      spec.name,
      { title: spec.title, description: spec.description, inputSchema: spec.inputSchema },
      async (args, extra) => runSpec(ctx, spec, spec.name, args, { signal: extra?.signal })
    )
  }
  return server
}

