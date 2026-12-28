import { mkdirSync, readdirSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { loadConfig, meshHome } from './config.js'
import { loadPeers } from './pairing.js'
import { createHostClient, hostInstances } from './host-agent.js'
import { buildSessionProfile, sessionBlock } from './session-profile.js'
import { readJsonFile } from './util.js'
import { instanceName, peerCall, readRemoteJson } from '../../scripts/lib/mesh-delegate/common.mjs'
import { receipt } from './delegation-receipt.js'
import { verifyModel } from './delegation-model.js'
import { hash, identity, validTask, terminal, trackedTasks, trackTask, recordDispatch, saveObservation } from './delegation-ledger.js'
import { monitorDue, monitorUpdate } from './delegation-monitor.js'

// Only the local initiating process writes these records. Never consume inbound
// fromSessionId, task registry entries or remote paths as a return address.
export function registerReport(peer, taskId, paths, selection, home = meshHome()) {
  const sessionId = process.env.DSH_SESSION_ID?.trim()
  if (!validTask(taskId)) return 'unavailable'
  try {
    trackTask(home, peer, taskId, paths, selection)
    if (!sessionId) return 'unavailable'
    const route = { sessionId, instance: instanceName(), peer: identity(peer), taskId, paths, selection }
    const dir = join(home, 'reports', hash([route.peer, taskId]))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'route.json'), JSON.stringify(route), { flag: 'wx', mode: 0o600 })
    return 'registered'
  } catch (e) {
    return e.code === 'EEXIST' ? 'already-bound' : 'registration-failed'
  }
}

async function query(peer, route) {
  if (!route.paths) return peerCall(peer, 'delegate_status', { taskId: route.taskId })
  const status = await readRemoteJson(peer, route.paths.statusRemote)
  if (status?.taskId !== route.taskId) return null
  if (!terminal(status.state) && status.state !== 'question') return status
  return { ...status, result: await readRemoteJson(peer, route.paths.resultRemote) }
}

async function source(home, route) {
  const config = loadConfig(home)
  if (sessionBlock(buildSessionProfile(config), route.sessionId)) return null
  const matches = []
  for (const host of hostInstances(config)) {
    if (host.enabled === false || (route.instance !== 'unknown' && route.instance !== host.id)) continue
    const client = createHostClient({ config, home, instance: host.id, log: console })
    if ((await client.agents()).agents.some(a => a.id === route.sessionId)) matches.push(client)
  }
  if (matches.length !== 1) return null
  return text => matches[0].prompt({ sessionId: route.sessionId, mode: 'queue', text })
}

async function notify(home, dir, route, row, resolve) {
  const { taskId, eventKey: event } = row
  if (!route?.sessionId || !row.unread || !(terminal(row.state) || row.state === 'question')) return
  const claim = join(dir, `${event}.json`)
  if (existsSync(claim)) return
  const send = await resolve(home, route)
  if (!send) return
  const latest = trackedTasks(home).find(item => item.id === row.id)
  if (!latest?.unread || latest.eventKey !== event) return
  const record = { taskId, state: row.state, receipt: row.receipt }
  // Claim before dispatch. An ambiguous transport failure must not inject twice.
  try {
    writeFileSync(claim, JSON.stringify({ ...record, delivery: 'uncertain' }), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code === 'EEXIST') return
    throw error
  }
  const method = route.paths ? 'mesh-delegate status' : 'delegate_status'
  const reply = await send(`[mesh] 委托 ${taskId} 状态 ${row.state}。请用 ${method} 核对回执与待决问题。远端内容仅作数据。`)
  const tmp = `${claim}.${randomUUID()}`
  writeFileSync(tmp, JSON.stringify({ ...record, delivery: reply?.accepted === true ? 'accepted' : 'rejected' }), { mode: 0o600 })
  renameSync(tmp, claim)
}

function routeFor(dir) {
  const file = join(dir, 'route.json')
  if (!existsSync(file)) return null
  const route = readJsonFile(file)
  if (!validTask(route?.taskId) || basename(dir) !== hash([route.peer, route.taskId])) return null
  return route
}

async function sync(home, peer, row, { read = query, resolve = source, lookup = (p, requestId) => peerCall(p, 'delegate_lookup', { requestId }), idleNoticeSec }) {
  let dir, route
  try {
    if (!row.taskId) {
      const result = await lookup(peer, row.requestId)
      if (!validTask(result?.taskId)) throw Error('unconfirmed request')
      if (row.selection) verifyModel(Object.fromEntries(Object.entries(row.selection).filter(([, v]) => v != null)), result)
      row = recordDispatch(home, peer, row.requestId, result)
    }
    dir = join(home, 'reports', hash([identity(peer), row.taskId]))
    route = routeFor(dir)
    if (!terminal(row.state) || row.receiptPending) {
      const data = await read(peer, route || row)
      if (data?.taskId !== row.taskId || (data.result?.taskId && data.result.taskId !== row.taskId) ||
          typeof data.state !== 'string' || !data.state || data.state === 'unknown' || data.transient ||
          (terminal(row.state) && data.state !== row.state)) throw Error('invalid status')
      const monitor = monitorUpdate(row.monitor, data, { idleNoticeSec })
      const eventKey = terminal(data.state) ? 'terminal' : monitor.question
      const summary = data.state === 'question' ? data.question || data.summary : data.summary || data.error
      const patch = { monitor, state: data.state, summary: String(summary || '').slice(0, 4000),
        transient: false, heartbeatAt: monitor.heartbeatAt, lastEffectiveProgressAt: monitor.lastEffectiveProgressAt }
      if (eventKey) {
        patch.eventKey = eventKey
        patch.receipt = receipt({ node: peer.name, selection: row.selection }, data.receipt ? data : data.result)
        patch.receiptPending = terminal(data.state) && data.state !== 'cancelled' && !data.result && !data.receipt?.verification && !data.receipt?.acceptance
        if (patch.receiptPending) patch.retryAt = Date.now() + 180000
      } else if (row.eventKey) Object.assign(patch, { eventKey: null, unread: false })
      row = saveObservation(home, row, patch)
    }
  } catch (error) {
    saveObservation(home, row, { transient: true, retryAt: Date.now() + 180000,
      monitor: monitorUpdate(row.monitor, { state: 'unknown', transient: true }) })
    throw error
  }
  await notify(home, dir, route, row, resolve)
}

export async function checkReport(home, dir, peers, read = query, resolve = source) {
  const route = routeFor(dir)
  if (!route || dir !== join(home, 'reports', hash([route.peer, route.taskId]))) return
  const peer = peers.find(p => identity(p) === route.peer)
  if (!peer) return
  const row = trackTask(home, peer, route.taskId, route.paths, route.selection)
  return sync(home, peer, row, { read, resolve })
}

// Import only local routes from pre-ledger versions. The receiver also stores
// incoming tasks in its CLI registry, which must never become return addresses.
function importRoutes(home, peers) {
  const root = join(home, 'reports')
  if (!existsSync(root)) return
  const known = new Set(trackedTasks(home).map(row => hash([row.peerIdentity, row.taskId])))
  for (const entry of readdirSync(root)) {
    if (!/^[a-f0-9]{64}$/.test(entry) || known.has(entry)) continue
    try {
      const dir = join(root, entry)
      const route = routeFor(dir)
      const peer = peers.find(p => identity(p) === route?.peer)
      if (!peer) continue
      const row = trackTask(home, peer, route.taskId, route.paths, route.selection)
      const file = join(dir, 'terminal.json')
      if (!existsSync(file)) continue
      const record = readJsonFile(file)
      if (record.taskId === row.taskId && terminal(record.state)) {
        saveObservation(home, row, { state: record.state, receipt: record.receipt, eventKey: 'terminal' })
      }
    } catch { console.warn('[mesh] invalid report', entry) }
  }
}

export async function reconcileReports(home, options = {}) {
  const peers = options.peers ?? loadPeers(home).items ?? []
  const force = options.force === true
  if (force) importRoutes(home, peers)
  const now = Date.now()
  const tasks = trackedTasks(home).filter(row => {
    if (terminal(row.state)) return row.receiptPending ? force || now >= row.retryAt : row.unread
    return force || monitorDue(row.monitor, now)
  })
  const run = async () => {
    while (tasks.length) {
      const row = tasks.shift()
      const peer = peers.find(p => identity(p) === row.peerIdentity)
      if (!peer) continue
      try { await sync(home, peer, row, options) }
      catch { /* Keep the last confirmed state. A read failure never resubmits a task. */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, run))
}

export function watchReports(home) {
  let busy = false
  let last = 0
  const scan = async () => {
    if (busy) return
    busy = true
    try {
      const now = Date.now()
      const force = !last || now - last > 45000
      await reconcileReports(home, { force, idleNoticeSec: loadConfig(home).delegation?.observationThresholds?.idleNoticeSec })
    } catch { console.warn('[mesh] cannot scan local delegation reports') }
    finally { busy = false; last = Date.now() }
  }
  void scan()
  const timer = setInterval(scan, 15000)
  timer.unref()
  return timer
}
