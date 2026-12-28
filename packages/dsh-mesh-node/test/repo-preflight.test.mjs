import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { buildGit } from '../src/tools/git.js'
import { repoPreflight, offlineReadiness } from '../src/core/repo-preflight.js'

test('offline readiness requires explicit positive evidence for every dependency',()=>{
  assert.equal(offlineReadiness().status,'unknown')
  assert.equal(offlineReadiness([]).status,'unknown')
  assert.equal(offlineReadiness([{name:'model',location:'target'}]).status,'unknown')
  assert.equal(offlineReadiness([{name:'folder',location:'initiator',available:true}]).status,'blocked')
  assert.equal(offlineReadiness([{name:'db',location:'external',available:false}]).status,'blocked')
  assert.equal(offlineReadiness([{name:'model',location:'target',available:true}]).status,'ready')
})

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], {cwd, encoding:'utf8'}).trim()
}
function commit(dir, value) {
  writeFileSync(join(dir,'shared'), value)
  git(dir,'add','shared')
  git(dir,'commit','-qm',value)
}
function setup(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mesh-preview-')))
  t.after(() => rmSync(home, {recursive:true,force:true}))
  const local = join(home,'left'), remote = join(home,'right')
  git(home,'init','-q','-b','main',local)
  commit(local,'base')
  git(home,'clone','-q',local,remote)
  const config = {acl:{fsRoots:[home]}}
  const tool = buildGit({getConfig:()=>config, home}).find(t=>t.name==='repo_inspect')
  const context = {home,config,inspectPeer:async (_,args)=>tool.handler(tool.inputSchema.parse(args))}
  return {home,local,remote,context,tool,check:options=>repoPreflight({local,remote,peer:'worker',...options},context)}
}
function snapshot(dir) {
  return [git(dir,'show-ref'),readFileSync(join(dir,'.git','index')),readFileSync(join(dir,'shared'))]
}
test('linked checkouts, active requests and uncommitted overlap are visible within ACL',async t=>{
  const {home,local,remote,context,tool,check} = setup(t)
  const linked = join(home,'other workspace')
  git(remote,'worktree','add','-qb','integrate',linked)
  for(const dir of [local,remote,linked]) writeFileSync(join(dir,'new file'),'dirty')
  const taskId='T-202601010000-abcd'
  const task=join(home,'.mesh','tasks',taskId)
  mkdirSync(task,{recursive:true})
  writeFileSync(join(task,'request.json'),JSON.stringify({workspace:linked,taskId}))
  context.config.acl.allow=['repo_inspect','delegate_list']
  const result=await check()
  assert.deepEqual(result.pathOverlap,['new file'])
  assert.equal(result.remote.worktrees.find(w=>w.branch==='integrate').dirty.untracked,1)
  assert.equal(result.remote.activeDelegations[0].taskId,taskId)
  context.config.acl.fsRoots=[remote]
  const limited=await tool.handler({path:remote})
  assert.equal(JSON.parse(limited.content[0].text).worktrees.length,1)
  assert.equal((await tool.handler({path:local})).isError,true)
})
test('compare two workspaces without shared tip objects, without touching refs, index or files',async t=>{
  const {local,remote,check} = setup(t)
  const base = git(local,'rev-parse','HEAD')
  assert.equal((await check()).relation,'identical')
  for(let i=0;i<2;i++) commit(local,'left'+i)
  assert.equal((await check()).relation,'local_ahead')
  for(let i=0;i<8;i++) commit(remote,'right'+i)
  const before = [snapshot(local),snapshot(remote)]
  const result = await check()
  assert.equal(result.relation,'diverged',JSON.stringify(result))
  assert.equal(result.mergeBase,base)
  assert.deepEqual([result.localOnly.length,result.remoteOnly.length],[2,8])
  assert.deepEqual(result.pathOverlap,['shared'])
  assert.deepEqual([snapshot(local),snapshot(remote)],before)
  assert.equal((await check({maxCommits:2})).unknownReason,'window_exhausted')
  const deep=await check({maxCommits:2,deep:true})
  assert.deepEqual([deep.relation,deep.remoteOnly?.length],['diverged',8])
  assert.deepEqual([snapshot(local),snapshot(remote)],before)
})
test('shallow history, refused access and unreachable peers remain unknown',async t=>{
  const {home,local,remote,check,context}=setup(t)
  commit(remote,'new')
  assert.equal((await check()).relation,'remote_ahead')
  const shallow=join(home,'shallow')
  git(home,'clone','--depth=1','-q',pathToFileURL(remote).href,shallow)
  assert.equal((await check({remote:shallow})).unknownReason,'shallow_history')
  assert.equal((await check({remote:tmpdir()})).unknownReason,'permission_denied')
  assert.equal((await check({remote:home})).unknownReason,'not_git_repo')
  context.inspectPeer=async()=>{throw Object.assign(new Error('offline'),{code:'E_PEER_CALL_FAILED'})}
  assert.equal((await check({local})).unknownReason,'peer_offline')
})
