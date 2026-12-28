import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkReport, registerReport } from '../src/core/delegation-report.js'
import { requestedModel, verifyModel } from '../src/core/delegation-model.js'
import { selectFreshModel } from '../../dsh-mesh-host/lib/selection.js'
import { buildDelegate } from '../src/tools/delegate.js'

const selection = { provider: 'fixture', model: 'family/model', reasoning_effort: 'high' }
test('MCP preserves route, rejects partial, continuation, old host and normalization', async () => {
  const tool = buildDelegate({}).find(t => t.name === 'delegate')
  const input = tool.inputSchema.parse({ goal: 'test', ...selection })
  assert.deepEqual(requestedModel(input), selection)
  assert.equal(requestedModel({}), undefined)
  assert.throws(() => requestedModel({ model: 'x' }), /E_MODEL_UNSUPPORTED/)
  assert.throws(() => requestedModel(input, 'existing'), /E_MODEL_UNSUPPORTED/)
  assert.throws(() => verifyModel(selection, {}), /E_MODEL_MISMATCH/)
  const agent = { model: { select() {}, current: () => ({}) } }
  for (const resolveCallConfig of [v => v, v => ({ ...v, reasoningEffort: 'low' })]) {
    await assert.rejects(selectFreshModel(agent, { resolveCallConfig }, selection), /E_MODEL_MISMATCH/)
  }
})

for (const terminal of ['done', 'failed']) test(`source notification question → ${terminal} once`, async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-report-'))
  const old = process.env.DSH_SESSION_ID
  t.after(() => {
    if (old === undefined) delete process.env.DSH_SESSION_ID
    else process.env.DSH_SESSION_ID = old
    rmSync(home, { recursive: true, force: true })
  })
  const peer = { name: 'fixture', certFingerprint: 'pin' }
  const taskId = 'T-202601010000-abcd'
  const register = () => registerReport(peer, taskId, undefined, selection, home)
  delete process.env.DSH_SESSION_ID
  assert.equal(register(), 'unavailable')
  process.env.DSH_SESSION_ID = 'origin'
  assert.equal(register(), 'registered')
  process.env.DSH_SESSION_ID = 'other'
  assert.equal(register(), 'already-bound')
  const root = join(home, 'reports')
  const dir = join(root, readdirSync(root)[0])
  const sent = []
  const data = { taskId, state: 'question', question: 'untrusted', fromSessionId: 'other' }
  const run = (peers = [peer]) => checkReport(home, dir, peers, async () => data, async (_, route) => {
    assert.equal(route.sessionId, 'origin')
    return text => { sent.push(text); return { accepted: true } }
  })
  await run([{ ...peer, certFingerprint: 'changed' }])
  assert.equal(sent.length, 0)
  await Promise.all([run(), run()])
  data.heartbeatAt = 'later'
  await run()
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0], /untrusted|other/)
  data.question = 'second'
  await run()
  data.state = terminal
  data.result = { receipt: { verification: 'passed', push: false, model: 'forged' } }
  await run()
  await run()
  assert.equal(sent.length, 3)
  const record = JSON.parse(readFileSync(join(dir, 'terminal.json'), 'utf8'))
  assert.equal(record.delivery, 'accepted')
  assert.equal(record.receipt.model, selection.model)
  assert.equal(record.receipt.verification, 'passed')
  assert.equal(record.receipt.push, false)
  assert.equal(record.receipt.sync, null)
})

test('resume after offline peer and unavailable source delivers once across scans', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-resume-'))
  const old = process.env.DSH_SESSION_ID
  t.after(() => {
    if (old === undefined) delete process.env.DSH_SESSION_ID
    else process.env.DSH_SESSION_ID = old
    rmSync(home, { recursive: true, force: true })
  })
  process.env.DSH_SESSION_ID = 'origin'
  const peer = { name: 'fixture', certFingerprint: 'pin' }
  const taskId = 'T-202612251546-a2c485df-219'
  assert.equal(registerReport(peer, taskId, undefined, selection, home), 'registered')
  const root = join(home, 'reports')
  const dir = join(root, readdirSync(root)[0])
  const read = async () => ({ taskId, state: 'failed' })
  await assert.rejects(checkReport(home, dir, [peer], async () => { throw Error('offline') }), /offline/)
  await checkReport(home, dir, [peer], read, async () => null)
  assert.deepEqual(readdirSync(dir), ['route.json'])
  let count = 0
  const scan = () => checkReport(home, dir, [peer], read, async () => text => {
    assert.match(text, /failed/)
    count++
    return { accepted: true }
  })
  await Promise.all([scan(), scan()])
  await scan()
  assert.equal(count, 1)
})
