import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../src/core/config.js'
import { startMeshServer } from '../src/server.js'
import { connectPeer } from '../src/core/peer-client.js'
import { dispatchFromBridge } from '../src/peer-bridge.js'
import { reconcileReports } from '../src/core/delegation-report.js'
import { listInbox, markRead } from '../src/core/delegation-ledger.js'

test('real MCP: lose dispatch response, complete offline, reconcile twice without replay', {timeout:20000}, async t => {
  const root = mkdtempSync(join(tmpdir(),'mesh-loopback-'))
  const home = join(root,'sender')
  let prompts = 0
  const host = createServer((req,res) => {
    req.resume()
    const send = obj => res.end(JSON.stringify({ok:true,...obj}))
    if (req.url === '/host/sessions/create') return send({sessionId:'test-session'})
    if (req.url === '/host/prompt') { prompts++; return send({accepted:true}) }
    send({agents:[{id:'test-session',seq:2,status:'running'}]})
  })
  await new Promise(resolve=>host.listen(0,'127.0.0.1',resolve))
  let mesh, connection
  t.after(async()=>{
    await connection?.close()
    await mesh?.close()
    host.close()
    if (root.startsWith(join(tmpdir(),'mesh-loopback-'))) rmSync(root,{recursive:true,force:true})
  })
  writeFileSync(join(root,'host-token'),randomUUID())
  const config = defaultConfig()
  config.acl.fsRoots = [root]
  config.hosts = [{id:'dsh0',enabled:true,url:`http://127.0.0.1:${host.address().port}`}]
  const token = randomUUID()
  mesh = await startMeshServer({home:root,port:0,config,secrets:{inbound:[{id:'laptop',token,role:'controller'}]},log:{error:()=>{}}})
  const peer = {name:'worker',id:'worker',url:mesh.url,token}
  connection = await connectPeer(peer,{home})
  const {tools} = await connection.client.listTools()
  assert.ok(tools.some(x=>x.name==='delegate_lookup'))
  let task
  const call = async request => {
    const reply = await connection.client.callTool(request)
    task = JSON.parse(reply.content[0].text)
    assert.ok(task.taskId,task.code)
    throw Error('connection lost after delivery')
  }
  await assert.rejects(dispatchFromBridge({home,peer,tools,call,args:{goal:'loopback',workspace:root}}),/connection lost after delivery/)
  await connection.close()
  connection = null
  const [pending] = listInbox(home)
  assert.equal(pending.taskId,null)
  assert.equal(pending.requestId,task.requestId)
  const {taskId} = task
  const finish = (file,body) => writeFileSync(join(root,'.mesh','tasks',taskId,file),JSON.stringify({taskId,...body}))
  finish('result.json',{receipt:{verification:'passed'}})
  finish('status.json',{state:'done'})
  const resume = () => reconcileReports(home,{force:true,peers:[peer]})
  await resume()
  const [found] = listInbox(home)
  assert.equal(found.taskId,taskId)
  assert.equal(found.state,'done')
  assert.equal(found.receipt.verification,'passed')
  assert.equal(found.unread,true)
  assert.ok(markRead(home,found.id,found.eventKey))
  await resume()
  assert.equal(listInbox(home)[0].unread,false)
  assert.equal(prompts,1)
})
