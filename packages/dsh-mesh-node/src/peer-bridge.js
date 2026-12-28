/**
 * Stdio MCP bridge to a paired peer.
 *
 * Why this exists: the overlay from `peer patch` uses the streamable-http
 * transport, so a self-signed peer only works when the DSH process itself has
 * the peer certificate in NODE_EXTRA_CA_CERTS. When that env is missing (or the
 * overlay was written after the process started), the mcp-client reports only
 * "server is disconnected" and the model never sees a single tool — a silent
 * failure that cost a full debugging session on 2026-10-20.
 *
 * This bridge is launched by DSH as a stdio child. It performs the pinned TLS
 * handshake itself (see core/peer-client.js), so the DSH process needs no CA
 * trust store. The local stdio session survives a dropped peer connection.
 *
 * Wire it with `node src/cli.js peer patch --transport stdio`, then restart the
 * DSH instance so the overlay entry is loaded (overlays are read at boot).
 */
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { randomUUID } from 'node:crypto'
import { MESH_VERSION, loadConfig } from './core/config.js'
import { connectPeer, callPeerWithBudget } from './core/peer-client.js'
import { requestedModel, verifyModel } from './core/delegation-model.js'

const EMPTY_OBJECT_SCHEMA = { type: 'object', properties: {} }

/**
 * Peer tool JSON Schema -> the Standard Schema that McpServer.registerTool
 * accepts. Tools with no arguments (or a non-object schema) get an empty
 * object schema: passing a schema the SDK cannot convert would otherwise drop
 * the tool entirely.
 */
export function toToolInputSchema(inputSchema) {
  if (!inputSchema || typeof inputSchema !== 'object' || inputSchema.type !== 'object') {
    return fromJsonSchema(EMPTY_OBJECT_SCHEMA)
  }
  const properties = inputSchema.properties
  if (!properties || typeof properties !== 'object' || Object.keys(properties).length === 0) {
    return fromJsonSchema(EMPTY_OBJECT_SCHEMA)
  }
  return fromJsonSchema(inputSchema)
}

// Explicit allowlist: unknown tools, nested calls and writes must never be replayed.
const replayable = new Set([
  'mesh_self', 'mesh_overview', 'mesh_peers', 'cluster_status', 'host_instances', 'host_self',
  'host_tools', 'host_sessions', 'sessions_list', 'sessions_running', 'session_history',
  'delegate_status', 'delegate_list', 'delegate_candidates', 'task_status', 'task_list',
  'repo_inspect', 'delegate_lookup', 'host_models', 'delegate_propose_division',
  'fs_read', 'fs_list', 'fs_stat', 'fs_stats', 'fs_grep', 'file_hash', 'transfer_usage',
  'find_files', 'search_text', 'git_status', 'git_log', 'git_diff', 'repo_scan'
])
const staleCodes = new Set(['CLIENT_HTTP_NOT_IMPLEMENTED', 'CONNECTION_CLOSED', 'NOT_CONNECTED',
  'NOT_INITIALIZED', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', -32603, 501])

function staleSession(error) {
  const cause = error?.code === 'SEND_FAILED' ? error.cause : error
  return staleCodes.has(cause?.code) || [404, 501].includes(cause?.status ?? cause?.statusCode) ||
    /\bHTTP(?: status)? 501\b/i.test(cause?.message ?? '')
}

export function bridgeSession(connect, timeoutMs = 120000) {
  let current, pending, stopped = false
  async function acquire() {
    if (stopped) throw new Error('peer bridge closed')
    if (current) return current
    pending ??= connect().catch(async error => {
      if (!staleSession(error)) throw error
      await new Promise(resolve => setTimeout(resolve, 250))
      if (stopped) throw error
      return connect()
    }).then(connection => {
      const slot = { connection, active: 0 }
      connection.client.onclose = () => { if (current === slot) current = undefined }
      current = slot
      return slot
    }).finally(() => { pending = undefined })
    return pending
  }
  async function call(request, selection) {
    for (let attempt = 0; ; attempt++) {
      const slot = await acquire()
      slot.active++
      try {
        if (selection) {
          const tool = slot.connection.tools?.find(item => item.name === request.name)
          if (Object.keys(selection).some(k => !tool?.inputSchema?.properties?.[k])) {
            throw new Error('E_MODEL_UNSUPPORTED: peer does not advertise exact selection')
          }
        }
        return await callPeerWithBudget(slot.connection.client, request, timeoutMs)
      } catch (error) {
        if (!staleSession(error)) throw error
        if (current === slot) current = undefined
        if (attempt || !replayable.has(request.name)) throw error
      } finally {
        // A stale read must not abort another call whose write is still in flight.
        slot.active--
        if (slot.active === 0 && current !== slot) await slot.connection.close()
      }
    }
  }
  async function close() {
    stopped = true
    if (pending) await pending.catch(() => {})
    await current?.connection.close()
  }
  return { acquire, call, close }
}

// Persist the outbound intent before sending. Never replay delegate itself on reconnect.
export async function dispatchFromBridge({ home, peer, tools, call, args: input }) {
  const { dependencies, offlinePolicy, ...args } = input
  if (offlinePolicy !== undefined) {
    if (!['continue-independent', 'wait'].includes(offlinePolicy)) throw Error('E_INVALID_OFFLINE_POLICY')
    const policy = offlinePolicy === 'wait'
      ? '遇到需要确认的问题时保存进度并等待回答。'
      : '遇到需要确认的问题时保存问题，仅继续授权范围内不受阻的独立工作。'
    args.scope = [args.scope, `[Mesh 离线策略] ${policy}不得扩大权限或自行改换模型。`].filter(Boolean).join('\n')
    if (args.scope.length > 4000) throw Error('E_SCOPE_TOO_LONG: allow room for offline policy')
  }
  const { beginRequest, recordDispatch } = await import('./core/delegation-ledger.js')
  const { registerReport } = await import('./core/delegation-report.js')
  const { assertAllowedModel } = await import('./core/model-division.js')
  const selection = requestedModel(args, args.sessionId)
  if (!args.sessionId) assertAllowedModel(loadConfig(home, { log: null }), selection)
  const { offlineReadiness } = await import('./core/repo-preflight.js')
  const offline = offlineReadiness(dependencies)
  const supported = !!tools.find(t => t.name === 'delegate')?.inputSchema?.properties?.requestId
  const lookup = supported && tools.some(t => t.name === 'delegate_lookup')
  if (args.requestId !== undefined && !supported) throw Error('E_REQUEST_ID_UNSUPPORTED')
  const requestId = typeof args.requestId === 'string' ? args.requestId.toLowerCase() : args.requestId ?? randomUUID()
  if (typeof requestId !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(requestId)) throw Error('E_INVALID_REQUEST_ID')
  const intent = beginRequest(home, peer, requestId, { ...args, requestId })
  if (intent.existing && !lookup) throw Error(`E_DISPATCH_UNCONFIRMED: ${requestId}`)
  try {
    const result = intent.existing
      ? await call({ name: 'delegate_lookup', arguments: { requestId } })
      : await call({ name: 'delegate', arguments: supported ? { ...args, requestId } : args }, selection)
    if (result.isError) return { ...result, content: [...result.content, { type: 'text', text: `requestId=${requestId} — check dispatch before retrying` }] }
    const data = JSON.parse(result.content[0].text)
    if (intent.existing) data.deduped = true
    if (data.requestId && data.requestId !== requestId) throw Error('E_REQUEST_MISMATCH')
    const acknowledged = supported && data.requestId === requestId
    data.requestId = requestId
    data.lookupSupported = lookup
    data.offline = { ...offline, safeToSleep: false }
    if (data.taskId) {
      verifyModel(selection, data)
      data.offline.safeToSleep = Boolean(acknowledged && lookup && !data.deduped && data.delivery?.accepted === true &&
        data.verification?.started === true && offline.status === 'ready')
      recordDispatch(home, peer, requestId, data)
      if (!data.deduped) data.notification = registerReport(peer, data.taskId, undefined, data.selection, home)
    }
    return { ...result, content: [{ type: 'text', text: JSON.stringify(data) }] }
  } catch (error) {
    throw new Error(`${error.message} (requestId=${requestId}, verify before retrying)`, { cause: error })
  }
}

/**
 * Start the stdio bridge and resolve once it is serving.
 *
 * @param peer - paired peer record {name, url, token, certFingerprint}.
 * @param options.serverName - local MCP namespace (DSH shows `mcp__<serverName>__*`).
 * @param options.timeoutMs - per MCP request timeout for calls to the peer.
 * @param options.log - logger; MUST write to stderr, stdout carries the protocol.
 * @returns handles for tests plus the proxied/skipped tool names.
 */
export async function runPeerBridge(peer, { home, serverName, timeoutMs = 120000, log = console } = {}) {
  const name = String(peer?.name || peer?.id || 'peer')
  const namespace = String(serverName || `dsh-mesh-${name}`)
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(0, 32)
  const session = bridgeSession(async () => {
    const connection = await connectPeer(peer, { home, timeoutMs, clientName: 'dsh-mesh-peer-bridge' })
    try {
      connection.tools = (await connection.client.listTools())?.tools ?? []
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }, timeoutMs)
  const { connection } = await session.acquire()
  const peerTools = connection.tools
  const server = new McpServer(
    { name: namespace, version: MESH_VERSION },
    {
      instructions: peer.transport === 'remote'
        ? `Tools proxied from dsh-mesh peer "${name}" via DSH Remote.`
        : `Tools proxied from dsh-mesh peer "${name}" (${peer.url}). This process pins the peer certificate itself, so it does not depend on NODE_EXTRA_CA_CERTS in the DSH process.`
    }
  )
  const skipped = []
  for (const tool of peerTools) {
    let inputSchema
    try {
      const schema = tool.inputSchema
      inputSchema = toToolInputSchema(tool.name !== 'delegate' ? schema : {
        ...schema, properties: { ...schema.properties,
        offlinePolicy: { type:'string', enum:['continue-independent','wait'], description:'Use the approved division policy for blocked work.' },
        dependencies: {
          type: 'array', maxItems: 64, description: 'All execution dependencies. Declare availability before advising sleep. Omission means unknown.',
          items: { type: 'object', required: ['name', 'location'], additionalProperties: false, properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 }, location: { enum: ['initiator', 'target', 'external', 'unknown'], type: 'string' }, available: { type: 'boolean' }
          } }
        } }
      })
    } catch (error) {
      skipped.push({ tool: tool.name, reason: error?.message || String(error) })
      continue
    }
    server.registerTool(
      tool.name,
      { description: tool.name === 'delegate' ? `Before dividing work, propose roles and exact routes via delegate_propose_division and present them for confirmation. Only advise sleep when offline.safeToSleep is true and all dependencies are accounted for. ${tool.description || ''}` : tool.description || `proxied dsh-mesh tool ${tool.name}`, inputSchema },
      async (args) => {
        try {
          if (tool.name === 'delegate') return await dispatchFromBridge({ home, peer, tools: peerTools, call: session.call, args: args ?? {} })
          if (tool.name === 'delegate_propose_division') {
            const { proposeDivision } = await import('./core/model-division.js')
            const plan = await proposeDivision(loadConfig(home, { log: null }), args, async ({ instance }) => {
              const reply = await session.call({ name: 'host_models', arguments: { instance } })
              if (reply.isError) throw Error('model catalog unavailable')
              return JSON.parse(reply.content[0].text)
            })
            return { content: [{ type: 'text', text: JSON.stringify({ ...plan, peer: name }) }] }
          }
          return await session.call({ name: tool.name, arguments: args ?? {} })
        } catch (error) {
          const code = typeof error?.code === 'string' ? `[${error.code}] ` : ''
          return {
            content: [{ type: 'text', text: `peer bridge call failed: ${code}${error?.message || error}` }],
            isError: true
          }
        }
      }
    )
  }

  const transport = new StdioServerTransport()
  let closing = false
  const close = async (reason) => {
    if (closing) return
    closing = true
    log.error?.(`[peer-bridge] ${reason} — exiting`)
    try {
      await server.close()
    } catch {
      /* already closed */
    }
    await session.close()
    // The bridge is a child of DSH: never linger after the pipe is gone.
    process.exit(0)
  }
  transport.onclose = () => {
    void close('stdio closed by the DSH client')
  }
  await server.connect(transport)
  log.error?.(
    `[peer-bridge] peer="${name}" serverName="${namespace}" tools=${peerTools.length}${skipped.length ? ` skipped=${skipped.length}` : ''}`
  )
  return { server, connection, namespace, toolCount: peerTools.length, skipped }
}
