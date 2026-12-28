const test = require('node:test')
const assert = require('node:assert/strict')
const { resolve } = require('node:path')
const { probe, run } = require('./mesh-workspace.cjs')
const root = resolve(__dirname, '..')
const taskId = 'T-202612252245-12345678-abc'
const base = {host:'a',cwd:root,root,branch:'main',head:'abc',tracking:{upstream:'origin/main',sha:'abc',ahead:0,behind:0},dirty:[],venv:{active:true},service:true}
const config = { localHost:'a', peer:'b', local:root, remote:root, python:'backend/.venv/Scripts/python.exe', port:28100 }
const collected = async()=>[base,{...base,host:'b'}]
function receipt(extra={}) {
  return {
    taskId, conversationId:'C-202612252245-abcd', sessionId:'session-1', instance:'dsh',
    createdSession:true, workspace:root, requestPath:'D:/tmp/request.json',
    delivery:{kind:'prompt',accepted:true}, verification:{started:true,seq:1,status:'running'},
    ...extra
  }
}

test('dispatch sends only the agreed fields and confirms both the fresh turn and peer task', async()=>{
  const calls = []
  const before = await run('delegate',config,{goal:'  check docs  ',scope:'read only',acceptance:'report findings'},collected,async(peer,tool,args)=>{
    calls.push([peer,tool,args])
    if (tool === 'delegate') return receipt()
    assert.equal(tool,'delegate_status')
    return {taskId,state:'submitted'}
  })
  assert.deepEqual(calls,[
    ['b','delegate',{goal:'check docs',scope:'read only',acceptance:'report findings',workspace:root}],
    ['b','delegate_status',{taskId}]
  ])
  assert.deepEqual(before.issues,[])
  assert.equal(before.taskId,taskId)
  assert.equal(before.peerTaskState,'submitted')
})

test('dispatch never treats deduplication, a continued session, missing acknowledgements or invalid ids as a new task', async()=>{
  const cases = [
    [{deduped:true},'duplicate-task'],
    [{createdSession:false},'not-fresh-session'],
    [{sessionId:''},'receipt-incomplete'],
    [{conversationId:undefined},'receipt-incomplete'],
    [{requestPath:''},'receipt-incomplete'],
    [{workspace:'D:/elsewhere'},'receipt-workspace'],
    [{delivery:{kind:'prompt',accepted:false}},'delivery-unconfirmed'],
    [{delivery:undefined},'delivery-unconfirmed'],
    [{verification:{started:false,seq:0,status:'idle'}},'start-unconfirmed'],
    [{verification:undefined},'start-unconfirmed'],
    [{taskId:'T-bogus'},'receipt-task-id']
  ]
  for (const [change,code] of cases) {
    let lookedUp = false
    const report = await run('delegate',config,{goal:'check'},collected,async(peer,tool)=>{
      if (tool === 'delegate') return receipt(change)
      lookedUp = true
      return {taskId:change.taskId ?? taskId,state:'working'}
    })
    assert.ok(report.issues.includes(code),`${code}: ${report.issues.join(',')}`)
    assert.equal(lookedUp,code !== 'receipt-task-id',code)
    if (code !== 'receipt-task-id') {
      assert.equal(report.taskId,change.taskId ?? taskId)
      assert.equal(report.peerTaskState,'working')
    }
  }
})

test('dispatch reports an unverifiable peer task without losing the receipt id', async()=>{
  for (const failure of [null,{taskId:'T-202612252245-aaaaaaaa-aaa',state:'done'},{taskId,state:'invented'}]) {
    const report = await run('delegate',config,{goal:'check'},collected,async(peer,tool)=>{
      if (tool === 'delegate') return receipt()
      if (failure === null) throw new Error('peer unavailable')
      return failure
    })
    assert.ok(report.issues.includes('verify-status'))
    assert.equal(report.taskId,taskId)
    assert.equal(report.peerTaskState,undefined)
  }
})

test('delegate rejects missing or non-allow-listed input instead of silently rewriting the request', async()=>{
  for (const input of [
    null, [], {}, {goal:'   '}, {goal:'x',workspace:'other'}, {goal:'x',sessionId:'old'},
    {goal:'x',scope:7}, {goal:'x',acceptance:{}}, {goal:'x'.repeat(8001)}
  ]) {
    await assert.rejects(run('delegate',config,input,collected,assert.fail),/goal|input/i)
  }
})

test('finish requires an actual task id, matching snapshots and configuration before any peer call', async()=>{
  const good = await run('delegate',config,{goal:'check'},collected,async(peer,tool)=>tool === 'delegate' ? receipt() : {taskId,state:'working'})
  for (const taskId of [undefined,'', 'T-bogus', 42]) {
    await assert.rejects(run('finish',config,{...good,taskId},collected,assert.fail),/task/i)
  }
  await assert.rejects(run('finish',config,{...good,config:{...config,port:1}},collected,assert.fail),/config/i)
  await assert.rejects(run('finish',config,{taskId,config},collected,assert.fail),/snapshot/i)
  await assert.rejects(run('finish',config,{...good,source:null},collected,assert.fail),/snapshot/i)
})

test('finish accepts only a matching done task and reports changes on each side', async()=>{
  const report = await run('delegate',config,{goal:'check'},collected,async(peer,tool)=>tool === 'delegate' ? receipt() : {taskId,state:'working'})
  const target = {...base,host:'b',dirty:[' M file']}
  const end = await run('finish',config,report,async()=>[base,target],async(peer,tool,args)=>{
    assert.deepEqual([peer,tool,args],['b','delegate_status',{taskId}])
    return {taskId,state:'done'}
  })
  assert.deepEqual(end.changed,{source:[],target:['dirty']})
  assert.ok(end.issues.includes('target:dirty'))
  assert.equal(end.state,'done')
  assert.deepEqual(end.issues.filter(x=>x.startsWith('task-')),[])
})

test('finish never treats submitted, working, question, failed, cancelled or unknown states as complete', async()=>{
  const report = await run('delegate',config,{goal:'check'},collected,async(peer,tool)=>tool === 'delegate' ? receipt() : {taskId,state:'working'})
  for (const state of ['submitted','accepted','working','stalled','unreported','question','failed','cancelled','',undefined]) {
    const end = await run('finish',config,report,collected,async()=>({taskId,state}))
    assert.ok(end.issues.includes('task-not-done'),String(state))
    if (!state) assert.ok(end.issues.includes('status-invalid'),String(state))
  }
})

test('finish rejects a mismatched status response without sampling or reporting completion', async()=>{
  const report = await run('delegate',config,{goal:'check'},collected,async(peer,tool)=>tool === 'delegate' ? receipt() : {taskId,state:'working'})
  for (const bad of [{taskId:'T-202612252245-aaaaaaaa-aaa',state:'done'},null,[],{taskId,state:'invented'}]) {
    let sampled = false
    const end = await run('finish',config,report,async()=>{sampled=true;return collected()},async()=>bad)
    assert.ok(end.issues.includes('status-invalid'))
    assert.ok(end.issues.includes('task-not-done'))
    assert.equal(sampled,false)
  }
})

test('read local checkout and distinguish absent venv and unreachable service', async () => {
  const s = await probe(root, 'missing-python', 0)
  assert.equal(s.cwd, root)
  assert.equal(s.host, require('node:os').hostname())
  assert.match(s.head, /^[a-f0-9]{40}$/)
  assert.ok(Array.isArray(s.dirty))
  assert.equal(s.venv, null)
  assert.equal(s.service, false)
})

test('wrong host, directory, dirty worktree, divergent Git or unavailable runtime prevents dispatch',async()=>{
  for(const change of [{host:'c'},{cwd:'elsewhere'},{dirty:['?? x']},{head:'def'},{tracking:null},{venv:null},{service:false}]) {
    const report = await run('delegate',config,{goal:'check'},async()=>[base,{...base,host:'b',...change}],assert.fail)
    assert.ok(report.issues.length)
  }
})
