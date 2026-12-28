import test from 'node:test'
import assert from 'node:assert/strict'
import { Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

function scope(services = {}) {
  const cleanup = []
  return { ...services, effect(fn) { cleanup.push(fn()) }, dispose() { for (const fn of cleanup.splice(0).reverse()) fn() } }
}

test('authenticated Remote routes track optional Cordis services and isolate host credentials', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-remote-'))
  const file = join(home, 'host-token')
  writeFileSync(file, 'local-test')
  const original = { ...process.env }
  Object.assign(process.env, { DSH_MESH_HOST_TOKEN_FILE: file, DSH_MESH_HOST_PORT: '0', DSH_MESH_HOST_BIND: '127.0.0.1', DSH_MESH_HOME: home })
  const services = new Map()
  const ctx = scope({ inject([key], fn) { services.set(key, fn) } })
  t.after(() => {
    ctx.dispose()
    process.env = original
    rmSync(home, { recursive: true, force: true })
  })
  const listen = t.mock.method(Server.prototype, 'listen')
  apply(ctx)
  const server = listen.mock.calls[0].this
  listen.mock.restore()
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/remote/`
  const get = (path, headers) => fetch(base + path, { headers: { authorization: 'Bearer local-test', ...headers } })
  const list = async () => (await get('devices')).json()
  assert.equal((await fetch(base + 'devices')).status, 401)
  assert.equal((await fetch(base + 'proxy/one/health')).status, 401)
  assert.deepEqual(await list(), { ok: true, devices: [], hostReady: false, clientReady: false })
  let registered
  const host = scope({ dsHarnessRemote: { registerPluginStream(owner, endpoint, handler) {
    registered = { owner, endpoint, handler }
    return () => { registered = undefined }
  } } })
  services.get('dsHarnessRemote')(host)
  assert.equal(registered.owner, host)
  assert.equal(registered.endpoint, 'dsh-mesh/stream')
  assert.equal((await list()).hostReady, true)
  const device = { deviceId: 'one/2', name: 'test', online: true }
  const sent = []
  let openSignal
  const client = scope({ dsHarnessRemoteClient: {
    async devices() { return [{ ...device, membershipId: 'private' }, { deviceId: 'share', authorization: 'agent-share' }] },
    async openPluginStream(owner, id, pkg, endpoint, signal) {
      assert.equal(owner, client)
      assert.deepEqual([id, pkg, endpoint], [device.deviceId, 'dsh-mesh-host', registered.endpoint])
      openSignal = signal
      const response = [Buffer.from('{"status":200,"headers":{}}'), Buffer.from([0])]
      return { signal, async write(frame) { sent.push(Buffer.from(frame)) }, async read() { return response.shift() }, close() {} }
    }
  } })
  services.get('dsHarnessRemoteClient')(client)
  assert.deepEqual(await list(), { ok: true, devices: [device], hostReady: true, clientReady: true })
  assert.equal((await get('proxy/share/health')).status, 403)
  assert.equal((await get('proxy/one%2F2/host')).status, 404)
  assert.equal((await get('proxy/one%2F2/mcp', { 'x-mesh-authorization': 'bearer local-test' })).status, 403)
  assert.equal(sent.length, 0)
  assert.equal((await get('proxy/one%2F2/health')).status, 200)
  assert.equal(JSON.parse(sent[0]).headers.authorization, undefined)
  assert.equal((await get('proxy/one%2F2/mcp', { 'x-mesh-authorization': 'Bearer peer-test' })).status, 200)
  assert.equal(JSON.parse(sent[2]).headers.authorization, 'Bearer peer-test')
  assert.equal(Buffer.concat(sent).includes('local-test'), false)
  client.dispose()
  assert.equal(openSignal.aborted, true)
  assert.equal((await get('proxy/one%2F2/health')).status, 503)
  host.dispose()
  assert.equal(registered, undefined)
  assert.equal((await list()).hostReady, false)
})
