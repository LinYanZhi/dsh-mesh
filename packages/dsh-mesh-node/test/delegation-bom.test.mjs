import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDelegate } from '../src/tools/delegate.js'
import { taskStats } from '../src/tools/cluster.js'

for (const prefix of ['', '\uFEFF']) {
  test(`delegation records with ${prefix ? 'BOM' : 'plain UTF-8'}`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'mesh-bom-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const taskId = 'T-202601010000-bom1'
    const dir = join(home, '.mesh', 'tasks', taskId)
    mkdirSync(dir, { recursive: true })
    const save = (name, value) => writeFileSync(join(dir, name), prefix + JSON.stringify(value), 'utf8')
    const tools = buildDelegate({ home, getConfig: () => ({ acl: { fsRoots: [home] } }) })
    async function invoke(name, args) {
      const response = await tools.find(tool => tool.name === name).handler(args)
      assert.ok(!response.isError, response.content[0].text)
      return JSON.parse(response.content[0].text)
    }
    save('request.json', { taskId, goal: 'fixture' })
    save('status.json', { taskId, state: 'working', summary: '制作中' })
    const progress = await invoke('delegate_status', { taskId })
    assert.equal(progress.state, 'working')
    assert.equal(progress.summary, '制作中')
    assert.equal(taskStats(home).active, 1)
    save('result.json', { answer: 195 })
    save('status.json', { taskId, state: 'done' })
    const done = await invoke('delegate_status', { taskId })
    assert.equal(done.state, 'done')
    assert.equal(done.result.answer, 195)
    assert.equal((await invoke('delegate_list', {})).activeCount, 0)
    assert.equal(taskStats(home).active, 0)
  })
}
