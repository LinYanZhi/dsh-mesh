import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDelegate } from '../src/tools/delegate.js'
import { reserveRequest } from '../src/core/delegation-request.js'

async function fixture(t, lose = false) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-request-'))
  const counts = { sessions: 0, prompts: 0 }
  const server = createServer((req, res) => {
    req.resume()
    const send = data => res.end(JSON.stringify({ ok: true, ...data }))
    if (req.url === '/host/sessions/create') return send({ sessionId: `session-${++counts.sessions}` })
    if (req.url === '/host/prompt') {
      counts.prompts++
      if (lose) return res.destroy()
      return send({ accepted: true })
    }
    send({ agents: [{ id: `session-${counts.sessions}`, status: 'running', seq: 2 }] })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }) })
  writeFileSync(join(home, 'host-token'), randomUUID())
  const getConfig = () => ({ acl: { fsRoots: [home] }, hosts: [{ id: 'dsh0', enabled: true, url: `http://127.0.0.1:${server.address().port}` }] })
  const call = async (name, args, peerId = 'one') => {
    const tool = buildDelegate({ home, peerId, getConfig }).find(item => item.name === name)
    return JSON.parse((await tool.handler(tool.inputSchema.parse(args))).content[0].text)
  }
  return { home, call, counts, args: { requestId: randomUUID(), goal: 'test', workspace: home } }
}

test('same authenticated peer and UUID starts a single prompt even across parallel calls and terminal retries', async t => {
  const { call, counts, args } = await fixture(t)
  const [a, b] = await Promise.all([call('delegate', args), call('delegate', args)])
  assert.equal(counts.prompts, 1)
  assert.equal(counts.sessions, 1)
  assert.equal(a.requestId, args.requestId)
  assert.equal(b.deduped, true)
  const key = { requestId: args.requestId }
  assert.equal((await call('delegate_lookup', key, 'two')).reason, 'request_not_found')
  assert.equal((await call('delegate_lookup', key)).taskId, a.taskId)
  assert.notEqual((await call('delegate', args, 'two')).taskId, a.taskId)
  assert.equal((await call('delegate', { ...args, goal: 'other' })).code, 'E_REQUEST_CONFLICT')
  const heartbeatAt = new Date().toISOString()
  writeFileSync(join(a.requestPath, '..', 'status.json'), JSON.stringify({ taskId: a.taskId, state: 'done', heartbeatAt, phase: 'verify' }))
  const result = await call('delegate_status', {taskId: a.taskId, waitSec: 60})
  assert.equal(result.isTerminal, true)
  assert.equal(result.notFailed, true)
  assert.equal(result.heartbeatAt, heartbeatAt)
  assert.equal(result.lastEffectiveProgressAt, null)
  assert.equal(result.phase, 'verify')
  assert.equal(result.pollCapped, true)
  assert.equal((await call('delegate', args)).taskId, a.taskId)
  assert.equal(counts.prompts, 2)
})

test('lost prompt acknowledgment preserves original task without automatic second delivery', async t => {
  const { call, counts, args, home } = await fixture(t, true)
  await call('delegate', args)
  const lookup = () => call('delegate_lookup', { requestId: args.requestId })
  const task = await lookup()
  assert.equal(task.reason, 'dispatch_unconfirmed')
  assert.ok(task.taskId)
  writeFileSync(join(home, '.mesh', 'tasks', task.taskId, 'status.json'), JSON.stringify({taskId: task.taskId, state:'working'}))
  assert.equal((await lookup()).verification.started, true)
  assert.equal((await call('delegate', args)).taskId, task.taskId)
  assert.equal(counts.prompts, 1)
})

test('interrupted reservation before task creation remains unknown and cannot be replayed', async t => {
  const { call, counts, args, home } = await fixture(t)
  const { requestId, ...payload } = args
  reserveRequest({ home, peerId: 'one' }, requestId, payload)
  const replay = await call('delegate', args)
  assert.equal(replay.reason, 'dispatch_unconfirmed')
  assert.equal(replay.taskId, undefined)
  assert.equal(counts.sessions, 0)
})
