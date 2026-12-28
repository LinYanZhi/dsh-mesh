import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'

const base = '55cbc4928ac11f68232dc66331970f0fd18b491a'
const previous = '0f84bee998083bc4805014d85600ddd955d0c082'
const target = 'c9ed53ed69d5aac87d3f13edf7eebc079c5ff899'
const hash = data => data === null ? null : createHash('sha256').update(data).digest('hex')
const digest = obj => hash(JSON.stringify(obj))
const normalized = data => hash(data?.toString().replaceAll('\r\n','\n') ?? null)
const git = (...args) => execFileSync('git', args, {cwd:path.dirname(import.meta.dirname)})
function ensure(ok, message) { if (!ok) throw Error(message) }
function manifest() {
  const rows = []
  const diff = git('diff','--no-renames','--name-status',base,target,'--','packages/dsh-mesh-node/src','packages/dsh-mesh-node/scripts','packages/dsh-mesh-host/lib','tools/mesh-progress.cjs')
  for (const line of diff.toString().trim().split('\n')) {
    const [status,p] = line.split('\t')
    ensure(['A','M'].includes(status) && /^[\w./-]+\.[cm]?js$/.test(p) && !p.includes('..'),'unexpected manifest')
    const bytes = git('show',target+':'+p)
    const original = p.endsWith('/core/session-history.mjs') ? null : git('show',previous+':'+p)
    const before = status==='A' ? null : git('show',base+':'+p)
    const paths = [p]
    if (p.startsWith('packages/')) paths.push(p.replace('packages/','node_modules/'))
    if (p.startsWith('packages/dsh-mesh-node/')) paths.push(p.replace('packages/','node_modules/dsh-mesh-autostart/node_modules/'))
    for (const file of paths) rows.push({file,bytes,before,original})
  }
  return rows.sort((a,b)=>Number(b.file.endsWith('/core/session-history.mjs'))-Number(a.file.endsWith('/core/session-history.mjs')))
}
function read(root,file) {
  let current = root
  for (const part of file.split('/')) {
    current = path.join(current,part)
    const st = fs.lstatSync(current,{throwIfNoEntry:false})
    if (!st && current===path.join(root,file)) return null
    ensure(st && !st.isSymbolicLink() && (current===path.join(root,file) ? st.isFile() : st.isDirectory()),'missing or unsafe path '+current)
  }
  return fs.readFileSync(current)
}
function known(row,data) {
  return normalized(data)===normalized(row.before) || normalized(data)===normalized(row.original) || (row.file==='tools/mesh-progress.cjs' &&
    ['07a9d1614e993ec70db47654b73b7a12634bb55dae0c98485af1208663ae6453','c772cc16e282207a6f8b97ba46cff479a2aa2a9380b19a2d0d3a9cea545d2ebc'].includes(normalized(data)))
}
function main([dir,action='check',token,...extra]) {
  ensure(dir && path.isAbsolute(dir) && !extra.length,'usage: mesh-overlay.mjs ABSOLUTE_RELEASE [check]')
  const root = fs.realpathSync(dir)
  ensure(!fs.lstatSync(dir).isSymbolicLink(),'linked root')
  const modules = fs.realpathSync(path.join(root,'node_modules'))
  const auto = path.join(modules,'dsh-mesh-autostart')
  const nested = path.join(auto,'node_modules/dsh-mesh-node')
  const hoisted = !fs.existsSync(nested) || fs.readdirSync(nested).length===0
  if (hoisted) {
    const resolved = createRequire(path.join(auto,'index.js')).resolve('dsh-mesh-node')
    ensure(resolved.startsWith(path.join(modules,'dsh-mesh-node')+path.sep),'unexpected autostart dependency')
  }
  const identity = {root,modules,target,hoisted}
  const rows = manifest().filter(r=>!hoisted || !r.file.startsWith('node_modules/dsh-mesh-autostart/'))
  for (const row of rows) {
    const external = row.file.startsWith('node_modules/')
    row.dir = external ? modules : root
    row.name = external ? row.file.slice('node_modules/'.length) : row.file
    row.old = read(row.dir,row.name)
  }
  const pending = rows.filter(r=>normalized(r.old)!==normalized(r.bytes))
  const changes = pending.map(r=>({path:r.file,from:hash(r.old),to:hash(r.bytes),state:known(r,r.old)?'replay':'conflict'}))
  const plan = digest({...identity,changes})
  const report = {...identity,count:rows.length,changes,plan}
  const conflict = changes.some(c=>c.state==='conflict')
  if (action==='check' && !token) {
    process.exitCode = conflict ? 3 : changes.length ? 2 : 0
    return report
  }
  const backupName = id => `.mesh-overlay-${id}.json`
  if (action==='apply') {
    ensure(!conflict && changes.length && token===plan,'conflict, empty or stale plan')
    const entries = pending.map(r=>({file:r.file,data:r.old?.toString('base64') ?? null}))
    const archive = JSON.stringify({...identity,id:randomUUID(),entries})
    const backup = hash(archive)
    fs.writeFileSync(path.join(root,backupName(backup)),archive,{flag:'wx',mode:0o600,flush:true})
    try {
      ensure(hash(read(root,backupName(backup)))===backup,'backup mismatch')
      mutate(pending,modules,root)
    } catch (e) { throw Error(`${e.message}; restore ${backup}`) }
    return {...identity,backup,applied:pending.length}
  }
  ensure(action==='restore' && /^[a-f0-9]{64}$/.test(token),'expected restore BACKUP_SHA256')
  const raw = read(root,backupName(token))
  ensure(hash(raw)===token,'backup mismatch')
  const archive = JSON.parse(raw)
  ensure(Object.entries(identity).every(([k,v])=>archive[k]===v),'wrong release')
  const restore = []
  for (const {file,data} of archive.entries) {
    const row = rows.find(r=>r.file===file)
    const bytes = data===null ? null : Buffer.from(data,'base64')
    ensure(row && known(row,bytes),'invalid backup entry')
    if (hash(row.old)===hash(bytes)) continue
    ensure(hash(row.old)===hash(row.bytes),'changed after replay: '+file)
    restore.push({...row,bytes})
  }
  mutate(restore,modules,root)
  return {...identity,restored:restore.length}
}
function mutate(rows,modules,root) {
  const done = []
  try {
    for (const row of rows) {
      ensure(fs.realpathSync(path.join(root,'node_modules'))===modules,'junction changed')
      replace(row,row.old,row.bytes)
      done.push(row)
      ensure(hash(read(row.dir,row.name))===hash(row.bytes),'verification failed: '+row.file)
    }
  } catch (error) {
    for (const row of done.reverse()) replace(row,row.bytes,row.old)
    throw error
  }
}
function replace(row,from,to) {
  const dest = path.join(row.dir,row.name)
  ensure(hash(read(row.dir,row.name))===hash(from),'stale file: '+dest)
  if (to===null) return fs.unlinkSync(dest)
  const tmp = dest+'.'+randomUUID()+'.tmp'
  const mode = from===null ? 0o644 : fs.statSync(dest).mode
  fs.writeFileSync(tmp,to,{flag:'wx',mode,flush:true})
  try {
    ensure(hash(read(row.dir,row.name))===hash(from),'stale file: '+dest)
    if (from===null) fs.linkSync(tmp,dest)
    else fs.renameSync(tmp,dest)
  } finally {
    if (fs.existsSync(tmp) && fs.realpathSync(tmp)===tmp) fs.unlinkSync(tmp)
  }
}
try { console.log(JSON.stringify(main(process.argv.slice(2)),null,2)) }
catch (error) { console.log(JSON.stringify({error:error.message})); process.exitCode=1 }
