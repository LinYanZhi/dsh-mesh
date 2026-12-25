// Run on the task owner. Only the projection below crosses the peer boundary.
function snapshot(task, root = '.mesh/tasks', home = require('node:os').homedir()) {
  const fs = require('node:fs')
  const { join, basename } = require('node:path')
  const { zstdDecompressSync } = require('node:zlib')
  if (!/^T-\d{12}-[a-f\d]{4}$/i.test(task)) throw Error('invalid task')
  const warnings = new Set()
  const agents = new Map()
  function parse(text) {
    try { return JSON.parse(text) } catch { return null }
  }
  function record(name) {
    const file = join(root, task, name + '.json')
    if (!fs.existsSync(file)) return {}
    if (fs.statSync(file).size > 4194304) throw Error('oversize')
    const data = parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (!data || (data.taskId && data.taskId !== task)) throw Error('bad record')
    return data
  }
  const request = record('request'), status = record('status'), result = record('result')
  if (!request.sessionId && !status.state && !result.state) throw Error('missing')
  const phase = value => ['accepted','working','question','blocked','done','failed','cancelled','completed','running','idle','interrupted'].includes(value) ? value : 'unknown'
  function time(value) {
    if (!value) return null
    const date = new Date(typeof value === 'string' ? value.replace(/ ([-+]\d\d:)/, '$1') : value)
    return Number.isFinite(+date) ? date.toISOString() : null
  }
  function safe(value, pattern) {
    return typeof value === 'string' && pattern.test(value) && !/sk-|token|secret|passw|api[_-]?key|[a-z\d]{32}/i.test(value) ? value : null
  }
  function agent(name) {
    if (!safe(name, /^[a-z][a-z0-9-]{0,31}$/i)) return null
    if (!agents.has(name)) {
      if (agents.size >= 30) { warnings.add('agent-limit'); return null }
      agents.set(name, { name, model:null, activity:null, phase:'unknown', artifacts:[], blocked:null, updatedAt:null })
    }
    return agents.get(name)
  }
  function artifact(a, path) {
    if (typeof path !== 'string') return
    const file = safe(basename(path.replaceAll('\\','/')), /^[\p{L}\p{N}._-]{1,90}\.(?:md|html|py|js|ts|json|csv|pdf|docx|xlsx|png|txt)$/iu)
    if (file && !a.artifacts.includes(file)) a.artifacts = [...a.artifacts.slice(-3), file]
  }
  const model = value => safe(value, /^[a-z\d._/-]{1,96}$/i)
  const id = value => typeof value === 'string' && /^(?:session-)?[a-f\d-]{32,36}$/i.test(value)
  function locate(dir, key) {
    if (!id(key)) return
    const uuid = key.replace(/^session-/, '')
    for (const name of [key,uuid,'session-'+uuid]) {
      for (const leaf of ['session.v4.jsonl.zstd','session.v3.jsonl.zstd','session.jsonl']) {
        const file = join(dir,name,leaf)
        if (fs.existsSync(file)) return file
      }
    }
  }
  function* events(file) {
    if (!file) { warnings.add('log-missing'); return }
    try {
      if (fs.statSync(file).size > 128*1024**2) throw Error()
      let data = fs.readFileSync(file), pending = Buffer.alloc(0), total = 0
      while (data.length) {
        let chunk = data, used = data.length
        if (file.endsWith('.zstd')) {
          if (data.length < 9) throw Error('short frame')
          const frame = zstdDecompressSync(data,{info:true,maxOutputLength:32*1024**2})
          chunk = frame.buffer
          used = frame.engine.bytesWritten
        }
        total += chunk.length
        if (!used || total > 512*1024**2) throw Error()
        data = data.subarray(used)
        const bytes = pending.length ? Buffer.concat([pending,chunk]) : chunk
        let start = 0, end
        while ((end = bytes.indexOf(10,start)) >= 0) {
          const event = parse(bytes.toString('utf8',start,end))
          if (event) yield event
          else if (end > start) warnings.add('invalid-line')
          start = end + 1
        }
        pending = bytes.subarray(start)
        if (pending.length > 32*1024**2) throw Error()
      }
      if (pending.length) {
        const event = parse(pending.toString())
        if (event) yield event
        else warnings.add('partial-log')
      }
    } catch { warnings.add('partial-log') }
  }
  const children = new Map()
  let parent, folder
  for (const dir of [process.env.DSH_HOME, ...fs.readdirSync(home).filter(x=>/^\.dsh[\d-]*$/.test(x)).map(x=>join(home,x))]) {
    if (!dir || !fs.existsSync(join(dir,'sessions'))) continue
    for (const slug of fs.readdirSync(join(dir,'sessions'))) {
      folder = join(dir,'sessions',slug)
      parent = locate(folder,request.sessionId)
      if (parent) break
    }
    if (parent) break
  }
  const until = time(result.finishedAt)
  for (const e of events(parent)) {
    if (e.seq <= (request.seqBaseline ?? -1) || (until && time(e.time)>until)) continue
    const d = e.data || e
    if (e.type === 'tool/call' && ['subagent','subagent_fork'].includes(d.name)) {
      const args = typeof d.arguments === 'string' ? parse(d.arguments) : d.arguments
      const a = agent(args?.name)
      if (a) a.model = model(args.model)
    }
    if (e.type === 'subagent/catalog') {
      const a = agent(d.name)
      if (a) children.set(a, d.childId)
    }
  }
  for (const [a,key] of children) {
    const writes = new Map()
    for (const e of events(locate(folder,key))) {
      const d = e.data || e, at = time(e.time)
      if (until && at > until) continue
      if (e.type === 'request/header') a.model = model(d.header?.model) || a.model
      if (!['turn/start','turn/end','tool/call','tool/result','assistant/message','step/start'].includes(e.type)) continue
      a.updatedAt = at || a.updatedAt
      a.activity = e.type
      if (a.phase !== 'blocked' || e.type === 'turn/start') a.phase = 'running'
      if (e.type === 'turn/end') a.phase = phase(d.reason?.kind || d.reason)
      if (e.type === 'tool/call') {
        const args = typeof d.arguments === 'string' ? parse(d.arguments) : d.arguments
        if (['write','edit','read','pwsh','apply_patch','progress_update','ask_user_question'].includes(d.name)) a.activity = d.name
        if (['write','edit'].includes(d.name) && d.callId) writes.set(d.callId,args?.file_path)
        if (d.name === 'ask_user_question') a.phase = 'blocked'
        if (d.name === 'progress_update' && Array.isArray(args?.changes)) {
          if (args.changes.some(x=>x?.status==='blocked')) a.phase = 'blocked'
          else if (args.changes.some(x=>['doing','done'].includes(x?.status))) a.phase = 'running'
        }
      }
      if (e.type === 'tool/result' && !d.message?.isError) artifact(a,writes.get(d.message?.toolCallId))
    }
  }
  const legacy = result.model_evidence?.subagents || result.subagents || status.subagents || []
  for (const item of Array.isArray(legacy) ? legacy : []) {
    const a = agent(item?.name)
    if (!a) continue
    a.model ||= model(item.model)
    a.updatedAt ||= time(item.updatedAt || item.finished || item.started)
    if (a.phase === 'unknown') a.phase = time(item.finished) ? 'completed' : phase(item.phase || item.state)
    a.activity ||= time(item.finished) ? 'reported-finish' : null
    const group = result.deliverables?.[a.name] || result.deliverables?.[a.name.replace(/-author$/,'').replaceAll('-','_')]
    if (group?.page || group?.draft || item.artifacts?.length) a.artifacts = []
    for (const file of [group?.page,group?.draft,...(Array.isArray(item.artifacts) ? item.artifacts : [])]) artifact(a,file)
  }
  for (const a of agents.values()) a.blocked = ['blocked','question'].includes(a.phase) ? true : ['done','completed'].includes(a.phase) ? false : null
  return {task,state:phase(status.state || result.state),updatedAt:time(status.heartbeatAt) || until,agents:[...agents.values()],warnings:[...warnings]}
}
module.exports = snapshot
if (require.main === module) {
  try {
    const [task,peer] = process.argv.slice(2)
    if (!peer) console.log(JSON.stringify(snapshot(task)))
    else {
      const cli = require('node:path').resolve(__dirname,'../packages/dsh-mesh-node/src/cli.js')
      const source = `try { console.log(JSON.stringify((${snapshot})(process.argv[1]))) } catch { process.exitCode=1 }`
      const args = JSON.stringify({command:'node',args:['-e',source,'--',task]})
      const response = require('node:child_process').execFileSync(process.execPath,[cli,'peer','call','shell_run','--to',peer,'--args',args],{stdio:['ignore','pipe','ignore'],timeout:30000})
      const run = JSON.parse(JSON.parse(response).result.content[0].text)
      if (run.exitCode || run.stdoutTruncated) throw Error()
      console.log(JSON.stringify(JSON.parse(run.stdout)))
    }
  } catch { console.error('Mesh progress unavailable. Check task ID, task root, peer access and Node zstd support.'); process.exitCode = 1 }
}
