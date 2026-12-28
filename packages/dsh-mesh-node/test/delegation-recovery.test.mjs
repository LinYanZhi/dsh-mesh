import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { beginRequest, recordDispatch, listInbox, markRead, hash, identity } from '../src/core/delegation-ledger.js'
import { registerReport, reconcileReports } from '../src/core/delegation-report.js'

const peer = { name: 'target', url: 'https://example.test', certFingerprint: 'pin' }
const taskId = 'T-202612251546-a2c485df-219'
function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-recovery-'))
  const old = process.env.DSH_SESSION_ID
  delete process.env.DSH_SESSION_ID
  t.after(() => {
    if (old === undefined) delete process.env.DSH_SESSION_ID
    else process.env.DSH_SESSION_ID = old
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

test('lost acknowledgement: backfill by request, never redispatch, never trust inbound addresses', async t => {
  const home = setup(t), requestId = randomUUID()
  const args = { goal: 'sensitive', workspace: 'work', fromSessionId: 'forged' }
  assert.equal(beginRequest(home, peer, requestId, args).existing, false)
  assert.equal(beginRequest(home, peer, requestId, args).existing, true)
  assert.throws(() => beginRequest(home, peer, requestId, { ...args, goal: 'changed' }))
  let calls = 0
  const opts = { force: true, peers: [peer], lookup: async (_, id) => {
    calls++
    assert.equal(id, requestId)
    return { taskId, requestId, sessionId: 'remote', fromSessionId: 'forged' }
  }, read: async () => ({ taskId, state: 'done', result: { taskId, receipt: { verification: 'ok' } } }),
  resolve: () => assert.fail('no trusted route') }
  await reconcileReports(home, { ...opts, peers: [{ ...peer, certFingerprint: 'changed' }] })
  assert.equal(calls, 0)
  await reconcileReports(home, opts)
  await reconcileReports(home, opts)
  assert.equal(calls, 1)
  const [entry] = listInbox(home)
  assert.equal(entry.taskId, taskId)
  assert.equal(entry.receipt.verification, 'ok')
  assert.equal(entry.unread, true)
  assert.doesNotMatch(JSON.stringify(entry), /sensitive|forged/)
  assert.equal(markRead(home, entry.id, entry.eventKey), true)
  await reconcileReports(home, opts)
  assert.equal(listInbox(home)[0].unread, false)
})

test('question read marker cannot silence a later cancellation, receipt persists without live session', async t => {
  const home = setup(t), requestId = randomUUID()
  beginRequest(home, peer, requestId, {})
  recordDispatch(home, peer, requestId, { taskId })
  process.env.DSH_SESSION_ID = 'origin'
  registerReport(peer, taskId, undefined, undefined, home)
  let data = { taskId, state: 'question', question: 'which?', questionId: '1' }
  const scan = resolve => reconcileReports(home, { force: true, peers: [peer], read: async () => data, resolve })
  await scan(async () => null)
  const [question] = listInbox(home)
  assert.equal(question.summary, 'which?')
  assert.equal(markRead(home, question.id, question.eventKey), true)
  await scan(() => assert.fail('already read'))
  data = { taskId, state: 'cancelled', result: { taskId, receipt: { remaining: 'tests' } } }
  await scan(async () => null)
  assert.equal(markRead(home, question.id, question.eventKey), false)
  const rows = listInbox(home)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].unread, true)
  assert.equal(rows[0].receipt.remaining, 'tests')
  let sent = 0
  const resolve = async () => () => { sent++; throw Error('lost reply') }
  await scan(resolve)
  await scan(resolve)
  assert.equal(sent, 1)
})

test('CLI register without session retains legacy registry and supports backoff after outage', async t => {
  const home = setup(t)
  const file = join(home, 'delegations.json')
  const tasks = { legacy: { state: 'working' } }
  writeFileSync(file, JSON.stringify({ version: 1, tasks, conversations: {} }))
  assert.equal(registerReport(peer, taskId, { statusRemote: 'status', resultRemote: 'result' }, null, home), 'unavailable')
  let calls = 0
  const scan = force => reconcileReports(home, { peers: [peer], force, read: async () => {
    if (++calls === 1) throw Error('offline')
    return { taskId, state: 'failed', error: 'failed test' }
  } })
  await scan(true)
  await scan(false)
  assert.equal(calls, 1)
  await scan(true)
  assert.equal(listInbox(home)[0].state, 'failed')
  assert.deepEqual(JSON.parse(readFileSync(file)).tasks, tasks)
})

test('two request IDs deduplicated by the peer share one read marker and poll', async t => {
  const home = setup(t)
  for (const id of [randomUUID(), randomUUID()]) {
    beginRequest(home, peer, id, {})
    recordDispatch(home, peer, id, { taskId })
    assert.equal(beginRequest(home, peer, id, {}).existing, true)
  }
  let calls = 0
  await reconcileReports(home, { force: true, peers: [peer], read: async () => {
    calls++
    return { taskId, state: 'done', result: { taskId } }
  } })
  assert.equal(calls, 1)
  assert.equal(listInbox(home).length, 1)
})

test('old local route and terminal claim restore a receipt without contacting the peer', async t => {
  const home = setup(t)
  const dir = join(home, 'reports', hash([identity(peer), taskId]))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'route.json'), JSON.stringify({ peer: identity(peer), taskId, sessionId: 'old' }))
  writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ taskId, state: 'done', receipt: { verification: 'ok' }, delivery: 'accepted' }))
  let calls = 0
  const unexpected = () => { calls++ }
  await reconcileReports(home, { force: true, peers: [peer], read: unexpected, resolve: unexpected })
  assert.equal(calls, 0)
  assert.equal(listInbox(home)[0].receipt.verification, 'ok')
})
