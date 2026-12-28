import http from 'node:http'
import https from 'node:https'
import { once } from 'node:events'

// One JSON head, then tagged binary frames. PluginStream ignores empty writes
// and closes both directions at once, so EOF cannot delimit a successful body.
const FRAME = 24 * 1024
const MAX = 16 * 1024 * 1024
const requestHeaders = new Set(['authorization', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'])
const responseHeaders = new Set(['content-type', 'cache-control', 'mcp-session-id', 'mcp-protocol-version', 'retry-after', 'allow', 'www-authenticate'])

function limit(path, method) {
  if (path === '/health' && method === 'GET') return 0
  if (path === '/pair' && method === 'POST') return 8192
  if (path === '/mcp' && ['GET', 'POST', 'DELETE'].includes(method)) return method === 'POST' ? MAX : 0
  throw new Error('Unsupported Mesh route')
}

function filter(headers, allowed) {
  const result = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!allowed.has(name)) continue
    if (typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) throw new Error('Invalid Mesh header')
    result[name] = value
  }
  return result
}

async function readFrame(stream) {
  const frame = await stream.read()
  if (!frame?.length || frame.length > FRAME) throw new Error('Missing or invalid Mesh frame')
  return Buffer.from(frame)
}

function sendHead(stream, head) {
  const data = Buffer.from(JSON.stringify(head))
  if (data.length > 16384) throw new Error('Mesh headers too large')
  return stream.write(data)
}

async function readHead(stream) {
  const data = await readFrame(stream)
  if (data.length > 16384) throw new Error('Mesh headers too large')
  return JSON.parse(data.toString())
}

async function sendBody(stream, source, remaining) {
  for await (const chunk of source) {
    remaining -= chunk.length
    if (remaining < 0) throw new Error('Mesh body too large')
    for (let i = 0; i < chunk.length; i += FRAME - 1) {
      await stream.write(Buffer.concat([Buffer.from([1]), chunk.subarray(i, i + FRAME - 1)]))
    }
  }
  await stream.write(Buffer.from([0]))
}

async function* readBody(stream, remaining) {
  for (;;) {
    const frame = await readFrame(stream)
    if (frame[0] === 0 && frame.length === 1) return
    if (frame[0] !== 1 || frame.length === 1) throw new Error('Invalid Mesh body frame')
    remaining -= frame.length - 1
    if (remaining < 0) throw new Error('Mesh body too large')
    yield frame.subarray(1)
  }
}

export async function sendRequest(stream, req, res, path) {
  const cancel = () => stream.close()
  const stopUpload = () => { if (!req.complete) req.destroy() }
  res.once('close', cancel)
  req.once('aborted', cancel)
  stream.signal.addEventListener('abort', stopUpload)
  try {
    if (res.destroyed || req.aborted) throw new Error('Mesh client disconnected')
    const max = limit(path, req.method)
    if (Number(req.headers['content-length']) > max) throw new Error('Mesh body too large')
    await sendHead(stream, { method: req.method, path, headers: filter(req.headers, requestHeaders) })
    await sendBody(stream, req, max)
    const { status, headers } = await readHead(stream)
    if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error('Invalid Mesh status')
    res.writeHead(status, filter(headers, responseHeaders))
    res.flushHeaders()
    for await (const chunk of readBody(stream, MAX)) {
      if (!res.write(chunk)) await once(res, 'drain', { signal: stream.signal })
    }
    res.end()
  } finally {
    res.off('close', cancel)
    req.off('aborted', cancel)
    stream.signal.removeEventListener('abort', stopUpload)
    stream.close()
  }
}

function pin(value) {
  return String(value).replaceAll(':', '').toLowerCase()
}

export async function serveRequest(stream, peerDeviceId, target) {
  let upstream
  // Bound an incomplete upload without limiting long-lived SSE responses.
  const uploadTimeout = setTimeout(() => stream.close(), 300_000).unref()
  try {
    if (!peerDeviceId || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw new Error('Invalid Mesh target')
    const { path, method, headers } = await readHead(stream)
    const max = limit(path, method)
    const route = path === '/mcp' ? target.path ?? '/mcp' : path
    if (!/^\/(?!\/)[a-zA-Z0-9._~/-]*$/.test(route)) throw new Error('Invalid Mesh path')
    const forwarded = filter(headers, requestHeaders)
    // Validate the entire bounded upload before dispatching a potentially
    // state-changing call. Keep a single growing buffer even for tiny frames.
    let body = Buffer.alloc(0)
    let size = 0
    for await (const chunk of readBody(stream, max)) {
      if (size + chunk.length > body.length) {
        const next = Buffer.allocUnsafe(Math.min(max, Math.max(size + chunk.length, body.length * 2, FRAME)))
        body.copy(next, 0, 0, size)
        body = next
      }
      body.set(chunk, size)
      size += chunk.length
    }
    clearTimeout(uploadTimeout)
    stream.signal.throwIfAborted()
    const expected = pin(target.certFingerprint)
    if (target.tls && !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Missing Mesh TLS pin')
    upstream = (target.tls ? https : http).request({
      host: '127.0.0.1', port: target.port, method, path: route, headers: forwarded,
      agent: false, signal: stream.signal, rejectUnauthorized: false,
    })
    // Never write or flush HTTP headers (including Authorization) before pinning.
    const response = new Promise((resolve, reject) => {
      upstream.once('error', reject)
      upstream.once('response', resolve)
      const send = () => upstream.end(body.subarray(0, size))
      if (!target.tls) return send()
      upstream.once('socket', socket => socket.once('secureConnect', () => {
        if (pin(socket.getPeerCertificate()?.fingerprint256) !== expected) {
          upstream.destroy(new Error('Mesh TLS fingerprint mismatch'))
        } else send()
      }))
    })
    const incoming = await response
    await sendHead(stream, { status: incoming.statusCode, headers: filter(incoming.headers, responseHeaders) })
    await sendBody(stream, incoming, MAX)
  } finally {
    clearTimeout(uploadTimeout)
    upstream?.destroy()
    stream.close()
  }
}
