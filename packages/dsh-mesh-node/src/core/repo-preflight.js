import { realpathSync, readdirSync, lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { z } from 'zod'
import { isInsideRoots } from './config.js'
import { runGit } from './git-exec.js'
import { loadPeers } from './pairing.js'
import { callPeerTool } from './peer-client.js'

const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const refName = z.string().min(1).max(512).regex(/^(?!-)[^\s\0:]+$/)
export const inspectInput = z.object({
  path: z.string().min(1).max(4096), ref: refName.optional(),
  maxCommits: z.number().int().min(1).max(500).optional(), base: oid.optional(),
  skip: z.number().int().min(1).max(4999).optional()
}).strict()
function issue(code, message) {
  return Object.assign(new Error(message), { code })
}
export function offlineReadiness(dependencies) {
  const items = z.array(z.object({
    name:z.string().trim().min(1).max(128),
    location:z.enum(['initiator','target','external','unknown']),
    available:z.boolean().optional()
  })).min(1).max(100).safeParse(dependencies)
  if (!items.success) return {status:'unknown', reason:'missing_or_invalid_declarations'}
  const blocked = items.data.filter(d=>d.location==='initiator' || d.available===false).map(d=>d.name)
  const unknown = items.data.filter(d=>!blocked.includes(d.name) && (d.location==='unknown' || d.available!==true)).map(d=>d.name)
  return {status:blocked.length ? 'blocked' : unknown.length ? 'unknown' : 'ready', blocked, unknown, source:'declarations'}
}
function dirtySummary(text) {
  const rows = text.split('\0').filter(Boolean)
  const result = {staged:0, modified:0, unmerged:0, untracked:0, paths:[], truncated:rows.length>200}
  for (const row of rows) {
    const code = row.slice(0,2)
    if (code==='??') result.untracked++
    else if (['DD','AU','UD','UA','DU','AA','UU'].includes(code)) result.unmerged++
    else {
      if (code[0]!==' ') result.staged++
      if (code[1]!==' ') result.modified++
    }
    if (result.paths.length<200) result.paths.push(row.slice(3))
  }
  return result
}

function activeTasks(acl, roots) {
  if (!acl.allow?.includes('delegate_list') || acl.deny?.includes('delegate_list')) return null
  const dir = join(acl.fsRoots[0],'.mesh','tasks')
  if (!isInsideRoots(dir,acl.fsRoots)) return null
  const tasks = []
  try {
    const ids = readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory() && /^T-\d{12,14}-[a-f0-9-]{4,36}$/i.test(e.name))
    if (ids.length>500) return null
    for (const {name:taskId} of ids) {
      const record = name=>{
        const file = join(dir,taskId,name+'.json')
        const stat = lstatSync(file)
        if (!stat.isFile() || stat.size>65536 || !isInsideRoots(file,acl.fsRoots)) return null
        return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''))
      }
      const req = record('request')
      if (req?.taskId!==taskId || !req.workspace || !isAbsolute(req.workspace) || !isInsideRoots(req.workspace,roots)) continue
      let state = 'submitted'
      try { state = record('status')?.state } catch (error) { if (error.code!=='ENOENT') state='unknown' }
      if (!['done','failed','cancelled'].includes(state)) tasks.push({taskId,state:['submitted','accepted','working','question'].includes(state)?state:'unknown'})
    }
  } catch { return null }
  return tasks
}

export async function inspectRepo(input, { config, signal }) {
  const {path, ref='HEAD', maxCommits=200, base, skip=0} = inspectInput.parse(input)
  const allowed = p => isAbsolute(p) && isInsideRoots(p, config.acl?.fsRoots)
  if (!allowed(path)) throw issue('E_DENIED','repository outside allowed roots')
  const timeout = config.limits?.gitTimeoutMs ?? 20000
  const git = async (dir, ...args) => {
    const out = await runGit(['--no-optional-locks','--no-lazy-fetch','--no-replace-objects',
      '-c','core.fsmonitor=false','-C',dir,...args], {timeout, signal, maxBuffer: 2**20})
    if (out.error) throw issue(out.timedOut ? 'E_GIT_TIMEOUT' : /not a git repository/i.test(out.stderr) ? 'E_NOT_GIT' : 'E_GIT_EXIT', 'Git inspection failed: '+args[0])
    return out.stdout.replace(/\r?\n$/, '')
  }
  const root = realpathSync(await git(path,'rev-parse','--show-toplevel'))
  if (!allowed(root)) throw issue('E_DENIED','repository root outside allowed roots')
  const run = (...args) => git(root,...args)
  const head = await run('rev-parse','--verify','--end-of-options',ref+'^{commit}')
  if (base) {
    await run('merge-base','--is-ancestor',base,head)
    const paths = await run('diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',base,head,'--')
    return {head, paths: paths.split('\0').filter(Boolean)}
  }
  const rows = (await run('rev-list','--topo-order','--parents',`--skip=${skip}`,'-n',String(maxCommits+1),head,'--')).split('\n').filter(Boolean)
  const commitGraph = rows.slice(0,maxCommits).map(row=>row.trim().split(' '))
  if (skip) return {head, commitGraph, truncated:rows.length>maxCommits}
  const isShallow = await run('rev-parse','--is-shallow-repository')==='true'
  const branch = await run('branch','--show-current')
  const branches = (await run('for-each-ref','--format=%(refname:short)','refs/heads/')).split('\n').filter(Boolean)
  const upstreamName = branch && await run('for-each-ref','--format=%(upstream:short)',`refs/heads/${branch}`)
  let upstream = null
  if (upstreamName) {
    const sha = await run('rev-parse','@{u}')
    const [ahead,behind] = (await run('rev-list','--left-right','--count',`HEAD...${sha}`)).split(/\s+/).map(Number)
    upstream = {name:upstreamName,sha,ahead,behind}
  }
  const trees = (await run('worktree','list','--porcelain','-z')).split('\0\0').filter(Boolean)
  const worktrees = []
  for (const tree of trees.slice(0,32)) {
    const [first,...attrs] = tree.split('\0')
    const path = normalize(first.slice('worktree '.length))
    if (!allowed(path) || attrs.includes('bare')) continue
    const current = {path, branch:attrs.find(a=>a.startsWith('branch '))?.slice('branch refs/heads/'.length) ?? null,
      head:attrs.find(a=>a.startsWith('HEAD '))?.slice(5) ?? null,dirty:null}
    worktrees.push(current)
    try {
      current.dirty = dirtySummary(await git(path,'status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=all'))
    } catch (error) { if (signal?.aborted) throw error }
  }
  const dirty = worktrees.find(w=>w.path===normalize(root))?.dirty
  if (!dirty) throw issue('E_GIT_STATUS','working tree unavailable')
  return {root,ref,head,branch,branches,upstream,dirty,worktrees,isShallow,worktreesLimited:worktrees.length!==trees.length,
    activeDelegations:activeTasks(config.acl,worktrees.map(w=>w.path)),commitGraph,truncated:rows.length>maxCommits}
}

async function remoteInspect(peer, args, home) {
  const entry = loadPeers(home).items.find(item=>item.name===peer || item.id===peer)
  if (!entry) throw issue('E_NOT_PAIRED','unpaired peer')
  return (await callPeerTool(entry,{home,tool:'repo_inspect',args})).result
}

// Walk every parent until the first shared vertex on each path. A missing
// frontier can hide unique commits, even if another path found a common base.
function frontier(graph, other) {
  const shared = new Set(), unique = new Set(), stack = [graph.keys().next().value]
  while (stack.length) {
    const id = stack.pop()
    if (other.has(id)) { shared.add(id); continue }
    if (unique.has(id)) continue
    if (!graph.has(id)) throw issue('window_exhausted','incomplete history')
    unique.add(id)
    stack.push(...graph.get(id))
  }
  return {shared,unique:[...unique]}
}
function graphOf({commitGraph,head},limit) {
  const rows = z.array(z.array(oid).min(1).max(128)).min(1).max(limit).parse(commitGraph)
  const graph = new Map(rows.map(([id,...parents])=>[id,parents]))
  if (rows[0][0]!==head || graph.size!==rows.length) throw issue('invalid_snapshot','invalid graph')
  return graph
}
export async function repoPreflight(input, {home,config,signal,inspectPeer=remoteInspect}) {
  const {local,remote,peer,localRef,remoteRef,maxCommits=200} = input
  const report = {relation:'unknown',advisory:true, offline:offlineReadiness(input.dependencies)}
  const left = (base,page)=>inspectRepo({path:local,ref:localRef,maxCommits,base,...page},{config,signal})
  const right = async (base,page)=>{
    const reply = await inspectPeer(peer,{path:remote,ref:remoteRef,maxCommits,base,...page},home)
    const data = JSON.parse(reply.content[0].text)
    if (reply.isError) throw issue(data.code,'remote inspection failed')
    return data
  }
  try {
    const [a,b] = await Promise.all([left(),right()])
    report.local = a
    report.remote = b
    if (a.isShallow || b.isShallow) return {...report,unknownReason:'shallow_history'}
    // Extend only a truncated window, checking both observed tips for drift.
    // Transfer only ancestry metadata. Never import Git objects into either repo.
    let x,y,limit=maxCommits
    for (;;) {
      const l = graphOf(a,limit), r = graphOf(b,limit)
      try {
        x = frontier(l,r)
        y = frontier(r,l)
        break
      } catch (error) {
        if (error.code!=='window_exhausted' || input.deep!==true || limit>=5000) throw error
        const count = Math.min(500,5000-limit)
        const extend = async (data,read)=>{
          if (!data.truncated) return
          if (data.commitGraph.length!==limit) throw issue('invalid_snapshot','incomplete page')
          const next = await read(undefined,{skip:limit,maxCommits:count})
          if (data.head!==next.head) throw issue('ref_changed','reference changed')
          data.commitGraph.push(...z.array(z.array(oid).min(1).max(128)).min(1).max(count).parse(next.commitGraph))
          data.truncated=next.truncated
        }
        await Promise.all([extend(a,left),extend(b,right)])
        limit+=count
      }
    }
    const bases = new Set([...x.shared,...y.shared])
    if (!bases.size) return {...report,unknownReason:'unrelated_history'}
    // With multiple shared frontiers the topologically newest common commit
    // may not be unique. Do not pretend to know a merge base in that case.
    if (bases.size!==1) return {...report,unknownReason:'multiple_frontiers'}
    const [mergeBase] = bases
    const relation = x.unique.length ? y.unique.length ? 'diverged':'local_ahead' : y.unique.length ? 'remote_ahead':'identical'
    const [lp,rp] = await Promise.all([x.unique.length ? left(mergeBase):{head:a.head,paths:[]},y.unique.length ? right(mergeBase):{head:b.head,paths:[]}])
    if (lp.head!==a.head || rp.head!==b.head) throw issue('ref_changed','reference changed')
    const touched = new Set([...rp.paths,...b.dirty.paths])
    const pathOverlap = [...new Set([...lp.paths,...a.dirty.paths])].filter(p=>touched.has(p))
    return {...report,relation,mergeBase,localOnly:x.unique,remoteOnly:y.unique,pathOverlap,
      overlapLimited:a.dirty.truncated || b.dirty.truncated,
      worktreeWarnings:['local','remote'].filter(side=>report[side].worktrees.length>1 || report[side].worktreesLimited || report[side].activeDelegations?.length)}
  } catch(error) {
    const reasons = {E_DENIED:'permission_denied',E_PEER_AUTH:'permission_denied',E_PEER_CALL_FAILED:'peer_offline',
      E_PEER_TIMEOUT:'peer_offline',E_PEER_CONNECT:'peer_offline',E_NOT_GIT:'not_git_repo',E_NOT_PAIRED:'peer_not_paired'}
    return {...report,unknownReason:reasons[error.code] || error.code || 'invalid_snapshot'}
  }
}
