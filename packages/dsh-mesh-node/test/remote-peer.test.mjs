import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { loadConfig, saveConfig } from '../src/core/config.js'
import { loadPeers } from '../src/core/pairing.js'
import { listRemoteDevices, pairRemote } from '../src/core/remote-peer.js'
import { callPeerTool, listPeerTools } from '../src/core/peer-client.js'
import { probePeer } from '../src/core/cluster.js'

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'remote-peer-'))
  const host = randomUUID(), token = randomUUID(), code = randomUUID()
  const remoteDeviceId = 'device/a?b#c', instance = 'local', name = 'laptop'
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw && JSON.parse(raw)
    calls.push([req.url, body?.method])
    const reply = value => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(value))
    }
    if (req.headers.authorization !== `Bearer ${host}`) return res.writeHead(401).end()
    if (req.url === '/remote/devices') return reply({ ok: true, hostReady: true, clientReady: true, devices: [{ deviceId: remoteDeviceId, name, online: true, token }] })
    if (req.url === '/remote/proxy/redirect/pair') return res.writeHead(307, { location: '/bad' }).end()
    const base = '/remote/proxy/device%2Fa%3Fb%23c/'
    if (req.url === base + 'pair' && body.code === code && !req.headers['x-mesh-authorization']) return reply({ ok: true, token, tokenId: name })
    if (req.headers['x-mesh-authorization'] !== `Bearer ${token}`) return res.writeHead(403).end()
    if (req.url === base + 'health') return reply({ service: 'dsh-mesh', node: name })
    if (req.url !== base + 'mcp') return res.writeHead(404).end()
    if (!body.method || body.id === undefined) return res.writeHead(202).end()
    if (body.params?.name === 'write') return req.socket.destroy()
    const results = {
      initialize: { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1' } },
      'tools/list': { tools: [{ name: 'read', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'ok' }] }
    }
    reply({ jsonrpc: '2.0', id: body.id, result: results[body.method] })
  })
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(home, { recursive: true, force: true }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const tokenFile = join(home, 'host-token')
  writeFileSync(tokenFile, host)
  const config = loadConfig(home)
  config.hosts = [{ id: instance, url, tokenFile }, { id: 'off', enabled: false, url, tokenFile }, { id: 'external', url: 'https://example.invalid', tokenFile }]
  saveConfig(config, home)
  return { input: { home, remoteDeviceId, instance, name, code }, calls, url }
}

test('Remote devices, pairing, health and MCP use selected local bridge and separate credentials', async t => {
  const { input, calls } = await fixture(t)
  const { home, name, instance, remoteDeviceId } = input
  assert.deepEqual(await listRemoteDevices({ home }), { ok: true, hostReady: true, clientReady: true, devices: [{ deviceId: remoteDeviceId, name, instance, online: true }] })
  assert.equal(calls.length, 1)
  const summary = await pairRemote(input)
  const [peer] = loadPeers(home).items
  assert.equal(peer.url, undefined)
  assert.equal(peer.transport, 'remote')
  assert.equal(JSON.stringify(summary).includes(peer.token), false)
  assert.equal((await probePeer(peer, { home })).up, true)
  assert.equal((await listPeerTools(peer, { home })).count, 1)
  assert.equal((await callPeerTool(peer, { home, tool: 'read' })).ok, true)
  await assert.rejects(callPeerTool(peer, { home, tool: 'write' }))
  assert.equal(calls.filter(([, method]) => method === 'tools/call').length, 2)
})

test('Remote rejects disabled, nonlocal, traversal, redirect and direct fallback routes', async t => {
  const { input, calls, url } = await fixture(t)
  for (const instance of ['off', 'external']) await assert.rejects(pairRemote({ ...input, instance }))
  await assert.rejects(pairRemote({ ...input, remoteDeviceId: '..' }))
  await assert.rejects(pairRemote({ ...input, remoteDeviceId: 'redirect' }))
  const peer = { transport: 'remote', url, instance: 'off', remoteDeviceId: input.remoteDeviceId, token: randomUUID() }
  assert.equal((await probePeer(peer, { home: input.home })).up, false)
  await assert.rejects(listPeerTools(peer, { home: input.home }))
  assert.deepEqual(calls.map(([path]) => path), ['/remote/proxy/redirect/pair'])
  assert.deepEqual(loadPeers(input.home).items, [])
})

test('CLI consumes stdin, omits secrets and generates a stdio overlay', async t => {
  const { input } = await fixture(t)
  const { home, remoteDeviceId, instance, name, code } = input
  async function cli(args, stdin = '') {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'peer', ...args], {
      env: { ...process.env, DSH_MESH_HOME: home }
    })
    let text = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { text += data })
    child.stdin.end(stdin)
    const [status] = await once(child, 'close')
    assert.equal(status, 0)
    return text
  }
  const output = await cli(['add-remote', '--device', remoteDeviceId, '--instance', instance, '--name', name], code + '\n')
  const [peer] = loadPeers(home).items
  assert.equal(output.includes(code) || output.includes(peer.token), false)
  assert.equal(JSON.parse(output).remoteDeviceId, remoteDeviceId)
  await cli(['patch', '--to', name])
  const overlay = readFileSync(join(home, 'patches', peer.id + '.yml'), 'utf8')
  assert.match(overlay, /transport: stdio/)
  assert.equal(overlay.includes(peer.token), false)
  assert.equal(JSON.parse(await cli(['tools', '--to', name])).count, 1)
})
