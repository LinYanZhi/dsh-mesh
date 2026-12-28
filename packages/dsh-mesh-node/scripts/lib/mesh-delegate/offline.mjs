import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { loadConfig, saveConfig } from '../../../src/core/config.js'
import { loadPeers } from '../../../src/core/pairing.js'
import { callPeerWithBudget, connectPeer } from '../../../src/core/peer-client.js'
import { dispatchFromBridge } from '../../../src/peer-bridge.js'

export async function sendReliable(home, peer, args, connect = connectPeer) {
  if (typeof args?.goal !== 'string' || !args.goal.trim()) throw Error('Missing goal')
  const connection = await connect(peer, { home, clientName:'dsh-mesh-offline-cli' })
  try {
    const { tools } = await connection.client.listTools()
    if (!tools.some(t => t.name === 'delegate_lookup') || !tools.find(t => t.name === 'delegate')?.inputSchema?.properties?.requestId) {
      throw Error('E_OFFLINE_UNSUPPORTED: no durable request lookup, nothing sent')
    }
    const requestId = args.requestId ?? randomUUID()
    const result = await dispatchFromBridge({ home, peer, tools, args:{ ...args, requestId },
      call: request => callPeerWithBudget(connection.client, request) })
    if (result.isError) {
      let code
      try { code = JSON.parse(result.content[0].text).code } catch {}
      throw Error(`${code || 'E_DISPATCH'} requestId=${requestId} — check delegate inbox --refresh before retrying`)
    }
    return JSON.parse(result.content[0].text)
  } finally {
    await connection.close()
  }
}

function json(file) {
  if (!file) throw Error('Expected --args-file FILE')
  const text = readFileSync(file,'utf8').replace(/^\uFEFF/, '')
  try { return JSON.parse(text) } catch { throw Error('Invalid JSON in --args-file') }
}

export async function offlineCommand(home, [command, sub, ...args]) {
  const option = { type:'string' }
  const file = { 'args-file':option }
  const action = `${command} ${sub}`
  const options = {
    'repo preflight': file,
    'delegate send': { ...file, to:option },
    'delegate inbox': { refresh:{type:'boolean'} },
    'delegate read': { id:option, event:option },
    'models list': { to:option, instance:option },
    'models pool': file,
    'models propose': file
  }[action]
  if (!options) throw Error('Unknown subcommand. See dsh-mesh --help')
  const { values, tokens } = parseArgs({ args, options, tokens:true })
  if (tokens.length !== Object.keys(values).length) throw Error('Unexpected or duplicate option')
  const input = values['args-file']
  if (action === 'delegate send') {
    if (!values.to) throw Error('Expected --to NAME')
    const peers = loadPeers(home).items.filter(p => p.name === values.to || p.id === values.to)
    if (peers.length !== 1 || peers[0].disabled) throw Error('Expected one enabled paired peer')
    return sendReliable(home, peers[0], json(input))
  }
  if (command === 'delegate') {
    const { markRead, listInbox } = await import('../../../src/core/delegation-ledger.js')
    if (sub === 'read') {
      if (!values.id || !values.event || !markRead(home,values.id,values.event)) throw Error('Missing or stale inbox event')
      return { id:values.id, read:true }
    }
    if (values.refresh) {
      const { reconcileReports } = await import('../../../src/core/delegation-report.js')
      await reconcileReports(home, {force:true})
    }
    return listInbox(home)
  }
  const config = loadConfig(home, {log:{info:console.error, warn:console.warn}})
  if (command === 'repo') {
    const { repoPreflight } = await import('../../../src/core/repo-preflight.js')
    return repoPreflight(json(input), {home,config})
  }
  const { validateModelPool, proposeForHost, lookupModels } = await import('../../../src/core/model-division.js')
  if (sub === 'list') return lookupModels({targetPeer:values.to,instance:values.instance},config,home)
  if (sub === 'propose') return proposeForHost(config,json(input),home)
  if (input === undefined) return validateModelPool(config.delegation?.modelPool ?? [])
  const modelPool = validateModelPool(json(input))
  config.delegation = { ...config.delegation, modelPool }
  saveConfig(config,home)
  return modelPool
}
