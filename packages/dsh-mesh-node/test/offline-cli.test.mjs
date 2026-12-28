import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { saveConfig, loadConfig, defaultConfig } from '../src/core/config.js'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-cli-'))
  t.after(() => rmSync(home, { recursive:true, force:true }))
  saveConfig({ ...defaultConfig(), delegation:{ other:'keep' } }, home)
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), ...args], {
    env:{ ...process.env, DSH_MESH_HOME:home }, encoding:'utf8', timeout:15000
  })
  return { home, run }
}

test('offline CLI preserves other settings and refuses malformed updates', t => {
  const { home, run } = fixture(t)
  const file = join(home, 'pool.json')
  writeFileSync(file, '\ufeff[{"id":"sample","provider":"test","model":"fake"}]')
  const result = run('models','pool','--args-file',file)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(run('models','pool').stdout)[0].id, 'sample')
  writeFileSync(file, '[{}]')
  assert.equal(run('models','pool','--args-file',file).status, 1)
  const { delegation } = loadConfig(home)
  assert.equal(delegation.other, 'keep')
  assert.equal(delegation.modelPool[0].id, 'sample')
  assert.equal(run('delegate','send','--help').status, 0)
  assert.deepEqual(JSON.parse(run('delegate','inbox').stdout), [])
  assert.equal(run('delegate','read','--id','x').status, 1)
  assert.equal(run('delegate','send','--dry-run').status, 1)
})

test('CLI checks lookup capability before sending and persists a request even if the reply is lost', async t => {
  const { home } = fixture(t)
  const { sendReliable } = await import('../scripts/lib/mesh-delegate/offline.mjs')
  const { listInbox } = await import('../src/core/delegation-ledger.js')
  const peer = { name:'test',id:'sample',url:'https://test.invalid' }
  const args = { goal:'fake', requestId:randomUUID() }
  const tools = [{name:'delegate',inputSchema:{properties:{requestId:{type:'string'}}}}]
  let sends = 0, closes = 0, lookups = 0
  const connect = async () => ({client:{listTools:async()=>({tools}),callTool:async request=>{
    if (request.name === 'delegate_lookup') {
      lookups++
      assert.deepEqual(request.arguments, {requestId:args.requestId})
      return {content:[{type:'text',text:JSON.stringify({requestId:args.requestId,state:'unknown'})}]}
    }
    sends++
    assert.equal(request.arguments.requestId,args.requestId)
    throw Error('lost response')
  }},close:async()=>{closes++}})
  await assert.rejects(sendReliable(home, peer, args, connect), /E_OFFLINE_UNSUPPORTED/)
  assert.equal(sends, 0)
  tools.push({name:'delegate_lookup'})
  await assert.rejects(sendReliable(home, peer, args, connect), /lost response/)
  assert.equal(listInbox(home)[0].requestId, args.requestId)
  const retry = await sendReliable(home, peer, args, connect)
  assert.equal(retry.offline.safeToSleep, false)
  assert.equal(sends, 1)
  assert.equal(lookups, 1)
  assert.equal(closes, 3)
})
