// Self-contained so the same read-only probe runs on both machines.
async function probe(dir, python, port) {
  const path = require('node:path')
  const cwd = require('node:fs').realpathSync(dir)
  const exec = (cmd, ...args) => require('node:child_process').execFileSync(cmd, args, {
    cwd, encoding:'utf8', timeout:5000, stdio:['ignore','pipe','ignore'], windowsHide:true
  })
  const git = (...args) => exec('git','--no-optional-locks','-c','core.quotePath=false',...args).trimEnd()
  const root = path.normalize(git('rev-parse','--show-toplevel'))
  const head = git('rev-parse','HEAD')
  const branch = git('branch','--show-current')
  const upstream = branch && git('for-each-ref','--format=%(upstream:short)',`refs/heads/${branch}`)
  let tracking = null
  if (upstream) {
    const sha = git('rev-parse','@{u}')
    const [ahead,behind] = git('rev-list','--left-right','--count',`HEAD...${sha}`).split(/\s+/).map(Number)
    tracking = { upstream,sha,ahead,behind }
  }
  const dirty = git('status','--porcelain=v1','--untracked-files=all').split('\n').filter(Boolean)
  let venv = null
  if (python) {
    try {
      venv = JSON.parse(exec(path.resolve(cwd,python), '-I','-B','-c',
        'import sys,json;print(json.dumps(dict(executable=sys.executable,version=sys.version.split()[0],prefix=sys.prefix,active=sys.prefix!=sys.base_prefix)))'))
    } catch {}
  }
  let service = null
  if (port != null) {
    service = false
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`,{redirect:'error',signal:AbortSignal.timeout(3000)})
      service = response.ok
      await response.body?.cancel()
    } catch {}
  }
  return { host:require('node:os').hostname(),cwd,root,head,branch,tracking,dirty,node:process.version,venv,service }
}
async function run(mode, config, input, collect, call) {
  const {localHost,peer,local,remote,python,port} = config
  const { isDeepStrictEqual } = require('node:util')
  const path = require('node:path')
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const same = (a,b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a) === path.resolve(b)
  const validTaskId = value => typeof value === 'string' && /^T-\d{12}-(?:[a-f\d]{4}|[a-f\d]{8}-[a-f\d]{3})$/i.test(value)
  const peerStates = new Set(['submitted','accepted','working','stalled','unknown','unreported','question','done','failed','cancelled'])
  let state
  let payload
  if (mode === 'delegate') {
    if (!isRecord(input) || Object.keys(input).some(k => !['goal','scope','acceptance'].includes(k))) throw Error('invalid delegate input')
    if (typeof input.goal !== 'string' || !input.goal.trim() || input.goal.trim().length > 8000) throw Error('missing or invalid goal')
    payload = { goal:input.goal.trim() }
    for (const key of ['scope','acceptance']) {
      if (input[key] === undefined) continue
      if (typeof input[key] !== 'string') throw Error(`invalid input: ${key}`)
      const value = input[key].trim()
      if (value.length > 4000) throw Error(`invalid input: ${key}`)
      if (value) payload[key] = value
    }
  } else if (mode === 'finish') {
    if (!isRecord(input)) throw Error('invalid finish input')
    if (!validTaskId(input.taskId)) throw Error('missing or invalid task id')
    if (!isDeepStrictEqual(input.config,config)) throw Error('config mismatch')
    if (!isRecord(input.source) || !isRecord(input.target)) throw Error('missing snapshots')
    const status = await call(peer,'delegate_status',{taskId:input.taskId})
    if (!isRecord(status) || status.taskId !== input.taskId || !peerStates.has(status.state)) {
      return {config,at:new Date().toISOString(),taskId:input.taskId,state:'invalid',source:null,target:null,issues:['status-invalid','task-not-done']}
    }
    state = status.state
  } else if (mode !== 'check') throw Error('invalid mode')
  const [source,target] = await collect(config)
  const issues = []
  if (localHost.toLowerCase() === peer.toLowerCase()) issues.push('same-host')
  for (const [side,s,host,dir] of [['source',source,localHost,local],['target',target,peer,remote]]) {
    const flag = reason => issues.push(`${side}:${reason}`)
    if (!isRecord(s)) { flag('snapshot'); continue }
    if (typeof s.host !== 'string' || s.host.toLowerCase() !== host.toLowerCase()) flag('host')
    if (!same(s.cwd,dir) || !same(s.root,dir)) flag('directory')
    if (!s.branch || !isRecord(s.tracking) || s.tracking.ahead !== 0 || s.tracking.behind !== 0) flag('tracking')
    if (!Array.isArray(s.dirty)) flag('dirty-invalid')
    else if (s.dirty.length) flag('dirty')
    if (python && (!isRecord(s.venv) || s.venv.active !== true)) flag('venv')
    if (port && s.service !== true) flag('service')
  }
  for (const key of ['branch','head','tracking']) {
    if (!isRecord(source) || !isRecord(target) || JSON.stringify(source[key]) !== JSON.stringify(target[key])) issues.push(`different:${key}`)
  }
  const report = {config,at:new Date().toISOString(),source,target,issues}
  if (mode === 'delegate' && !issues.length) {
    const result = await call(peer,'delegate',{workspace:remote,...payload})
    if (!isRecord(result)) {
      issues.push('receipt-invalid')
    } else {
      if (validTaskId(result.taskId)) report.taskId = result.taskId
      report.workspace = result.workspace
      if (!validTaskId(result.taskId)) issues.push('receipt-task-id')
      if (result.deduped === true) issues.push('duplicate-task')
      if (result.createdSession !== true) issues.push('not-fresh-session')
      if (![result.conversationId,result.sessionId,result.instance,result.requestPath].every(x => typeof x === 'string' && x.trim())) issues.push('receipt-incomplete')
      if (!same(result.workspace,remote)) issues.push('receipt-workspace')
      if (!isRecord(result.delivery) || result.delivery.kind !== 'prompt' || result.delivery.accepted !== true) issues.push('delivery-unconfirmed')
      if (!isRecord(result.verification) || result.verification.started !== true) issues.push('start-unconfirmed')
      if (validTaskId(result.taskId)) {
        try {
          const confirmed = await call(peer,'delegate_status',{taskId:result.taskId})
          if (!isRecord(confirmed) || confirmed.taskId !== result.taskId || !peerStates.has(confirmed.state)) throw Error('status mismatch')
          report.peerTaskState = confirmed.state
        } catch { issues.push('verify-status') }
      }
    }
  }
  if (mode === 'finish') {
    report.taskId = input.taskId
    report.state = state
    if (state !== 'done') issues.push('task-not-done')
    report.changed = {}
    for (const side of ['source','target']) {
      report.changed[side] = isRecord(report[side]) ? Object.keys(report[side]).filter(k=>!isDeepStrictEqual(input[side][k],report[side][k])) : ['snapshot']
    }
    if (report.changed.source.length || report.changed.target.length) issues.push('review-changes')
  }
  return report
}
module.exports = {probe,run}

function call(peer,tool,args) {
  const cli = require('node:path').resolve(__dirname,'../packages/dsh-mesh-node/src/cli.js')
  const raw = require('node:child_process').execFileSync(process.execPath,[cli,'peer','call',tool,'--to',peer,'--args',JSON.stringify(args)],{stdio:['ignore','pipe','ignore'],timeout:45000})
  const response = JSON.parse(raw)
  if (!response.ok || response.peer !== peer || response.result.isError) throw Error('peer unavailable')
  return JSON.parse(response.result.content[0].text)
}
async function collect({local,remote,peer,python,port}) {
  const source = await probe(local,python,port)
  const script = `(${probe})(...JSON.parse(process.argv[1])).then(x=>console.log(JSON.stringify(x)))`
  const result = call(peer,'shell_run',{command:'node',args:['-e',script,'--',JSON.stringify([remote,python,port])],timeoutMs:25000})
  if (result.exitCode !== 0 || result.stdoutTruncated) throw Error('remote probe failed')
  return [source,JSON.parse(result.stdout)]
}
async function main() {
  const [mode,localHost,peer,local,remote,health,python='backend/.venv/Scripts/python.exe'] = process.argv.slice(2)
  const port = Number(health)
  const path = require('node:path')
  if (!['check','delegate','finish'].includes(mode) || ![peer,localHost].every(x=>x && /^[a-z0-9][a-z0-9.-]*$/i.test(x)) || ![local,remote].every(x=>path.isAbsolute(x)) || !Number.isInteger(port) || port<1 || port>65535 || !/^(?:[\w.-]+\/)*\.venv\/Scripts\/python\.exe$/i.test(python) || python.includes('..')) throw Error('usage')
  const config = {localHost,peer,local,remote,port,python}
  const input = mode === 'check' ? {} : JSON.parse(require('node:fs').readFileSync(0,'utf8').replace(/^\uFEFF/,''))
  const report = await run(mode,config,input,collect,call)
  console.log(JSON.stringify(report,null,2))
  if (report.issues.length) process.exitCode = 2
}
if (require.main === module) main().catch(()=>{
  console.error('Workspace check unavailable. Verify arguments, Git, peer shell and input. If dispatch was attempted, check delegate_list before retrying.')
  process.exitCode = 1
})
