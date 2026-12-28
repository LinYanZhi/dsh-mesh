import test from 'node:test'
import assert from 'node:assert/strict'
import { register, snapshot } from '../lib/index.js'

const peer = { name: 'A', url: 'https://node.invalid', certFingerprint: 'test', token: 'private' }
const result = data => ({ ok: true, result: { content: [{ text: JSON.stringify(data) }] } })

test('only query pinned peers and project counts without task content', async () => {
  const calls = []
  const { body } = await snapshot([peer, { ...peer, certFingerprint: null }], async (_, args) => {
    calls.push(args)
    return result({ activeCount: 3, staleActiveCount: 1, tasks: ['private'] })
  })
  assert.deepEqual(calls, [{ tool: 'delegate_list', args: { activeOnly: true, limit: 100 }, timeoutMs: 3500 }])
  assert.match(body, /Mesh 查询成功\nMesh 委托在办 3.*其中久未更新 1/)
  assert.doesNotMatch(body, /在线|空闲|蜂巢/)
  assert.match(body, /未配置可信连接/)
  assert.doesNotMatch(body, /private|node.invalid/)
})

test('partial failure never becomes zero or leaks a raw exception', async () => {
  const { body } = await snapshot([peer, peer, peer].map((p, id) => ({ ...p, id })), async p => {
    if (!p.id) throw Error('ECONNREFUSED private')
    return p.id === 1 ? { ok: false } : result({})
  })
  assert.match(body, /拒绝连接.*不可读.*不完整/s)
  assert.doesNotMatch(body, /private|在办 0/)
  assert.match((await snapshot([])).body, /未发现/)
})

test('subscriptions share in-flight work and stop receiving updates after disposal', async () => {
  let panel, count = 0
  register({ panel: (_, p) => { panel = p } }, async () => ({ body: String(++count) }))
  const sent = []
  const stop = panel.data({}, x => sent.push(x.body))
  const other = []
  const end = panel.data({}, x => other.push(x.body))
  stop()
  await new Promise(setImmediate)
  panel.actions.refresh()
  await new Promise(setImmediate)
  end()
  assert.deepEqual(sent, ['正在查询…'])
  assert.deepEqual(other, ['正在查询…', '1', '2'])
})
