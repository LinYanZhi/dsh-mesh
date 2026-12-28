import test from 'node:test'
import assert from 'node:assert/strict'
import { modelCatalog } from '../lib/models.js'
import { apply } from '../lib/index.js'
import { Server } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('legacy host and partial provider catalogs degrade without exposing error details', async () => {
  assert.equal((await modelCatalog(null)).code,'E_HOST_NO_LLM')
  const result = await modelCatalog({
    listProviders:()=>[{id:'missing'},{id:'p'}],
    listModels:async provider=>{
      if (provider==='missing') throw Error('sensitive')
      return [{id:'m/a',secret:'sensitive'},{id:'m/b'}]
    },
    resolveModelInfo:async (provider,id)=>{
      if (id==='m/b') throw Error('sensitive')
      return {provider,id,reasoning:{efforts:[{id:'high'}],defaultEffort:'high'}}
    }
  })
  assert.equal(result.partial,true)
  assert.deepEqual(result.models[0],{provider:'p',model:'m/a',name:'m/a',verified:true,efforts:['high'],defaultEffort:'high'})
  assert.equal(result.models[1].verified,false)
  assert.doesNotMatch(JSON.stringify(result),/sensitive/)
})

test('host catalog requires authentication and handles an absent service', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-catalog-'))
  const file = join(home,'host-token')
  writeFileSync(file,'catalog-test')
  const original = {...process.env}
  Object.assign(process.env,{DSH_MESH_HOST_TOKEN_FILE:file,DSH_MESH_HOST_PORT:'0',DSH_MESH_HOST_BIND:'127.0.0.1',DSH_MESH_HOME:home})
  const cleanup = []
  t.after(()=>{
    for (const dispose of cleanup.reverse()) dispose?.()
    process.env = original
    rmSync(home,{recursive:true,force:true})
  })
  const listen = t.mock.method(Server.prototype,'listen')
  let llm
  apply({inject(){},effect(fn){cleanup.push(fn())},get(key){if (key==='llm') return llm}})
  const server = listen.mock.calls[0].this
  listen.mock.restore()
  await once(server,'listening')
  const url = `http://127.0.0.1:${server.address().port}/host/models`
  const query = ()=>fetch(url,{headers:{authorization:'Bearer catalog-test'}})
  assert.equal((await fetch(url)).status,401)
  assert.equal((await query()).status,501)
  llm = {listProviders:()=>[],listModels:()=>[],resolveModelInfo:()=>({})}
  assert.deepEqual(await (await query()).json(),{ok:true,models:[],partial:false})
})
