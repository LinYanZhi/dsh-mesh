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
import { MESH_VERSION } from './core/config.js'
import { connectPeer } from './core/peer-client.js'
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

export function bridgeSession(connect) {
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
        return await slot.connection.client.callTool(request)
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
  })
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
      inputSchema = toToolInputSchema(tool.inputSchema)
    } catch (error) {
      skipped.push({ tool: tool.name, reason: error?.message || String(error) })
      continue
    }
    server.registerTool(
      tool.name,
      { description: tool.description || `proxied dsh-mesh tool ${tool.name}`, inputSchema },
      async (args) => {
        try {
          const selection = tool.name === 'delegate' ? requestedModel(args ?? {}, args?.sessionId) : undefined
          const result = await session.call({ name: tool.name, arguments: args ?? {} }, selection)
          if (tool.name !== 'delegate' || result.isError) return result
          const data = JSON.parse(result.content[0].text)
          if (!data.taskId) return result
          verifyModel(selection, data)
          if (data.deduped) return result
          const { registerReport } = await import('./core/delegation-report.js')
          data.notification = registerReport(peer, data.taskId, undefined, data.selection, home)
          return { ...result, content: [{ type: 'text', text: JSON.stringify(data) }] }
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
