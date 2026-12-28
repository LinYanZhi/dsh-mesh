import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'

const repo = path.dirname(import.meta.dirname)
const nested = 'node_modules/dsh-mesh-autostart/node_modules/dsh-mesh-node/src/cli.js'
const added = 'node_modules/dsh-mesh-host/lib/selection.js'
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-overlay-'))
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir())
    fs.rmSync(root, { recursive: true })
  })
  const git = (...args) => execFileSync('git', args, { cwd: repo })
  const put = (p, bytes) => {
    fs.mkdirSync(path.dirname(path.join(root,p)), {recursive:true})
    fs.writeFileSync(path.join(root,p), bytes)
  }
  for (const p of git('diff','--name-only','55cbc49','c9ed53e','--','packages/dsh-mesh-node/src','packages/dsh-mesh-node/scripts','packages/dsh-mesh-host/lib','tools/mesh-progress.cjs').toString().trim().split('\n')) {
    const bytes = git('show','c9ed53e:'+p)
    put(p,p==='tools/mesh-progress.cjs' ? fs.readFileSync(path.join(repo,p)) : bytes)
    if (p.startsWith('packages/')) put(p.replace('packages/', 'node_modules/'),bytes)
    if (p.startsWith('packages/dsh-mesh-node/')) put(p.replace('packages/', 'node_modules/dsh-mesh-autostart/node_modules/'),bytes)
  }
  const old = git('show','55cbc49:packages/dsh-mesh-node/src/cli.js')
  put(nested, old)
  const run = (status,...args) => {
    const r = spawnSync(process.execPath,['tools/mesh-overlay.mjs',root,...args],{cwd:repo,encoding:'utf8'})
    assert.equal(r.status,status,r.stderr+r.stdout.slice(0,200))
    return JSON.parse(r.stdout)
  }
  return {root,run,put,old,read:p=>fs.readFileSync(path.join(root,p))}
}
test('check reports nested overwrite without changing it', t=>{
  const {run,read,old}=fixture(t)
  assert.deepEqual(run(2).changes.map(c=>c.path),[nested])
  assert.deepEqual(read(nested),old)
})
test('plan pins the junction, restores originals and removes newly created files', t=>{
  const {root,run,read,old}=fixture(t)
  const modules=path.join(root,'modules')
  assert.equal(fs.realpathSync(path.join(root,'node_modules')),path.join(root,'node_modules'))
  fs.renameSync(path.join(root,'node_modules'),modules)
  fs.symlinkSync(modules,path.join(root,'node_modules'),'junction')
  assert.equal(fs.realpathSync(path.join(root,added)),path.join(modules,'dsh-mesh-host/lib/selection.js'))
  fs.unlinkSync(path.join(root,added))
  const {plan}=run(2)
  run(1,'apply','wrong')
  const {backup}=run(0,'apply',plan)
  assert.deepEqual(run(0).changes,[])
  const archive = `.mesh-overlay-${backup}.json`
  const saved = read(archive)
  fs.appendFileSync(path.join(root,archive),' ')
  run(1,'restore',backup)
  assert.deepEqual(run(0).changes,[])
  fs.writeFileSync(path.join(root,archive),saved)
  run(0,'restore',backup)
  assert.deepEqual(read(nested),old)
  assert.equal(fs.existsSync(path.join(root,added)),false)
})
test('replay preserves hardlink peers and recognizes installed progress helper', t=>{
  const {root,run,read,old,put}=fixture(t)
  fs.linkSync(path.join(root,nested),path.join(root,'peer'))
  const helper='tools/mesh-progress.cjs'
  put(helper,execFileSync('git',['show','0f84bee:'+helper],{cwd:repo}))
  const {plan,changes}=run(2)
  assert.equal(changes.length,2)
  run(0,'apply',plan)
  assert.deepEqual(read('peer'),old)
  // Overlay installs the pinned Git blob, independent of core.autocrlf in this checkout.
  assert.deepEqual(read(helper),execFileSync('git',['show','c9ed53e:'+helper],{cwd:repo}))
})
test('empty nested install requires actual resolution to the top-level package', t=>{
  const {root,run,put}=fixture(t)
  const dir=path.join(root,'node_modules/dsh-mesh-autostart/node_modules/dsh-mesh-node')
  assert.equal(path.dirname(path.dirname(path.dirname(path.dirname(dir)))),root)
  fs.renameSync(dir,path.join(root,'saved-node'))
  fs.mkdirSync(dir)
  run(1)
  put('node_modules/dsh-mesh-node/index.js','')
  assert.deepEqual(run(0).changes,[])
  put('node_modules/dsh-mesh-autostart/node_modules/dsh-mesh-node/partial','')
  run(1)
})
test('unknown upstream changes prevent the entire replay', t=>{
  const {run,put,old,read}=fixture(t)
  put(added,'upstream edit')
  const {plan}=run(3)
  run(1,'apply',plan)
  assert.deepEqual(read(nested),old)
})
