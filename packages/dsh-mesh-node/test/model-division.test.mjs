import test from 'node:test'
import assert from 'node:assert/strict'
import { assertAllowedModel, validateModelPool, proposeDivision } from '../src/core/model-division.js'
import { buildHost } from '../src/tools/host.js'

const model = { provider:'p', model:'m/x', reasoning_effort:'high' }
const pool = [{ id:'worker', ...model, roles:['dev'] }, { id:'disabled', provider:'p', model:'d', enabled:false }]
const config = { delegation:{ modelPool:pool } }
const task = { role:'dev', task:'write tests' }
const plan = { goal:'verify', tasks:[task,task] }
const catalog = { models:[{provider:'p', model:'m/x', efforts:['high']}] }

test('empty pool keeps old dispatch; configured pool binds exact route and effort', () => {
  assertAllowedModel({}, undefined)
  assertAllowedModel(config, model)
  for (const entry of [undefined, { ...model, reasoning_effort:'low' }, pool[1]]) {
    assert.throws(() => assertAllowedModel(config, entry), /E_MODEL_NOT_ALLOWED/)
  }
  for (const entries of [null, [...pool,pool[0]], [{...pool[0],token:'oops'}]]) {
    assert.throws(() => validateModelPool(entries))
  }
})

test('one catalog per target per proposal; no automatic dispatch or substitution', async () => {
  let calls = 0
  const lookup = async () => { calls++; return catalog }
  const result = await proposeDivision(config, plan, lookup)
  assert.equal(calls, 1)
  assert.equal(result.requiresConfirmation, true)
  assert.deepEqual(result.assignments[0].selection, model)
  assert.equal(result.assignments[0].status, 'available')
  const other = await proposeDivision(config, { ...plan, tasks:[{...task,preferredModelId:'disabled'}] }, lookup)
  assert.equal(other.assignments[0].selection, null)
  assert.equal(other.assignments[0].alternatives[0].modelId, 'worker')
  assert.equal(calls, 2)
})

test('peer catalogs are isolated, policy does not authorize unattended fallback', async () => {
  const input = {goal:'test',offlinePolicy:'wait',tasks:[task,{...task,targetPeer:'peer'}]}
  const result = await proposeDivision(config,input,async ({targetPeer})=>targetPeer ? {models:[]} : catalog)
  assert.deepEqual(result.assignments.map(a=>a.status),['available','unavailable'])
  assert.equal(result.offlinePolicy,'wait')
  assert.equal(result.requiresConfirmation,true)
  await assert.rejects(proposeDivision(config,{...input,offlinePolicy:'auto-deploy'},()=>catalog))
})

test('unknown host, missing model, unsupported effort and forbidden relay are distinct', async () => {
  for (const [data,status] of [[null,'unverified'],[{models:[]},'unavailable'],[{models:[{...model,efforts:[]}]},'unavailable']]) {
    const result = await proposeDivision(config, plan, async () => { if (!data) throw Error('offline'); return data })
    assert.equal(result.assignments[0].status, status)
    assert.equal(result.assignments[0].selection,null)
  }
  const tool = buildHost({ getConfig:()=>config }).find(t=>t.name==='delegate_propose_division')
  assert.equal(tool.inputSchema.safeParse({...plan,tasks:[{...task,targetPeer:'other'}]}).success,false)
})
