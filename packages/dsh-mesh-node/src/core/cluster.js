/**
 * Cluster view (M7 step 4).
 *
 * A single read-only snapshot of everything this node can currently reach:
 * - local: every DSH instance behind a host bridge (id / pid / tool count / live agents)
 * - remote: every paired peer's `/health` (version / tools / uptime / TLS pin)
 *
 * The point is to answer "is the cluster healthy, and if not, which hop is broken"
 * from one call, instead of hand-running `host status` plus curl on each peer.
 * Nothing here mutates state; all probes are bounded by `timeoutMs`.
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createHostClient, hostInstances } from './host-agent.js'
import { MESH_VERSION } from './config.js'
import { callPeerTool } from './peer-client.js'
import { remoteEndpoint } from './remote-peer.js'
import { fingerprintOfSocket, normalizeFingerprint } from './tls.js'

const DEFAULT_TIMEOUT_MS = 4000

function normalizeUrl(url) {
  return String(url || '').replace(/\/+$/, '')
}

/**
 * A peer can be marked as expected-offline (e.g. an old machine on a manual tunnel
 * that is normally powered off). It should show up as WARN, never turn the whole
 * network verdict into DOWN or trigger the alert task.
 */
export function expectedOfflineReason(peer) {
  const raw = peer?.expectedOffline ?? peer?.expected_offline
  if (raw === true) {
    const note = peer?.expectedOfflineReason ?? peer?.expected_offline_reason ?? peer?.maintenance ?? peer?.note
    return typeof note === 'string' && note.trim() ? note.trim() : 'marked expectedOffline'
  }
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  return null
}

/**
 * Normalize the MCP `mesh_self` payload used to probe relay peers. The payload nests
 * identity under `mesh` ({name, version}) and host facts under `host`, while the old
 * relay probe read top-level `version`/`name` → every healthy relay peer reported
 * version `-` and `verify` always failed its mesh-version check.
 */
export function normalizeRelayMeshSelf(body) {
  const mesh = body?.mesh && typeof body.mesh === 'object' ? body.mesh : body && typeof body === 'object' ? body : {}
  const host = body?.host && typeof body.host === 'object' ? body.host : {}
  const tools = Array.isArray(body?.tools) ? body.tools.length : typeof body?.tools === 'number' ? body.tools : null
  return {
    version: typeof mesh.version === 'string' ? mesh.version : null,
    node: typeof mesh.name === 'string' ? mesh.name : typeof body?.name === 'string' ? body.name : null,
    tools,
    pid: host.pid ?? body?.pid ?? null,
    uptimeSec: host.processUptimeSec ?? host.uptimeSec ?? body?.uptimeSec ?? null
  }
}

function normalizePeerHealth(body) {
  if (!body || body.service !== 'dsh-mesh') {
    return { error: { code: 'E_PEER_BAD_RESPONSE', message: 'peer /health did not identify as dsh-mesh' } }
  }
  return {
    version: body.version,
    node: body.node,
    tools: body.tools,
    pid: body.pid ?? null,
    uptimeSec: body.uptimeSec,
    tls: body.tls === true,
    tunnels: body.tunnels || null,
    pairing: body.pairing ? { enabled: body.pairing.enabled === true, codeActive: body.pairing.codeActive === true } : null
  }
}

/**
 * Probe one paired peer over HTTPS. Uses TOFU pinning (peers store the cert
 * fingerprint captured at pairing time): the trust chain is not judged, the
 * certificate is read off the socket and compared against the stored pin.
 */
function probePeerDirect(peer, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = normalizeUrl(peer?.url)
  const expected = peer?.certFingerprint ? normalizeFingerprint(peer.certFingerprint) : null
  return new Promise((resolve) => {
    let settled = false
    const startedAt = Date.now()
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ id: peer?.id || null, name: peer?.name || null, url: base, ...value })
    }
    if (!base) {
      return finish({ up: false, latencyMs: 0, error: { code: 'E_PEER_BAD_RESPONSE', message: 'peer has no url' } })
    }

    const isHttps = base.startsWith('https:')
    const request = isHttps ? httpsRequest : httpRequest
    const options = { method: 'GET', agent: false, headers: { accept: 'application/json' } }
    if (isHttps) options.rejectUnauthorized = false

    const req = request(`${base}/health`, options, (res) => {
      // Grab the certificate *inside* the response callback: by the time `end`
      // fires the socket may already be gone (same trap as company-check.mjs).
      let got = null
      if (isHttps) {
        try {
          got = fingerprintOfSocket(res.socket)
        } catch {
          got = null
        }
      }
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const latencyMs = Date.now() - startedAt
        const text = Buffer.concat(chunks).toString('utf8')
        let body
        try {
          body = JSON.parse(text)
        } catch {
          return finish({
            up: false,
            latencyMs,
            fingerprint: got,
            fingerprintMatch: got && expected ? normalizeFingerprint(got) === expected : null,
            error: { code: 'E_PEER_BAD_RESPONSE', message: `peer /health returned non-JSON (${res.statusCode})` }
          })
        }
        const match = got && expected ? normalizeFingerprint(got) === expected : null
        if (res.statusCode !== 200) {
          return finish({
            up: false,
            latencyMs,
            status: res.statusCode,
            fingerprint: got,
            fingerprintMatch: match,
            error: { code: 'E_PEER_BAD_RESPONSE', message: `peer /health returned ${res.statusCode}` }
          })
        }
        if (match === false) {
          const health = normalizePeerHealth(body)
          return finish({
            up: true,
            latencyMs,
            fingerprint: got,
            fingerprintMatch: false,
            ...health,
            error: {
              code: 'E_PEER_PIN_MISMATCH',
              message: 'peer certificate does not match the fingerprint stored at pairing time — refuse to trust it'
            }
          })
        }
        const health = normalizePeerHealth(body)
        return finish({ up: !health.error, latencyMs, fingerprint: got, fingerprintMatch: match, ...health })
      })
    })
    const timer = setTimeout(() => {
      try {
        req.destroy(new Error('timeout'))
      } catch {
        /* ignore */
      }
      finish({
        up: false,
        latencyMs: Date.now() - startedAt,
        error: { code: 'E_PEER_TIMEOUT', message: `peer did not answer within ${timeoutMs} ms` }
      })
    }, timeoutMs)
    req.on('error', (error) => {
      finish({
        up: false,
        latencyMs: Date.now() - startedAt,
        error: {
          code: error?.code === 'ECONNRESET' || error?.code === 'ECONNREFUSED' ? 'E_PEER_OFFLINE' : 'E_PEER_TLS',
          message: `${base} unreachable (${error?.code || error?.message || error})`,
          detail: error?.code || null
        }
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
    req.end()
  })
}

/**
 * Probe one paired peer. Relay peers must be probed over MCP (`mesh_self`),
 * because their URL is a relay controller path whose `/health` is not served by
 * the relay — probing `${base}/health` there always yields E_PEER_BAD_RESPONSE
 * and makes healthy relay devices look offline in the topology UI.
 */
export async function probePeer(peer, options = {}) {
  if (peer?.transport === 'remote') {
    const { id, name, transport, remoteDeviceId, instance } = peer
    const report = { id, name, transport, remoteDeviceId, instance, fingerprint: null, fingerprintMatch: null }
    const start = Date.now()
    try {
      const target = remoteEndpoint(peer, 'health', options)
      const health = normalizePeerHealth(await (await target.fetch(target.url)).json())
      return { ...report, ...health, up: !health.error, latencyMs: Date.now() - start }
    } catch (error) {
      return { ...report, up: false, latencyMs: Date.now() - start, error: { code: error.code || 'E_PEER_BAD_RESPONSE', message: 'Remote health check failed' } }
    }
  }
  const base = normalizeUrl(peer?.url)
  if (base.includes('/relay/node/')) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    // Relay MCP does a full initialize + tools/call and is slower than /health,
    // especially when clusterReport probes every peer concurrently. Give it a
    // bounded larger window so healthy devices are not reported as down.
    const relayTimeoutMs = Math.max(timeoutMs * 2, 8000)
    const startedAt = Date.now()
    try {
      const out = await callPeerTool(peer, { tool: 'mesh_self', args: {}, timeoutMs: relayTimeoutMs })
      const text = out?.result?.content?.find?.((block) => block && block.type === 'text')?.text || '{}'
      let body = {}
      try { body = JSON.parse(text) } catch { body = {} }
      if (out?.ok === false || body?.code || body?.error) {
        const code = body?.code || body?.error?.code || 'E_PEER_BAD_RESPONSE'
        return {
          id: peer?.id || null,
          name: peer?.name || null,
          url: base,
          up: false,
          relay: true,
          latencyMs: Date.now() - startedAt,
          fingerprint: null,
          fingerprintMatch: null,
          error: { code, message: body?.message || body?.error?.message || `relay mesh_self failed: ${code}` }
        }
      }
      const info = normalizeRelayMeshSelf(body)
      return {
        id: peer?.id || null,
        name: peer?.name || null,
        url: base,
        up: true,
        relay: true,
        latencyMs: Date.now() - startedAt,
        ...info,
        fingerprint: null,
        fingerprintMatch: null,
      }
    } catch (error) {
      const message = String(error?.message || error)
      const code = error?.code === 'E_PEER_TIMEOUT' || /timeout/i.test(message) ? 'E_PEER_TIMEOUT'
        : error?.code === 'ECONNRESET' || error?.code === 'ECONNREFUSED' ? 'E_PEER_OFFLINE'
        : 'E_PEER_BAD_RESPONSE'
      return {
        id: peer?.id || null,
        name: peer?.name || null,
        url: base,
        up: false,
        relay: true,
        latencyMs: Date.now() - startedAt,
        fingerprint: null,
        fingerprintMatch: null,
        error: { code, message },
      }
    }
  }
  return probePeerDirect(peer, options)
}

/**
 * Probe one local DSH instance through its host bridge.
 *
 * Liveness is decided by /host/ping only. The telemetry endpoints (/host/self,
 * /host/tools, /host/agents) depend on engine APIs that differ per host (the
 * phone's dsh-go engine has no ctx.tools.schemas, and an old bridge plugin
 * turns that into E_INTERNAL). A telemetry failure must not mark a live
 * instance down: keep `up: true`, report whatever was collected, and list the
 * failed endpoints in `probeErrors` so callers can surface the real problem.
 */
export async function probeInstance({ config, home, log, entry, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const startedAt = Date.now()
  const base = { id: entry.id, label: entry.label || entry.id, url: entry.url, profileDir: entry.profileDir || '' }
  let client
  try {
    client = createHostClient({ config, home, log, instance: entry.id })
  } catch (error) {
    return {
      ...base,
      up: false,
      latencyMs: Date.now() - startedAt,
      error: { code: error?.code || 'E_HOST_OFFLINE', message: error?.message || String(error) }
    }
  }
  const ping = typeof client.pingInfo === 'function' ? await client.pingInfo() : { ok: await client.ping(), plugin: null }
  if (!ping.ok) {
    return {
      ...base,
      up: false,
      latencyMs: Date.now() - startedAt,
      error: ping.error || { code: 'E_HOST_OFFLINE', message: `host bridge at ${base.url} did not answer /host/ping` }
    }
  }
  const [selfRes, toolsRes, agentsRes] = await Promise.allSettled([client.self(), client.tools(), client.agents()])
  const probeErrors = []
  const markFailed = (endpoint, result) => {
    if (result.status !== 'rejected') return
    const error = result.reason
    probeErrors.push({ endpoint, code: error?.code || 'E_HOST_ERROR', message: error?.message || String(error) })
  }
  markFailed('/host/self', selfRes)
  markFailed('/host/tools', toolsRes)
  markFailed('/host/agents', agentsRes)
  const self = selfRes.status === 'fulfilled' ? selfRes.value : null
  const tools = toolsRes.status === 'fulfilled' ? toolsRes.value : null
  const agents = agentsRes.status === 'fulfilled' ? agentsRes.value : null
  const toolList = tools?.tools || []
  const agentList = agents?.agents || []
  return {
    ...base,
    up: true,
    latencyMs: Date.now() - startedAt,
    plugin: self?.plugin || ping.plugin || null,
    hostname: self?.node?.hostname || null,
    platform: self?.node?.platform || null,
    pid: self?.node?.pid || null,
    toolCount: tools ? toolList.length : null,
    agents: agentList.map((agent) => ({ id: agent.id, status: agent.status, title: agent.title || '' })),
    runningAgents: agentList.filter((agent) => agent.status === 'running').length,
    ...(probeErrors.length ? { probeErrors } : {})
  }
}

/**
 * Probe this node's OWN serve endpoint (`/health`) — the hop every peer needs.
 * The host-bridge probes below only prove the DSH instances are up; when the
 * local mesh server dies they all still look fine and only the peers look
 * offline. Reported 2026-10-23: the company endpoint had been down ~3 days
 * while `self-update status --deep` read clean.
 */
export async function probeSelfEndpoint(config, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const node = config?.node || {}
  const scheme = node.tls?.enabled ? 'https' : 'http'
  const url = `${scheme}://${node.bind || '127.0.0.1'}:${node.port || 8124}`
  const probe = await probePeer({ id: 'self', name: 'self', url }, { timeoutMs })
  return {
    url,
    up: probe.up === true,
    version: probe.version || null,
    pid: probe.pid ?? null,
    tools: probe.tools ?? null,
    uptimeSec: probe.uptimeSec ?? null,
    error: probe.error || null
  }
}

/** Parse the JSON payload of an MCP tool result (remote tools return text content). */
function parsePeerToolPayload(result) {
  const block = result?.content?.[0]
  if (!block || block.type !== 'text') return null
  try {
    return JSON.parse(block.text)
  } catch {
    return null
  }
}

/**
 * Ask a paired peer for its OWN host instances through the MCP `host_instances`
 * tool, so the cluster view can show all machines' DSH instances in one place.
 * This is best-effort: a peer that denies the tool (or has no token) still gets
 * its /health row — we just record `instancesError` instead of failing the view.
 */
async function probePeerInstances(peer, timeoutMs, home) {
  if (!peer?.token) {
    return { error: { code: 'E_PEER_NO_TOKEN', message: 'peer has no outbound token in peers.json — cannot list its host instances' } }
  }
  try {
    const result = await callPeerTool(peer, { home, tool: 'host_instances', args: {}, timeoutMs })
    const body = parsePeerToolPayload(result.result)
    const rows = Array.isArray(body?.instances) ? body.instances : []
    return {
      instances: rows.map((row) => ({
        id: row.id,
        label: row.label || row.id,
        url: row.url,
        alive: row.alive === true
      }))
    }
  } catch (error) {
    return { error: { code: error?.code || 'E_PEER_CALL_FAILED', message: error?.message || String(error) } }
  }
}

/**
 * @param {{ probeSelf?: boolean }} options `probeSelf: true` additionally probes
 * this node's own serve endpoint, so a CLI running *outside* the server can tell
 * "my host bridges are fine" apart from "my node is actually serving peers".
 * Off by default: callers inside the server would only measure themselves, and
 * tests use `node.port = 0`.
 */
export async function clusterReport({ config, home, log, peers = [], timeoutMs = DEFAULT_TIMEOUT_MS, probeSelf = false } = {}) {
  const endpoint = probeSelf ? await probeSelfEndpoint(config, { timeoutMs }) : null
  const instances = []
  for (const entry of hostInstances(config)) {
    if (entry.enabled === false) continue
    instances.push(await probeInstance({ config, home, log, entry, timeoutMs }))
  }
  const peerReports = await Promise.all(
    peers.map(async (peer) => {
      const report = await probePeer(peer, { home, timeoutMs })
      const offlineReason = expectedOfflineReason(peer)
      if (offlineReason) report.expectedOffline = offlineReason
      if (report.up === true && !report.error) {
        const remote = await probePeerInstances(peer, timeoutMs, home)
        report.instances = remote.instances || []
        if (remote.error) report.instancesError = remote.error
      }
      return report
    })
  )

  const issues = []
  const warnings = []
  if (endpoint && !endpoint.up) {
    issues.push(`local endpoint ${endpoint.url} down: ${endpoint.error?.code || 'E_ENDPOINT_OFFLINE'}`)
  }
  for (const instance of instances) {
    if (!instance.up) issues.push(`instance ${instance.id} down: ${instance.error?.code || 'E_HOST_OFFLINE'}`)
    else if (instance.probeErrors?.length) {
      const codes = [...new Set(instance.probeErrors.map((item) => `${item.endpoint.replace('/host/', '')}=${item.code}`))]
      warnings.push(`instance ${instance.id} host telemetry degraded: ${codes.join(', ')} (${instance.probeErrors[0].message})`)
    }
  }
  for (const peer of peerReports) {
    if (peer.expectedOffline) {
      if (!peer.up) warnings.push(`peer ${peer.name || peer.id || peer.url} expected offline (${peer.expectedOffline}): ${peer.error?.code || 'E_PEER_OFFLINE'}`)
      continue
    }
    if (!peer.up) issues.push(`peer ${peer.name || peer.id || peer.url} down: ${peer.error?.code || 'E_PEER_OFFLINE'}`)
    else if (peer.fingerprintMatch === false) issues.push(`peer ${peer.name || peer.id} fingerprint mismatch`)
    else if (peer.instancesError) {
      issues.push(`peer ${peer.name || peer.id} host instances unavailable: ${peer.instancesError.code}`)
    }
  }

  // Flatten remote instances next to local ones so one call shows the whole
  // cluster (four DSH instances on two machines). `scope` says where a row lives.
  const localRows = instances.map((instance) => ({
    scope: 'local',
    id: instance.id,
    label: instance.label,
    up: instance.up === true,
    toolCount: instance.toolCount ?? null,
    pid: instance.pid ?? null
  }))
  const remoteRows = []
  for (const peer of peerReports) {
    for (const row of peer.instances || []) {
      remoteRows.push({
        scope: peer.name || peer.id,
        id: row.id,
        label: row.label,
        url: row.url,
        up: row.alive === true,
        remote: true,
        expectedOffline: Boolean(peer.expectedOffline)
      })
      if (row.alive !== true && !peer.expectedOffline) issues.push(`peer ${peer.name || peer.id} instance ${row.id} down`)
    }
  }

  const anyInstanceUp = instances.some((instance) => instance.up)
  const remoteAllAlive = remoteRows.every((row) => row.up === true || row.expectedOffline === true)
  const actionablePeers = peerReports.filter((peer) => !peer.expectedOffline)
  const allUp =
    (!endpoint || endpoint.up) &&
    instances.every((instance) => instance.up) &&
    actionablePeers.every((peer) => peer.up && peer.fingerprintMatch !== false) &&
    remoteAllAlive

  return {
    node: { version: MESH_VERSION, home, instances: instances.length, peers: peerReports.length },
    summary: { local: localRows.length, remote: remoteRows.length, total: localRows.length + remoteRows.length },
    endpoint,
    instances,
    remoteInstances: remoteRows,
    cluster: [...localRows, ...remoteRows],
    peers: peerReports,
    verdict:
      endpoint && !endpoint.up
        ? 'down'
        : instances.length === 0
          ? 'unknown'
          : allUp
            ? 'ok'
            : anyInstanceUp
              ? 'degraded'
              : 'down',
    issues,
    warnings
  }
}
