const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const {join} = require('node:path')
const {zstdCompressSync} = require('node:zlib')
const snapshot = require('./mesh-progress.cjs')
const task = 'T-202612241200-e168'
const parent = 'a'.repeat(32), child = 'b'.repeat(32)
function fixture(t) {
  const dir = fs.mkdtempSync(join(require('node:os').tmpdir(),'mesh-progress-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.mkdirSync(join(dir,task))
  const put = (name,value)=>fs.writeFileSync(join(dir,task,name+'.json'), JSON.stringify(value))
  const log = (id,events)=>{
    const folder = join(dir,'.dsh','sessions','project',id)
    fs.mkdirSync(folder,{recursive:true})
    const file = join(folder,'session.v4.jsonl.zstd')
    fs.writeFileSync(file,Buffer.concat(events.map(e=>zstdCompressSync(JSON.stringify(e)+'\n'))))
    return file
  }
  return {put,log,get:()=>snapshot(task,dir,dir)}
}
test('multi-frame live progress, baseline, failed write, redaction and partial tail',t=>{
  const {put,log,get}=fixture(t)
  put('request',{sessionId:'session-'+parent,seqBaseline:1})
  put('status',{state:'working',summary:'private'})
  log(parent,[{seq:1,type:'subagent/catalog',data:{name:'old'}},{seq:2,type:'tool/call',data:{name:'subagent',arguments:JSON.stringify({name:'writer',model:'auto/test',prompt:'private'})}},{seq:3,type:'subagent/catalog',data:{name:'writer',childId:child}}])
  const file=log(child,[{type:'tool/call',data:{name:'write',callId:'1',arguments:{file_path:'private/out.md'}}},{type:'tool/result',data:{message:{toolCallId:'1'}}},{type:'tool/call',data:{name:'write',callId:'2',arguments:{file_path:'bad.md'}}},{type:'tool/result',data:{message:{toolCallId:'2',isError:true}}},{type:'tool/call',data:{name:'progress_update',arguments:{changes:[{status:'blocked',note:'private'}]}}},{type:'tool/result',time:1000}])
  fs.appendFileSync(file,Buffer.from([40,181,47]))
  const out=get()
  assert.deepEqual(out.agents,[{name:'writer',model:'auto/test',activity:'tool/result',phase:'blocked',blocked:true,artifacts:['out.md'],updatedAt:'1970-01-01T00:00:01.000Z'}])
  assert.deepEqual(out.warnings,['partial-log'])
  assert.doesNotMatch(JSON.stringify(out),/private/)
})
test('legacy result without logs is bounded and excludes free text',t=>{
  const {put,get}=fixture(t)
  put('result',{state:'done',model_evidence:{subagents:Array.from({length:40},(_,i)=>({name:'agent-'+i,model:'sk-private',finished:'2026-12-24T15:56 +08:00',artifacts:['secret.md','a.md','b.md','c.md','d.md','e.md']}))}})
  const out=get()
  assert.equal(out.agents.length,30)
  assert.equal(out.agents[0].updatedAt,'2026-12-24T07:56:00.000Z')
  assert.equal(out.agents[0].artifacts.length,4)
  assert.doesNotMatch(JSON.stringify(out),/private|secret/)
  assert.throws(()=>snapshot('../bad'))
})
