import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { X509Certificate, randomBytes } from 'node:crypto'
import { sendRequest, serveRequest } from '../lib/remote-stream.js'

function pair() {
  const controller = new AbortController()
  const { signal } = controller
  const directions = [new TransformStream(), new TransformStream()]
  return directions.map(({ readable }, i) => {
    const reader = readable.getReader()
    const writer = directions[1 - i].writable.getWriter()
    signal.addEventListener('abort', () => reader.cancel().catch(() => {}))
    return {
      signal, close: () => controller.abort(),
      read: async () => (await reader.read()).value ?? null,
      async write(bytes) {
        assert.ok(bytes.length > 0 && bytes.length <= 24 * 1024)
        assert.equal(writer.desiredSize, 1)
        await writer.write(bytes)
      },
    }
  })
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return server.address().port
}

async function bridge(t, server, options = {}) {
  const target = { port: await listen(t, server), path: '/custom', ...options }
  const done = Promise.withResolvers()
  const port = await listen(t, http.createServer((req, res) => {
    const [client, host] = pair()
    const serving = serveRequest(host, 'peer', target)
    const sending = sendRequest(client, req, res, req.url).catch(error => {
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
      throw error
    })
    done.resolve(Promise.allSettled([serving, sending]))
  }))
  return { url: `http://127.0.0.1:${port}`, done: done.promise }
}

test('4 MiB binary round trip with frame backpressure and filtered headers', { timeout: 10000 }, async t => {
  const body = randomBytes(4 * 1024 * 1024)
  const { url, done } = await bridge(t, http.createServer((req, res) => {
    assert.equal(req.url, '/custom')
    assert.equal(req.headers.authorization, 'Bearer test')
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers['x-forwarded-for'], undefined)
    res.writeHead(201, { 'mcp-session-id': 'session', 'set-cookie': 'blocked' })
    req.pipe(res)
  }))
  const reply = await fetch(url + '/mcp', { method: 'POST', body, headers: { authorization: 'Bearer test', cookie: 'blocked', 'x-forwarded-for': 'blocked' } })
  assert.equal(reply.status, 201)
  assert.equal(reply.headers.get('mcp-session-id'), 'session')
  assert.equal(reply.headers.get('set-cookie'), null)
  assert.ok(body.equals(Buffer.from(await reply.arrayBuffer())))
  assert.deepEqual((await done).map(x => x.status), ['fulfilled', 'fulfilled'])
})

test('SSE delivers before EOF and cancellation reaches the loopback server', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers()
  const { url, done } = await bridge(t, http.createServer((req, res) => {
    res.on('close', closed.resolve)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: ready\n\n')
  }))
  const reply = await fetch(url + '/mcp')
  const reader = reply.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: ready\n\n')
  await reader.cancel()
  await Promise.all([closed.promise, done])
})

test('reject forged routes, methods, oversized bodies and truncated frames before dispatch', async () => {
  for (const [path, method, body, error] of [
    ['http://example.org', 'POST', [], /route/], ['/health', 'POST', [], /route/],
    ['/pair', 'POST', [Buffer.alloc(8194, 1)], /too large/], ['/mcp', 'POST', [], /frame/],
    ['/mcp', 'POST', [Buffer.alloc(24577)], /frame/],
  ]) {
    const frames = [Buffer.from(JSON.stringify({ path, method, headers: {} })), ...body]
    let closed = false
    await assert.rejects(serveRequest({ read: async () => frames.shift(), close: () => { closed = true } }, 'peer', { port: 1 }), error)
    assert.ok(closed)
  }
})

test('TLS checks pin before sending HTTP headers', { timeout: 10000 }, async t => {
  const selfsigned = createRequire(new URL('../../dsh-mesh-node/package.json', import.meta.url))('selfsigned')
  const { cert, private: key } = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], { keySize: 2048 })
  const fingerprint = new X509Certificate(cert).fingerprint256
  for (const valid of [false, true]) {
    let calls = 0
    const server = https.createServer({ cert, key }, (req, res) => {
      calls++
      assert.equal(req.url, '/health')
      res.end('ok')
    })
    const { url, done } = await bridge(t, server, { tls: true, certFingerprint: valid ? fingerprint : '0'.repeat(64) })
    const reply = await fetch(url + '/health', { headers: { authorization: 'Bearer test' } })
    assert.equal(reply.status, valid ? 200 : 502)
    await reply.text()
    const [serving] = await done
    if (!valid) assert.match(serving.reason.message, /fingerprint mismatch/)
    assert.equal(calls, valid ? 1 : 0)
  }
})
