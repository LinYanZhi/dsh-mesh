import { loadConfig, meshHome } from './config.js'
import { hostInstances, readHostToken, resolveHostInstance } from './host-agent.js'
import { loadPeers, savePeers } from './pairing.js'

function failure(code) {
  return Object.assign(new Error(code), { code })
}

function validDevice(id) {
  return typeof id === 'string' && id.length > 0 && id.trim() === id && id !== '.' && id !== '..'
}

function bridge(config, home, instance, path, timeoutMs) {
  const host = resolveHostInstance(config, instance)
  if (host.enabled === false) throw failure('E_HOST_DISABLED')
  const url = new URL(path, host.url)
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.username || url.password) {
    throw failure('E_HOST_NOT_LOOPBACK')
  }
  const request = async (init = {}, token) => {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${readHostToken(config, home, host.id)}`)
    if (token) headers.set('x-mesh-authorization', `Bearer ${token}`)
    const deadline = AbortSignal.timeout(timeoutMs ?? host.timeoutMs ?? 8000)
    const signal = init.signal ? AbortSignal.any([deadline, init.signal]) : deadline
    let response
    try {
      response = await fetch(url, { ...init, redirect: 'error', signal, headers })
    } catch {
      throw failure(deadline.aborted ? 'E_PEER_TIMEOUT' : 'E_REMOTE_OFFLINE')
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw failure(`E_REMOTE_HTTP_${response.status}`)
    }
    return response
  }
  return { url, request, instance: host.id }
}

export function remoteEndpoint(peer, route, { home = meshHome(), timeoutMs } = {}) {
  if (!validDevice(peer.remoteDeviceId) || !['mcp', 'health', 'pair'].includes(route)) throw failure('E_REMOTE_INVALID')
  if (peer.disabled) throw failure('E_PEER_DISABLED')
  if (route !== 'pair' && (!peer.token || !peer.instance)) throw failure('E_REMOTE_INCOMPLETE')
  const path = `/remote/proxy/${encodeURIComponent(peer.remoteDeviceId)}/${route}`
  const target = bridge(loadConfig(home, { log: null }), home, peer.instance, path, timeoutMs)
  return { url: target.url, instance: target.instance, fetch: (_, init) => target.request(init, peer.token) }
}

export async function listRemoteDevices({ home = meshHome() } = {}) {
  const result = { ok: false, devices: [], hostReady: false, clientReady: false }
  try {
    const config = loadConfig(home, { log: null })
    const hosts = hostInstances(config).filter(host => host.enabled !== false)
    const replies = await Promise.allSettled(hosts.map(async host => {
      const target = bridge(config, home, host.id, '/remote/devices', 5000)
      const body = await (await target.request()).json()
      if (body?.ok !== true || !Array.isArray(body.devices)) throw failure('E_REMOTE_BAD_RESPONSE')
      return { ...body, instance: host.id }
    }))
    for (const reply of replies) {
      if (reply.status !== 'fulfilled') continue
      const { devices, hostReady, clientReady, instance } = reply.value
      result.ok = true
      result.hostReady ||= hostReady === true
      result.clientReady ||= clientReady === true
      for (const row of devices) {
        if (!validDevice(row?.deviceId)) continue
        result.devices.push({ deviceId: row.deviceId, name: typeof row.name === 'string' ? row.name : row.deviceId, online: row.online === true, instance })
      }
    }
  } catch { /* Never expose bridge configuration or HTTP response text. */ }
  if (!result.ok) result.error = 'E_REMOTE_UNAVAILABLE'
  return result
}

export async function pairRemote({ home = meshHome(), remoteDeviceId, instance, name, code }) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) || typeof code !== 'string' || !code.trim()) throw failure('E_REMOTE_INVALID')
  const target = remoteEndpoint({ remoteDeviceId, instance }, 'pair', { home, timeoutMs: 30000 })
  const summary = { id: `remote-${name}`, name, transport: 'remote', remoteDeviceId, instance: target.instance }
  function readPeers() {
    const peers = loadPeers(home)
    for (const p of peers.items) {
      if (![p.id, p.name].some(key => key === name || key === summary.id)) continue
      if (p.id !== summary.id || p.transport !== 'remote' || p.remoteDeviceId !== remoteDeviceId || p.instance !== target.instance || p.disabled) throw failure('E_PEER_CONFLICT')
    }
    return peers
  }
  readPeers()
  const response = await target.fetch(target.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: code.trim(), peerName: name })
  })
  const body = await response.json().catch(() => null)
  if (body?.ok !== true || typeof body.token !== 'string' || !body.token.trim()) throw failure('E_REMOTE_BAD_RESPONSE')
  const peers = readPeers()
  summary.addedAt = new Date().toISOString()
  peers.items = peers.items.filter(p => p.id !== summary.id)
  peers.items.push({ ...summary, token: body.token, tokenId: body.tokenId, version: body.version })
  savePeers(peers, home)
  return { ok: true, ...summary }
}
