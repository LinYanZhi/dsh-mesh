/**
 * Node model compatibility layer.
 *
 * The wire protocol and `peers.json` stay unchanged. This module adds the
 * device-oriented view used by dry-runs and the future topology layer:
 *
 *   Node (one physical device)
 *     endpoints: lan / relay / exec (one or more transports)
 *     capabilities: observe / delegate / execute
 *     instances: dsh0 / dsh1 / ...
 *
 * Legacy peers are never rewritten here; `groupLegacyPeers` only folds them
 * for display/topology. A missing `nodes.json` means "legacy only".
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { meshHome } from './config.js'

export const NODE_MODEL_VERSION = 1
export const ENDPOINT_KINDS = new Set(['lan', 'relay', 'exec', 'loopback'])
export const CAPABILITIES = new Set(['observe', 'delegate', 'execute'])

export function nodesPath(home = meshHome()) {
  return join(home, 'nodes.json')
}

export function emptyNodeModel() {
  return { version: NODE_MODEL_VERSION, nodes: [] }
}

function readJson(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(text)
}

/**
 * Validate a node model without touching the network or peers.json.
 * @param {{version?: number, nodes?: unknown[]}} model
 * @returns {{version: number, nodes: object[]}}
 */
export function validateNodeModel(model) {
  if (!model || typeof model !== 'object') throw new Error('node model must be an object')
  if (model.version !== NODE_MODEL_VERSION) throw new Error(`unsupported node model version: ${model.version}`)
  if (!Array.isArray(model.nodes)) throw new Error('node model nodes must be an array')
  const ids = new Set()
  const nodes = model.nodes.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`nodes[${index}] must be an object`)
    const id = String(raw.id || '').trim()
    if (!id) throw new Error(`nodes[${index}].id is required`)
    if (ids.has(id)) throw new Error(`duplicate node id: ${id}`)
    ids.add(id)
    const endpoints = raw.endpoints === undefined ? [] : raw.endpoints
    if (!Array.isArray(endpoints)) throw new Error(`node ${id}: endpoints must be an array`)
    const seen = new Set()
    const cleanEndpoints = endpoints.map((endpoint, endpointIndex) => {
      if (!endpoint || typeof endpoint !== 'object') {
        throw new Error(`node ${id}.endpoints[${endpointIndex}] must be an object`)
      }
      const kind = String(endpoint.kind || '')
      if (!ENDPOINT_KINDS.has(kind)) throw new Error(`node ${id}: unknown endpoint kind: ${kind}`)
      const url = String(endpoint.url || '').trim()
      if (!url) throw new Error(`node ${id}.endpoints[${endpointIndex}].url is required`)
      if (seen.has(kind)) throw new Error(`node ${id}: duplicate endpoint kind: ${kind}`)
      seen.add(kind)
      return {
        kind,
        url,
        enabled: endpoint.enabled !== false,
        priority: Number.isFinite(Number(endpoint.priority)) ? Number(endpoint.priority) : 100
      }
    })
    const capabilities = raw.capabilities === undefined ? [] : raw.capabilities
    if (!Array.isArray(capabilities)) throw new Error(`node ${id}: capabilities must be an array`)
    for (const capability of capabilities) {
      if (!CAPABILITIES.has(capability)) throw new Error(`node ${id}: unknown capability: ${capability}`)
    }
    return {
      id,
      displayName: String(raw.displayName || id),
      endpoints: cleanEndpoints.sort((a, b) => a.priority - b.priority),
      capabilities: [...new Set(capabilities)],
      instances: Array.isArray(raw.instances) ? raw.instances : []
    }
  })
  return { version: NODE_MODEL_VERSION, nodes }
}

export function loadNodeModel(home = meshHome()) {
  const file = nodesPath(home)
  if (!existsSync(file)) return emptyNodeModel()
  return validateNodeModel(readJson(file))
}

/**
 * Group legacy peer records into one device view.
 *
 * This is intentionally display-only: it never changes peers.json, tokens, or
 * which endpoints exist. `peer.node`/`peer.hostname` win; otherwise the
 * historical `-lan/-relay/-exec/-node` suffix is folded.
 * @param {object[]} peers
 * @returns {object[]} one representative per device, best reachable first
 */
export function groupLegacyPeers(peers) {
  const groups = new Map()
  for (const peer of Array.isArray(peers) ? peers : []) {
    if (!peer || typeof peer !== 'object') continue
    const rawName = String(peer.name || peer.id || '')
    const host = String(peer.node || peer.hostname || '').trim().toLowerCase()
    const key = host
      ? `host:${host}`
      : `name:${rawName.toLowerCase().replace(/-(lan|wan|exec|exe|import|local|ctl|relay|node)$/i, '')}`
    const current = groups.get(key)
    if (!current || isBetterPeer(peer, current)) groups.set(key, peer)
  }
  return [...groups.values()].map((peer) => ({
    ...peer,
    endpoints: Array.isArray(peer.endpoints) ? peer.endpoints : []
  }))
}

function isBetterPeer(candidate, current) {
  if (!current.up && candidate.up) return true
  if (Boolean(current.up) !== Boolean(candidate.up)) return false
  const a = candidate.latencyMs ?? Number.POSITIVE_INFINITY
  const b = current.latencyMs ?? Number.POSITIVE_INFINITY
  if (a !== b) return a < b
  return Number(candidate.instancesCount || 0) > Number(current.instancesCount || 0)
}
