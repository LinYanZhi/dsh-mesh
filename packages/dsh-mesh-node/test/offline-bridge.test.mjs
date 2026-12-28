import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, saveConfig, loadConfig } from '../src/core/config.js'
import { roleAllow } from '../src/core/roles.js'
import * as bridge from '../src/peer-bridge.js'

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-bridge-'))
  t.after(() => rmSync(home, {recursive:true,force:true}))
  return home
}
const peer = {id:'p',name:'peer',url:'https://peer',certFingerprint:'test'}
const tools = [{name:'delegate',inputSchema:{properties:{requestId:{type:'string'}}}},{name:'delegate_lookup'}]
test('offline capabilities migrate exact defaults only and keep role boundaries', t => {
  const home = sandbox(t)
  const added = ['repo_inspect','delegate_lookup','host_models','delegate_propose_division']
  const config = defaultConfig()
  config.acl.allow = config.acl.allow.filter(x => !added.includes(x))
  saveConfig(config,home)
  const upgraded = loadConfig(home)
  for (const name of added) assert.ok(upgraded.acl.allow.includes(name),name)
  config.acl.allow.push('custom')
  saveConfig(config,home)
  assert.ok(!loadConfig(home).acl.allow.includes('delegate_lookup'))
  assert.ok(!roleAllow('observer').includes('delegate_lookup'))
  assert.ok(roleAllow('controller').includes('delegate_lookup'))
})
test('request is durable before transport, ambiguous writes are never retried', async t => {
  const home = sandbox(t)
  const {listInbox} = await import('../src/core/delegation-ledger.js')
  let calls = 0, id
  const call = async req => {
    calls++
    id = req.arguments.requestId
    assert.ok(id)
    assert.equal(listInbox(home)[0].requestId,id)
    throw Error('offline')
  }
  await assert.rejects(bridge.dispatchFromBridge({home,peer,tools,call,args:{goal:'one'}}), /offline/)
  assert.equal(calls,1)
  assert.equal(listInbox(home)[0].requestId,id)
})
test('a missing notification route does not lose a confirmed task', async t => {
  const home = sandbox(t)
  const {listInbox} = await import('../src/core/delegation-ledger.js')
  const taskId = 'T-202612281200-12345678-123'
  const call = async req => ({content:[{type:'text',text:JSON.stringify({taskId,requestId:req.arguments.requestId,sessionId:'s',verification:{started:true}})}]})
  const reply = await bridge.dispatchFromBridge({home,peer,tools,call,args:{goal:'one'}})
  assert.equal(listInbox(home)[0].taskId,taskId)
  assert.equal(JSON.parse(reply.content[0].text).requestId,listInbox(home)[0].requestId)
  assert.equal(JSON.parse(reply.content[0].text).offline.safeToSleep,false)
})

test('sleep requires declared independent resources, durable acknowledgement and startup', async t => {
  const home = sandbox(t)
  const ready = [{name:'model',location:'target',available:true}]
  for (const [dependencies, started, modern, expected] of [
    [ready,true,true,true], [ready,false,true,false], [ready,true,false,false],
    [[{...ready[0],location:'initiator'}],true,true,false], [[],true,true,false]
  ]) {
    const call = async req => {
      assert.ok(!('dependencies' in req.arguments))
      const result = { taskId:'T-202612281200-12345678-123', requestId:req.arguments.requestId, delivery:{accepted:true}, verification:{started} }
      return {content:[{type:'text',text:JSON.stringify(result)}]}
    }
    const reply = await bridge.dispatchFromBridge({home,peer,tools:modern ? tools : [],call,args:{goal:'job',dependencies}})
    assert.equal(JSON.parse(reply.content[0].text).offline.safeToSleep,expected)
  }
})
