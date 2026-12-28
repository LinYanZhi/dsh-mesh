import { z } from 'zod'
import { createHostClient } from './host-agent.js'
import { loadPeers } from './pairing.js'
import { callPeerTool } from './peer-client.js'

const text = max => z.string().min(1).max(max).refine(v => v === v.trim())
const entry = z.object({
  id: text(120), provider: text(200), model: text(512), reasoning_effort: text(80).optional(),
  label: text(160).optional(), notes: z.string().max(500).optional(), costTier: text(40).optional(),
  roles: z.array(text(80)).max(32).default([]), enabled: z.boolean().default(true)
}).strict()

export function validateModelPool(pool = []) {
  const parsed = z.array(entry).max(100).safeParse(pool)
  if (!parsed.success || new Set(parsed.data.map(m => m.id)).size !== parsed.data.length) {
    throw new Error('E_MODEL_POOL: invalid entry or duplicate id')
  }
  return parsed.data
}

export function assertAllowedModel(config, selection) {
  const pool = validateModelPool(config.delegation?.modelPool)
  if (pool.length && !pool.some(m => m.enabled && m.provider === selection?.provider &&
    m.model === selection.model && m.reasoning_effort === selection.reasoning_effort)) {
    throw new Error('E_MODEL_NOT_ALLOWED: select an enabled provider, model and effort')
  }
  return selection
}

const task = z.object({role:text(80), task:text(4000), instance:text(120).optional(), preferredModelId:text(120).optional()}).strict()
export const localDivisionSchema = z.object({
  goal:text(8000), tasks:z.array(task).min(1).max(30),
  offlinePolicy:z.enum(['continue-independent','wait']).default('continue-independent')
}).strict()
const plan = localDivisionSchema.extend({tasks:z.array(task.extend({targetPeer:text(120).optional()})).min(1).max(30)})

function candidate(m, role, catalog) {
  if (!m.enabled) return 'disabled'
  if (m.roles.length && !m.roles.includes(role)) return 'role_mismatch'
  if (!Array.isArray(catalog?.models) || catalog.ok === false) return 'unverified'
  const route = catalog.models.find(x => x?.provider === m.provider && x.model === m.model)
  if (!route) return catalog.partial ? 'unverified' : 'not_listed'
  if (route.verified === false || (m.reasoning_effort && !Array.isArray(route.efforts))) return 'unverified'
  if (m.reasoning_effort && !route.efforts.includes(m.reasoning_effort)) return 'unsupported_effort'
  return null
}

export async function proposeDivision(config, input, discover) {
  const {goal,tasks,offlinePolicy} = plan.parse(input)
  const pool = validateModelPool(config.delegation?.modelPool)
  const catalogs = new Map()
  const assignments = []
  for (const item of tasks) {
    const {targetPeer,instance,role,preferredModelId} = item
    const key = JSON.stringify([targetPeer,instance])
    if (pool.length && !catalogs.has(key)) {
      try { catalogs.set(key, await discover({targetPeer,instance})) }
      catch { catalogs.set(key,null) }
    }
    const alternatives = [], excluded = []
    for (const m of pool) {
      const reason = candidate(m, role, catalogs.get(key))
      if (reason) { excluded.push({modelId:m.id,reason}); continue }
      const {provider,model,reasoning_effort} = m
      alternatives.push({modelId:m.id,selection:{provider,model,...(reasoning_effort ? {reasoning_effort} : {})}})
    }
    const preferred = preferredModelId ?? config.delegation?.roleDefaults?.[role]
    const chosen = preferred ? alternatives.find(m => m.modelId === preferred) : alternatives[0]
    const issue = preferred ? excluded.find(m => m.modelId === preferred)?.reason ?? 'unknown_model_id'
      : excluded.some(m => m.reason === 'unverified') ? 'unverified' : pool.length ? 'no_match' : 'empty_pool'
    assignments.push({...item,modelId:chosen?.modelId ?? null,selection:chosen?.selection ?? null,
      status:chosen ? 'available' : issue === 'unverified' ? 'unverified' : 'unavailable',
      reason:chosen ? (preferred ? 'preferred' : 'first_eligible') : issue,
      alternatives:alternatives.filter(m=>m!==chosen),excluded})
  }
  return {goal, assignments, offlinePolicy, requiresConfirmation:true}
}

// Only local CLI / UI callers may resolve a paired peer. Inbound MCP uses the local schema.
export async function lookupModels({targetPeer,instance}, config, home) {
  if (!targetPeer || targetPeer === 'local') return createHostClient({config,home,instance}).models()
  const peers = loadPeers(home).items.filter(p => p.name === targetPeer || p.id === targetPeer)
  if (peers.length !== 1) throw new Error('E_PEER_UNKNOWN: expected one paired peer')
  const response = await callPeerTool(peers[0], {home,tool:'host_models',args:{instance}})
  if (!response.ok) throw new Error('E_HOST_MODELS: peer catalog unavailable')
  return JSON.parse(response.result.content[0].text)
}

export function proposeForHost(config,input,home) {
  return proposeDivision(config,input,target=>lookupModels(target,config,home))
}
