import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sendRequest, serveRequest } from './remote-stream.js'

const endpoint = 'dsh-mesh/stream'

function localTarget(home) {
  const { node } = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8').replace(/^\uFEFF/u, ''))
  const tls = node.tls?.enabled === true
  const certFingerprint = tls
    ? new X509Certificate(readFileSync(node.tls.cert || join(home, 'tls', 'cert.pem'))).fingerprint256
    : null
  return { port: node.port ?? 8124, tls, certFingerprint, path: node.path || '/mcp' }
}

async function devices(client, signal) {
  const rows = await client.devices(signal, false)
  return rows.filter(row => !row.authorization && !row.grantId && typeof row.deviceId === 'string' && row.deviceId)
    .map(({ deviceId, name, online }) => ({ deviceId, name: name || deviceId, online: online === true }))
}

export function attachRemote(ctx, packageName, home, json) {
  let hostReady = false
  let current
  ctx.inject?.(['dsHarnessRemote'], scope => {
    if (!scope.dsHarnessRemote?.registerPluginStream) return
    try {
      const unregister = scope.dsHarnessRemote.registerPluginStream(scope, endpoint, async (stream, peer) => {
        await serveRequest(stream, peer, localTarget(home))
      })
      hostReady = true
      scope.effect(() => () => {
        hostReady = false
        return unregister()
      })
    } catch {
      console.warn('[dsh-mesh-host] Remote stream registration unavailable')
    }
  })
  ctx.inject?.(['dsHarnessRemoteClient'], scope => {
    const client = scope.dsHarnessRemoteClient
    if (!client?.devices || !client.openPluginStream) return
    const lifetime = new AbortController()
    current = { scope, client, lifetime }
    scope.effect(() => () => {
      if (current?.scope === scope) current = undefined
      lifetime.abort()
    })
  })

  return async (req, res, pathname) => {
    const list = req.method === 'GET' && pathname === '/remote/devices'
    const match = /^\/remote\/proxy\/([^/]+)(\/(?:mcp|health|pair))$/u.exec(pathname)
    if (!list && !match) return json(res, 404, { ok: false, code: 'E_NOT_FOUND' })
    if (!current) return list
      ? json(res, 200, { ok: true, devices: [], hostReady, clientReady: false })
      : json(res, 503, { ok: false, code: 'E_REMOTE_UNAVAILABLE' })

    const { scope, client, lifetime } = current
    const request = new AbortController()
    const abort = () => request.abort()
    res.once('close', abort)
    const signal = AbortSignal.any([request.signal, lifetime.signal])
    try {
      const rows = await devices(client, signal)
      signal.throwIfAborted()
      if (list) return json(res, 200, { ok: true, devices: rows, hostReady, clientReady: true })
      const id = decodeURIComponent(match[1])
      if (!rows.some(row => row.deviceId === id)) return json(res, 403, { ok: false, code: 'E_REMOTE_DEVICE' })
      // Remove the local bearer before handing the request to the transport.
      const auth = req.headers['x-mesh-authorization']
      const localToken = req.headers.authorization.replace(/^Bearer\s+/iu, '').trim()
      if (auth?.includes(localToken)) return json(res, 403, { ok: false, code: 'E_REMOTE_AUTH' })
      delete req.headers.authorization
      delete req.headers['x-mesh-authorization']
      if (auth) req.headers.authorization = auth
      const stream = await client.openPluginStream(scope, id, packageName, endpoint, signal)
      if (signal.aborted) {
        stream.close()
        signal.throwIfAborted()
      }
      await sendRequest(stream, req, res, match[2])
    } catch {
      if (res.headersSent || res.destroyed) return res.destroy()
      return json(res, 502, { ok: false, code: 'E_REMOTE_STREAM', message: 'Remote request failed' })
    } finally {
      res.off('close', abort)
    }
  }
}
