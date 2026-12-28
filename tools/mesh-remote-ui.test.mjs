import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../packages/dsh-mesh/lib/client.js', import.meta.url), 'utf8')
function panel(...responses) {
  const calls = [], state = []
  let cursor, factory, changes = 0
  const react = {
    createElement: (tag, props, ...children) => ({ tag, props, children: children.flat() }),
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = initial
      return [state[i], value => { state[i] = value }]
    }
  }
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(meta) { factory = meta.factory } } },
    document: { body: null },
    fetch: async (url, options) => {
      calls.push({ url, options })
      return { text: async () => JSON.stringify(responses.shift()) }
    }
  })
  const api = factory(id => id === 'react' ? react : null).__test
  function render() {
    cursor = 0
    return api.RemoteOnboarding({ onChanged() { changes++ } })
  }
  function walk(node) { return node?.tag ? [node, ...node.children.flatMap(walk)] : [] }
  const element = key => walk(render()).find(n => n.tag === key || n.props?.['aria-label'] === key || n.props?.placeholder === key || n.children.includes(key)).props
  return { calls, api, element, click: key => element(key).onClick(), changes: () => changes, text: () => JSON.stringify(render()) }
}

const list = { ok: true, clientReady: true, hostReady: false, devices: [
  { deviceId: 'private-id', instance: 'dsh0', name: 'work', online: true },
  { deviceId: 'other-id', instance: 'dsh1', name: 'home', online: false }
] }
function select(p) {
  p.element('目标设备').onChange({ target: { value: '0' } })
  p.element('input').onChange({ target: { value: ' fixture ' } })
}
test('Remote selects an online device and refreshes topology after pairing', async () => {
  const p = panel(list, { ok: true })
  assert.match(p.text(), /stream dsh-mesh\/stream/)
  assert.equal(p.calls.length, 0)
  await p.click('刷新设备')
  assert.equal(p.calls[0].url, '/api/dsh-mesh/remote/devices')
  assert.doesNotMatch(p.text(), /private-id|other-id/)
  assert.equal(p.element('home · dsh1 · 离线').disabled, true)
  assert.equal(p.element('Remote 配对').disabled, true)
  select(p)
  assert.equal(p.element('input').type, 'password')
  assert.equal(p.element('Remote 配对').disabled, false)
  await p.click('Remote 配对')
  const { url, options } = p.calls[1]
  assert.equal(url, '/api/dsh-mesh/remote/pair')
  assert.equal(options.method, 'POST')
  assert.deepEqual(JSON.parse(options.body), { remoteDeviceId: 'private-id', instance: 'dsh0', name: 'work', code: 'fixture' })
  assert.equal(p.changes(), 1)
  assert.equal(p.element('input').value, '')
  assert.match(p.api.peerAddrText({ transport: 'remote' }), /Remote/)
})
test('Remote allows a valid peer alias for a non-ASCII device name', async () => {
  const p = panel({ ...list, devices: [{ ...list.devices[0], name: '工作机' }] }, { ok: true })
  await p.click('刷新设备')
  select(p)
  assert.equal(p.element('Remote 配对').disabled, true)
  p.element('节点别名').onChange({ target: { value: 'work-2' } })
  await p.click('Remote 配对')
  assert.equal(JSON.parse(p.calls[1].options.body).name, 'work-2')
})
test('Remote suppresses raw errors and shows only the requested local code', async () => {
  const p = panel(list, { ok: false, error: 'sensitive' }, { ok: true, pairingCode: 'sample', endpoint: 'sensitive' })
  await p.click('刷新设备')
  select(p)
  await p.click('Remote 配对')
  assert.equal(p.changes(), 0)
  assert.match(p.text(), /配对失败/)
  assert.doesNotMatch(p.text(), /sensitive|fixture/)
  await p.click('生成本机配对码')
  assert.equal(p.calls[2].url, '/api/dsh-mesh/lan/code?role=controller')
  assert.match(p.text(), /sample/)
  assert.doesNotMatch(p.text(), /sensitive/)
  p.click('隐藏配对码')
  assert.doesNotMatch(p.text(), /sample/)
})
