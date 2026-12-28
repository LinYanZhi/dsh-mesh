import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { monitorDue, monitorUpdate } from '../src/core/delegation-monitor.js'
import { callPeerWithBudget } from '../src/core/peer-client.js'

const iso = ms => new Date(ms).toISOString()
const running = { state: 'working', summary: 'build', phase: 'compile' }

test('heartbeat alone backs off, long running build never wakes a model', () => {
  let monitor, now = 0
  for (const seconds of [15, 30, 60, 120, ...Array(10).fill(180)]) {
    const snapshot = { ...running, heartbeatAt: iso(now), worker: { done: 1, updatedAt: iso(now) } }
    monitor = monitorUpdate(monitor, snapshot, { now })
    assert.equal(monitor.delta, null)
    assert.equal(monitor.heartbeatAt, iso(now))
    assert.equal(monitor.lastEffectiveProgressAt, iso(0))
    now += seconds * 1000
    assert.equal(monitorDue(monitor, now - 1), false)
    assert.equal(monitorDue(monitor, now), true)
  }
  monitor = monitorUpdate(monitor, { ...running, worker: { done: 2 } }, { now })
  assert.equal(monitor.lastEffectiveProgressAt, iso(now))
  assert.equal(monitor.nextPollAt, iso(now + 15000))
  assert.equal(monitor.delta, null)
})

test('sleep and transport outages preserve evidence and do not invent a stall', () => {
  let m = monitorUpdate(null, { ...running, heartbeatAt: iso(0) }, { now: 0 })
  m = monitorUpdate(m, { state: 'unknown', transient: true }, { now: 86400000 })
  assert.equal(m.delta, null)
  assert.equal(m.heartbeatAt, iso(0))
  assert.equal(m.state, 'working')
  m = monitorUpdate(m, { ...running, stalled: true }, { now: 86430000 })
  assert.equal(m.delta, null)
  assert.equal(m.lastEffectiveProgressAt, iso(0))
  assert.equal(monitorUpdate(m, { ...running, phase: 'test' }, { now: 86500000 }).delta.type, 'phase_changed')
})

test('only corroborated inactivity emits a single alert, never an automatic cancellation', () => {
  let m = monitorUpdate(null, running, { now: 0 })
  const idle = { ...running, stalled: true, sessionState: 'idle' }
  m = monitorUpdate(m, idle, { now: 10000, idleNoticeSec: 10 })
  assert.equal(m.delta.type, 'confirmed_anomaly')
  assert.equal(m.state, 'working')
  assert.equal(monitorUpdate(m, idle, { now: 40000, idleNoticeSec: 10 }).delta, null)
  assert.equal(monitorUpdate(m, { ...idle, worker: { updatedAt: iso(40000) } }, { now: 40000 }).delta, null)
})

test('questions, errors and terminal events are compact and not repeated', () => {
  let m
  for (const [event, type] of [
    [{ ...running, error: 'retrying' }, 'error'],
    [{ state: 'question', questionId: '1' }, 'question'],
    [{ state: 'question', questionId: '2' }, 'question'],
    [{ state: 'cancelled', summary: 'a'.repeat(20000), result: { verbose: 'private' } }, 'terminal']
  ]) {
    m = monitorUpdate(m, event, { now: 0 })
    assert.equal(m.delta.type, type)
    assert.ok(JSON.stringify(m).length < 1500)
    m = monitorUpdate(m, event, { now: 1000 })
    assert.equal(m.delta, null)
  }
  assert.equal(monitorDue(m, 99999999), false)
  assert.equal(monitorUpdate(m, running).state, 'cancelled')
})

const request = { name: 'delegate_status', arguments: { taskId: 'test', waitSec: 60 } }
test('installed MCP client receives budget in RequestOptions and caps only the status wait', async () => {
  const client = new Client({ name: 'test', version: '1' })
  const calls = []
  client.request = async (message, options) => {
    calls.push([message.params.arguments.waitSec, options.timeout])
    return { content: [{ type: 'text', text: '{"state":"working"}' }] }
  }
  for (const ms of [120000, 12000, 1000]) {
    const response = await callPeerWithBudget(client, request, ms)
    assert.equal(JSON.parse(response.content[0].text).pollCapped, true)
  }
  assert.deepEqual(calls, [[25, 120000], [7, 12000], [0, 1000]])
  assert.equal(request.arguments.waitSec, 60)
})

test('status timeout means unknown, writes and authorization failures still throw', async () => {
  const error = Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' })
  const client = { async callTool() { throw error } }
  const result = await callPeerWithBudget(client, request)
  assert.equal(JSON.parse(result.content[0].text).state, 'unknown')
  await assert.rejects(callPeerWithBudget(client, { name: 'delegate' }), error)
  error.code = 'E_DENIED'
  await assert.rejects(callPeerWithBudget(client, request), error)
})

test('a stricter peer wait budget wins and raw errors are never rewritten', async () => {
  const response = { content: [{ type: 'text', text: '{"effectiveWaitSec":10}' }] }
  const client = { async callTool() { return response } }
  const capped = await callPeerWithBudget(client, request)
  assert.equal(JSON.parse(capped.content[0].text).effectiveWaitSec, 10)
  response.isError = true
  assert.equal(await callPeerWithBudget(client, request), response)
})

test('a reported progress timestamp, artifact or terminal child resets the delay without an event', () => {
  let m
  let now = 0
  const data = { ...running }
  for (const change of [{}, { lastProgressAt: iso(5000) }, { artifacts: ['x'] }, { agents: [{ name: 'a', phase: 'completed' }] }]) {
    Object.assign(data, change)
    m = monitorUpdate(m, data, { now })
    assert.equal(m.delta, null)
    assert.equal(m.nextPollAt, iso(now + 15000))
    m = monitorUpdate(m, data, { now: now + 15000 })
    assert.equal(m.nextPollAt, iso(now + 45000))
    now += 45000
  }
})
