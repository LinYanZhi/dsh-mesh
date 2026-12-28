import test from 'node:test'
import assert from 'node:assert/strict'
import { restart } from './restart-dsh-instance.mjs'
const host = pid => ({ ok: true, node: { pid }, agents: [], tools: ['ping'] })
const noop = async () => {}
test('refuse a changed host before relaunch', async () => {
  let pid = 1
  await assert.rejects(restart(() => host(pid++), assert.fail, noop, 1), /host changed/)
})
test('propagate launcher failure', async () => {
  await assert.rejects(restart(() => host(1), () => { throw Error('launch failed') }, noop, 1), /launch failed/)
})
test('busy or malformed host never stops', async () => {
  for (const info of [{}, { ...host(1), agents: [{status:'running'}] }]) {
    await assert.rejects(restart(() => info, assert.fail, noop, 1), /busy|invalid/)
  }
})
test('unchanged PID and empty bridge fail', async () => {
  for (const next of [host(1), {...host(2), tools:[]}]) {
    let started = false
    await assert.rejects(restart(() => started ? next : host(1), () => { started = true }, noop, 2), /no healthy/)
  }
})
test('wait through downtime until a different host answers', async () => {
  let n = 0
  const result = await restart(() => { if (++n === 3) throw Error('offline'); return host(n < 4 ? 1 : 2) }, pid => assert.equal(pid, 1), noop, 2)
  assert.deepEqual(result, { before: 1, after: 2 })
})
