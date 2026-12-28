import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonFile } from './util.js'
import { updateRegistry } from '../../scripts/lib/mesh-delegate/common.mjs'

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const identity = peer => peer.transport === 'remote'
  ? hash([peer.id, peer.name, 'remote', peer.remoteDeviceId, peer.instance])
  : hash([peer.id, peer.name, peer.url, peer.certFingerprint])
export const validTask = id => typeof id === 'string' && /^T-[0-9]{12,14}-[a-f0-9-]{4,36}$/i.test(id)
export const terminal = state => ['done', 'failed', 'cancelled'].includes(state)

// Separate namespace: the legacy CLI indexes by taskId and also stores inbound tasks.
// Neither those entries nor remote data are trusted notification routes.
const directory = home => join(home, 'outbox')
function rows(home) {
  const file = join(directory(home), 'delegations.json')
  if (!existsSync(file)) return {}
  const data = readJsonFile(file)
  if (data?.version !== 1 || !data.tasks) throw Error('E_LEDGER_INVALID')
  return data.tasks
}
function edit(home, fn) {
  mkdirSync(directory(home), { recursive: true, mode: 0o700 })
  rows(home) // Never silently initialize over an unreadable file.
  let result
  updateRegistry(data => { result = fn(data.tasks) }, directory(home))
  return result
}
function fresh(peer, id) {
  return { id, peerIdentity: identity(peer), peerName: peer.name || peer.id, taskId: null, requestId: null,
    state: 'unknown', summary: '', receipt: null, unread: false, eventKey: null, createdAt: new Date().toISOString() }
}
export function beginRequest(home, peer, requestId, args) {
  if (typeof requestId !== 'string' || !requestId || requestId.length > 160) throw Error('E_INVALID_REQUEST_ID')
  const id = hash([identity(peer), 'request', requestId])
  const fingerprint = hash(Object.keys(args).sort().map(k => [k, args[k]]))
  return edit(home, tasks => {
    const existing = !!tasks[id]
    if (existing && tasks[id].fingerprint !== fingerprint) throw Error('E_REQUEST_MISMATCH')
    tasks[id] ??= { ...fresh(peer, id), requestId, fingerprint, workspace: args.workspace, instance: args.instance,
      selection: args.model ? { provider: args.provider, model: args.model, reasoning_effort: args.reasoning_effort } : undefined }
    return { ...tasks[tasks[id].aliasOf ?? id], requestId, existing }
  })
}
export function recordDispatch(home, peer, requestId, data) {
  const id = hash([identity(peer), 'request', requestId])
  if (data.requestId && data.requestId !== requestId) throw Error('E_REQUEST_MISMATCH')
  if (data.taskId && !validTask(data.taskId)) throw Error('E_TASK_MISMATCH')
  return edit(home, tasks => {
    const row = tasks[id]
    if (!row || (row.taskId && data.taskId && row.taskId !== data.taskId)) throw Error('E_TASK_MISMATCH')
    if (!data.taskId) return row
    // Goal-based peer dedupe may link a second request to the very same task.
    // Preserve its idempotency key but only schedule and acknowledge one record.
    const canonical = Object.values(tasks).find(item => item.id !== id && !item.aliasOf &&
      item.peerIdentity === row.peerIdentity && item.taskId === data.taskId)
    if (canonical) {
      row.aliasOf = canonical.id
      row.taskId = data.taskId
      return canonical
    }
    row.taskId = data.taskId
    row.remoteSessionId = data.sessionId ?? row.remoteSessionId
    row.instance = data.instance ?? row.instance
    row.workspace = data.workspace ?? row.workspace
    row.selection ??= data.selection
    row.verification = data.verification ?? row.verification
    if (!row.lastCheckedAt) row.state = 'submitted'
    return row
  })
}
export function trackTask(home, peer, taskId, paths, selection) {
  if (!validTask(taskId)) throw Error('E_TASK_MISMATCH')
  const id = hash([identity(peer), taskId])
  return edit(home, tasks => {
    const row = Object.values(tasks).find(item => !item.aliasOf && item.peerIdentity === identity(peer) && item.taskId === taskId)
    if (row) return row
    return tasks[id] = { ...fresh(peer, id), taskId, state: 'submitted', selection,
      paths: paths && { statusRemote: paths.statusRemote, resultRemote: paths.resultRemote } }
  })
}
export function trackedTasks(home) { return Object.values(rows(home)).filter(item => !item.aliasOf) }
export function listInbox(home) {
  return trackedTasks(home).map(({ paths, fingerprint, peerIdentity, ...item }) => item)
    .sort((a, b) => Number(b.unread) - Number(a.unread) || b.createdAt.localeCompare(a.createdAt))
}
export function markRead(home, id, eventKey) {
  if (!/^[a-f0-9]{64}$/.test(id) || !eventKey) return false
  return edit(home, tasks => {
    const row = tasks[id]
    if (!row || row.eventKey !== eventKey) return false
    row.unread = false
    row.readAt ??= new Date().toISOString()
    return true
  })
}
export function saveObservation(home, row, patch) {
  return edit(home, tasks => {
    const current = tasks[row.id]
    if (current.revision !== row.revision || current.taskId !== row.taskId) return current
    if (patch.eventKey && patch.eventKey !== current.eventKey) {
      current.unread = true
      current.readAt = null
    }
    return Object.assign(current, patch, { revision: (current.revision || 0) + 1, lastCheckedAt: new Date().toISOString() })
  })
}
