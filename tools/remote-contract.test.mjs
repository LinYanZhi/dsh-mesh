// Optional integration with the upstream TypeScript checkout. No edits or installs in that tree.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'

const src = process.env.MESH_REMOTE_SOURCE
const endpoint = 'dsh-mesh/stream'
const owner = 'dsh-mesh-host'
const device = 'target-test'
const root = fileURLToPath(new URL('../packages/', import.meta.url))
async function upstream(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-upstream-'))
  t.after(() => {
    assert.equal(dirname(dir), tmpdir())
    rmSync(dir, { recursive: true, force: true })
  })
  const { build } = createRequire(import.meta.url)(process.env.MESH_ESBUILD || 'esbuild')
  const zod = createRequire(join(root, 'dsh-mesh-node/package.json')).resolve('zod/package.json')
  await build({ entryPoints: ['plugin-stream', 'remote-rpc-plugins'].map(name => join(src, 'packages/plugin/src', name + '.ts')),
    bundle: true, platform: 'node', format: 'esm', outdir: dir, outExtension: { '.js': '.mjs' },
    alias: { zod: dirname(zod), '@ds-harness-remote/protocol': join(src, 'packages/protocol/src/index.ts') } })
  const { PluginStreamPeer, connectPluginStream } = await import(pathToFileURL(join(dir, 'plugin-stream.mjs')))
  const { RemoteRpcPolicy, storedRemoteRpcPlugins } = await import(pathToFileURL(join(dir, 'remote-rpc-plugins.mjs')))
  const grants = storedRemoteRpcPlugins([{ packageName: owner, endpoints: ['stream ' + endpoint] }])
  assert.equal(grants.length, 1)
  const catalog = { streams: new Map(), streamChecks: new Set(), streamOwner: key => catalog.streams.get(key)?.name }
  let policy = new RemoteRpcPolicy([], grants, catalog)
  const listeners = new Set()
  const peer = new PluginStreamPeer(catalog, () => policy, device, 'source-test', async data => {
    for (const listener of listeners) listener({ event: 'plugin.stream.frame', data })
  }, () => true)
  t.after(() => peer.closeAll())
  const client = {
    rpc: (method, frame) => { assert.equal(method, 'plugin.stream'); return peer.call(frame) },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) }, onClose: () => () => {}
  }
  return {
    registerPluginStream(ctx, key, handler) {
      assert.equal(key, endpoint)
      catalog.streams.set(key, { name: owner, handler: async (...args) => {
        try { await handler(...args) } catch (err) { if (process.env.MESH_TRACE) console.error(err.message); throw err }
      } })
      return () => catalog.streams.delete(key)
    },
    devices: async () => [{ deviceId: device, name: 'Target', online: true, membershipId: 'membership-test' }],
    openPluginStream: (ctx, id, name, key, signal = new AbortController().signal) => connectPluginStream(client, id, name, key, signal, () => {}),
    revoke() { policy = new RemoteRpcPolicy([], [], catalog); for (const check of catalog.streamChecks) check() }
  }
}

test('upstream grant, binary echo, cancellation and revocation', { skip: !src, timeout: 10000 }, async t => {
  const remote = await upstream(t)
  remote.registerPluginStream(null, endpoint, async (stream, id) => {
    assert.equal(id, 'source-test')
    for (let bytes; (bytes = await stream.read());) await stream.write(bytes)
  })
  const open = (name = owner) => remote.openPluginStream(null, device, name, endpoint)
  await assert.rejects(open('wrong-owner'))
  const channel = await open()
  const payload = randomBytes(24577)
  const sent = channel.write(payload)
  assert.deepEqual(Buffer.concat([await channel.read(), await channel.read()]), payload)
  await sent
  channel.close()
  const next = await open()
  remote.revoke()
  assert.equal(await next.read(), null)
  await assert.rejects(open())
})

test('Remote 0.6.13 → Mesh pairing, MCP, file integrity and revoked access', { skip: !src, timeout: 60000 }, async t => {
  const remote = await upstream(t)
  const { attachRemote } = await import('../packages/dsh-mesh-host/lib/remote.js')
  const { startMeshServer } = await import('../packages/dsh-mesh-node/src/server.js')
  const { defaultConfig, saveConfig } = await import('../packages/dsh-mesh-node/src/core/config.js')
  const { createPairingCode, loadPeers } = await import('../packages/dsh-mesh-node/src/core/pairing.js')
  const { listRemoteDevices, pairRemote } = await import('../packages/dsh-mesh-node/src/core/remote-peer.js')
  const { connectPeer } = await import('../packages/dsh-mesh-node/src/core/peer-client.js')
  const { probePeer } = await import('../packages/dsh-mesh-node/src/core/cluster.js')
  const home = mkdtempSync(join(tmpdir(), 'mesh-source-'))
  const target = join(home, 'target')
  mkdirSync(target)
  const previous = process.env.DSH_MESH_HOME
  process.env.DSH_MESH_HOME = home
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
    if (previous === undefined) delete process.env.DSH_MESH_HOME
    else process.env.DSH_MESH_HOME = previous
    assert.equal(dirname(home), tmpdir())
    rmSync(home, { recursive: true, force: true })
  })
  const config = defaultConfig()
  config.acl.fsRoots = [target]
  config.pairing.enabled = true
  const delivered = []
  const sessionId = 'isolated-test-session'
  const host = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const reply = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ...value }))
    if (req.url === '/host/sessions/create') return reply({ sessionId })
    if (req.url === '/host/agents') return reply({ agents: [{ id: sessionId, seq: delivered.length }] })
    if (req.url === '/host/prompt') { delivered.push(JSON.parse(body)); return reply({ accepted: true }) }
    res.writeHead(404).end()
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  disposers.push(() => { host.closeAllConnections(); host.close() })
  config.hosts = [{ ...config.hosts[0], url: `http://127.0.0.1:${host.address().port}` }]
  writeFileSync(join(target, 'host-token'), randomBytes(24).toString('hex'))
  const mesh = await startMeshServer({ config, home: target, port: 0, log: {} })
  disposers.push(() => mesh.close())
  config.node.port = mesh.port
  saveConfig(config, target)
  const ctx = { dsHarnessRemote: remote, dsHarnessRemoteClient: remote,
    inject: (_, fn) => fn(ctx), effect: fn => disposers.push(fn()) }
  const handler = attachRemote(ctx, owner, target, (res, status, body) => res.writeHead(status).end(JSON.stringify(body)))
  const secret = randomBytes(24).toString('hex')
  writeFileSync(join(home, 'host-token'), secret)
  const bridge = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${secret}`) return res.writeHead(401).end()
    return handler(req, res, req.url)
  })
  bridge.listen(0, '127.0.0.1')
  await once(bridge, 'listening')
  disposers.push(() => { bridge.closeAllConnections(); bridge.close() })
  const local = defaultConfig()
  local.hosts = [{ ...local.hosts[0], url: `http://127.0.0.1:${bridge.address().port}` }]
  saveConfig(local, home)
  const listing = await listRemoteDevices({ home })
  assert.equal(listing.devices[0]?.deviceId, device)
  const { code } = createPairingCode({ home: target, role: 'operator' })
  const summary = await pairRemote({ home, remoteDeviceId: device, instance: 'dsh0', name: 'test-target', code })
  assert.equal(summary.token, undefined)
  const peer = loadPeers(home).items[0]
  assert.equal(peer.url, undefined)
  assert.equal((await probePeer(peer)).up, true)
  const connection = await connectPeer(peer)
  disposers.push(connection.close)
  const { client } = connection
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'file_hash'))
  const invoke = async (name, args) => {
    const result = await client.callTool({ name, arguments: args })
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const task = await invoke('delegate', { goal: 'isolated remote transport test', workspace: target })
  assert.equal(task.sessionId, sessionId)
  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].text.includes(task.taskId))
  const status = await invoke('delegate_status', { taskId: task.taskId })
  assert.equal(status.taskId, task.taskId)
  const path = join(target, 'payload.bin')
  const bytes = randomBytes(4 * 1024 * 1024)
  const write = await client.callTool({ name: 'file_write_chunk', arguments: { path, base64: bytes.toString('base64'), truncate: true } })
  assert.ok(!write.isError)
  assert.ok(readFileSync(path).equals(bytes))
  const hash = await client.callTool({ name: 'file_hash', arguments: { path } })
  assert.ok(JSON.stringify(hash).includes(createHash('sha256').update(bytes).digest('hex')))
  const read = await client.callTool({ name: 'file_read_chunk', arguments: { path, length: bytes.length } })
  assert.ok(JSON.stringify(read).includes(bytes.toString('base64')))
  remote.revoke()
  assert.equal((await probePeer(peer)).up, false)
})
