import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgeSession } from '../src/peer-bridge.js'

function fixture(handle) {
  const clients = [], calls = []
  const session = bridgeSession(async () => {
    const id = clients.length
    const client = { callTool(req) { calls.push([id, req.name]); return handle(id, req) } }
    clients.push(client)
    return { client, async close() { client.closed = true; client.onclose?.() } }
  })
  return { session, clients, calls }
}
const fail = code => { throw Object.assign(new Error('disconnected'), { code }) }
const read = { name: 'fs_read' }

test('retry a failed handshake before dispatching a write once', async () => {
  let opens = 0, writes = 0
  const session = bridgeSession(async () => {
    if (!opens++) fail(501)
    return { client: { callTool() { return ++writes } }, close() {} }
  })
  assert.equal(await session.call({ name: 'delegate' }), 1)
  assert.equal(opens, 2)
  await session.close()
  await assert.rejects(session.call(read), /closed/)
})

test('concurrent reads share a reconnect, late close cannot invalidate replacement', async () => {
  const { session, clients, calls } = fixture(id => id || fail('CLIENT_HTTP_NOT_IMPLEMENTED'))
  assert.deepEqual(await Promise.all([session.call(read), session.call(read)]), [1, 1])
  assert.equal(clients[0].closed, true)
  clients[0].onclose?.()
  assert.equal(await session.call(read), 1)
  assert.equal(calls.length, 5)
  clients[1].onclose()
  assert.equal(await session.call(read), 2)
})

test('writes and unknown tools are never replayed on ambiguous failure', async () => {
  for (const name of ['delegate', 'shell_run', 'file_write_chunk', 'cluster_exec', 'future_tool']) {
    const { session, calls } = fixture(id => id || fail(-32603))
    await assert.rejects(session.call({ name }), /disconnected/)
    assert.equal(await session.call(read), 1)
    assert.deepEqual(calls, [[0, name], [1, read.name]])
  }
})

test('retries at most once and discards second stale connection', async () => {
  const { session, calls } = fixture(id => id >= 2 ? id : fail(-32603))
  await assert.rejects(session.call(read), /disconnected/)
  assert.equal(calls.length, 2)
  assert.equal(await session.call(read), 2)
})

test('stale read does not interrupt concurrent write', async () => {
  const write = Promise.withResolvers()
  const { session, clients, calls } = fixture((id, req) => {
    if (req.name === 'delegate') return write.promise
    return id || fail('CONNECTION_CLOSED')
  })
  const submitted = session.call({ name: 'delegate' })
  assert.equal(await session.call(read), 1)
  assert.ok(!clients[0].closed)
  write.resolve('done')
  assert.equal(await submitted, 'done')
  assert.equal(clients[0].closed, true)
  assert.equal(calls.length, 3)
})

test('reconnected peer must still advertise exact model selection before delegation', async () => {
  const { session, clients, calls } = fixture(() => fail('CONNECTION_CLOSED'))
  await session.acquire()
  clients[0].onclose()
  await assert.rejects(session.call({ name: 'delegate', arguments: { model: 'test' } }, { model: 'test' }), /E_MODEL_UNSUPPORTED/)
  assert.equal(calls.length, 0)
})

test('auth, pin, input and tool errors pass through untouched', async () => {
  for (const code of ['E_PEER_PIN_MISMATCH', 'CLIENT_HTTP_FORBIDDEN', -32602]) {
    const { session, clients } = fixture(() => fail(code))
    await assert.rejects(session.call(read), { code })
    assert.equal(clients.length, 1)
    assert.ok(!clients[0].closed)
  }
  const result = { isError: true, content: [{ type: 'text', text: '501' }] }
  const { session, calls } = fixture(() => result)
  assert.equal(await session.call(read), result)
  assert.equal(calls.length, 1)
})
