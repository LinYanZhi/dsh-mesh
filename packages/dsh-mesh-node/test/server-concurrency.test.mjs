import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/server'
import { startMeshServer } from '../src/server.js'

test('overlapping handshakes for one peer have independent transports', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-overlap-'))
  const token = randomUUID()
  const errors = []
  const mesh = await startMeshServer({ home, port: 0, config: {}, secrets: { inbound: [{ id: 'probe', token }] }, log: { error: e => errors.push(e) } })
  t.after(async () => {
    await mesh.close()
    assert.equal(home.startsWith(join(tmpdir(), 'mesh-overlap-')), true)
    rmSync(home, { recursive: true, force: true })
  })
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const connect = McpServer.prototype.connect
  const instances = []
  t.mock.method(McpServer.prototype, 'connect', async function (transport) {
    instances.push(this)
    await connect.call(this, transport)
    if (instances.length === 1) {
      started.resolve()
      await resume.promise
    }
  })
  async function handshake(id) {
    const res = await fetch(mesh.url, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } })
    })
    const body = await res.text()
    assert.equal(res.status, 200, `${body} ${errors.join(' ')}`)
    assert.ok(body.includes(`"id":${id}`))
  }
  const first = handshake(1)
  await Promise.race([started.promise, first])
  const second = handshake(2).finally(resume.resolve)
  await Promise.all([first, second])
  await handshake(3)
  assert.notEqual(instances[0], instances[1])
  if (process.env.MESH_SERVER_CACHE !== '0') assert.equal(instances[0], instances[2])
})
