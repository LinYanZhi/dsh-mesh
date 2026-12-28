import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const [kit, dir = '.'] = process.argv.slice(2)
const { createTestHost } = await import(pathToFileURL(resolve(kit, 'lib/testing.js')))
const { apply } = await import(pathToFileURL(resolve(dir, 'lib/index.js')))
const host = createTestHost({ dir: resolve(dir) })
try {
  apply(host.ctx)
  assert.deepEqual(host.registrations().panels, ['peers'])
  await host.view('peers', { sessionId: 'test' })
  const feed = host.subscribe('peers')
  for (let i = 0; i < 2; i++) {
    const before = feed.data?.stamp
    if (i) await host.invoke('peers', { surface: 'panel', action: 'refresh' })
    const deadline = Date.now() + 15000
    while ((!feed.data?.stamp || before === feed.data.stamp) && Date.now() < deadline) await delay(100)
    assert.ok(feed.data?.stamp && feed.data.stamp !== before, 'no new snapshot')
    console.log(feed.data)
    assert.match(feed.data.body, /· Mesh 查询成功\nMesh 委托在办/)
    assert.deepEqual(feed.errors, [])
  }
  feed.stop()
  assert.deepEqual(host.violations, [])
} finally { host.dispose() }
