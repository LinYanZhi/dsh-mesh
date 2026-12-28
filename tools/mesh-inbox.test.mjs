import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { offlineRoutes } from '../packages/dsh-mesh/lib/offline.js'
import { trackTask, saveObservation } from '../packages/dsh-mesh-node/src/core/delegation-ledger.js'

async function fixture(t, legacy = false, live = false) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-inbox-'))
  const file = join(home, 'config.json')
  writeFileSync(file, JSON.stringify({acl:{allow:[]},delegation:{other:true}}))
  t.after(() => rmSync(home,{recursive:true,force:true}))
  const item = {id:'1',taskId:'T-1',eventKey:'done',peerName:'desk',state:'done',unread:true,token:'hidden'}
  const core = {
    listInbox: () => [item],
    markRead: (_,id,event) => { assert.equal(id,item.id); assert.equal(event,item.eventKey); item.unread=false; return true },
    saveConfig: config => writeFileSync(file, JSON.stringify(config)),
    validateModelPool: pool => pool,
    proposeForHost: (config, input) => ({goal:input.goal,assignments:config.delegation.modelPool})
  }
  const routes = offlineRoutes(home, async name => {
    if (legacy) throw Error('missing')
    return live ? import(`../packages/dsh-mesh-node/src/core/${name}.js`) : core
  })
  const server = createServer((req,res) => routes.find(x => x.path===req.url).handler(req,res))
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const call = (path,body,headers={}) => fetch(origin+'/api/dsh-mesh/'+path, body ? {method:'POST',headers:{origin,'Content-Type':'application/json','X-Mesh-Panel':'1',...headers},body:JSON.stringify(body)} : {})
  return {call,item,file,home}
}
test('real ledger events and pool validation work in an isolated node home',async t=>{
  const {call,home}=await fixture(t,false,true)
  const row=trackTask(home,{name:'desk',id:'peer'},'T-202612281200-abcd')
  saveObservation(home,row,{state:'done',eventKey:'test',summary:'delivered'})
  const {items}=await (await call('inbox')).json()
  assert.equal(items[0].summary,'delivered')
  assert.equal((await call('delegations/read',{id:row.id,eventKey:'test'})).status,200)
  const {version}=await (await call('models')).json()
  assert.equal((await call('models/save',{version,modelPool:[{}]})).status,400)
  const proposal=await (await call('models/propose',{goal:'test',tasks:[{role:'dev',task:'build'}]})).json()
  assert.equal(proposal.proposal.assignments[0].status,'unavailable')
  assert.equal(proposal.proposal.requiresConfirmation,true)
})
test('inbox isolates data and acknowledges only the displayed event from the local origin',async t => {
  const {call,item} = await fixture(t)
  const body = await (await call('inbox')).json()
  assert.equal(body.unreadCount,1); assert.equal(body.items[0].token,undefined)
  const ack = {id:item.id,eventKey:item.eventKey}
  for (const headers of [{origin:'https://invalid.example'},{'X-Mesh-Panel':''},{'Content-Type':'text/plain'}]) {
    assert.equal((await call('delegations/read',ack,headers)).status,403)
  }
  assert.equal((await call('delegations/read',{...ack,eventKey:'old'})).status,409)
  assert.ok(item.unread)
  assert.equal((await call('delegations/read',ack)).status,200)
  assert.equal((await (await call('inbox')).json()).unreadCount,0)
})
test('pool edits preserve other config, reject stale writes, and preview without dispatch',async t => {
  const {call,file} = await fixture(t)
  const {version}=await (await call('models')).json()
  const modelPool=[{id:'a',provider:'p',model:'m'}]
  assert.equal((await call('models/save',{version,modelPool,acl:{allow:['extra']}})).status,200)
  assert.deepEqual(JSON.parse(readFileSync(file)),{acl:{allow:[]},delegation:{other:true,modelPool}})
  assert.equal((await call('models/save',{version,modelPool:[]})).status,409)
  const proposal=await (await call('models/propose',{goal:'test',tasks:[{role:'dev',task:'build'}]})).json()
  assert.deepEqual(proposal.proposal.assignments,modelPool)
})
test('older node does not break the existing panel',async t=>{
  const {call}=await fixture(t,true)
  assert.equal((await call('inbox')).status,501)
})
