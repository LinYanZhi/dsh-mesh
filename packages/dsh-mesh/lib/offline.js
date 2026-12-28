import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

function localPanel(req, write) {
  const ip = req.socket.remoteAddress?.replace(/^::ffff:/, '')
  if (ip !== '127.0.0.1' && ip !== '::1') return false
  const { host, origin } = req.headers
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host || '')) return false
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) return false
  if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return false
  return !write || (origin && req.headers['x-mesh-panel'] === '1' && /^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
}

async function input(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    if ((bytes += chunk.length) > 65536) return null
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return null }
}

function poolState(config, models) {
  const modelPool = models.validateModelPool(config.delegation?.modelPool ?? [])
  const version = createHash('sha256').update(JSON.stringify(modelPool)).digest('hex')
  return { modelPool, version }
}

export function offlineRoutes(home, load) {
  function route(name, method, modules, action) {
    return { kind: 'exact', path: '/api/dsh-mesh/' + name, async handler(req, res) {
      function send(code, result) {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: code === 200, ...result }))
      }
      if (req.method !== method) return send(405, { error: '请求方式错误' })
      if (!localPanel(req, method === 'POST')) return send(403, { error: '仅允许本机同源面板访问' })
      let services
      try { services = await Promise.all(modules.map(load)) }
      catch { return send(501, { error: '当前节点未提供此功能' }) }
      try {
        const body = method === 'POST' ? await input(req) : {}
        if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: '请求内容无效或超过 64 KB' })
        await action(send, body, ...services)
      } catch { send(500, { error: '操作失败，请检查本机节点和配置' }) }
    } }
  }
  // Read the actual config without migration or expanding the node ACL on a panel GET.
  function config() {
    const raw = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.delegation != null && (typeof raw.delegation !== 'object' || Array.isArray(raw.delegation)))) throw Error('invalid config')
    return raw
  }
  let refreshing, last = 0
  return [
    route('inbox', 'GET', ['delegation-ledger'], (send, _, ledger) => {
      const fields = ['id','eventKey','taskId','requestId','peerName','state','summary','receipt','unread','question','error','heartbeatAt','lastEffectiveProgressAt','notificationReason','readAt','updatedAt']
      const items = ledger.listInbox(home).map(row => Object.fromEntries(fields.map(k => [k, row[k]])))
      send(200, { items, unreadCount: items.filter(i => i.unread).length })
    }),
    route('inbox/sync', 'POST', ['delegation-report'], (send, _, reports) => {
      if (!refreshing && Date.now() - last > 8000) {
        last = Date.now()
        refreshing = reports.reconcileReports(home, {force:true}).catch(() => {}).finally(() => { refreshing = null })
      }
      send(200, { refreshing: Boolean(refreshing) })
    }),
    route('delegations/read', 'POST', ['delegation-ledger'], (send, {id,eventKey}, ledger) => {
      if (!id || !eventKey || typeof id !== 'string' || typeof eventKey !== 'string') return send(400, {error:'缺少事件编号'})
      if (!ledger.listInbox(home).some(i => i.id === id && i.eventKey === eventKey) || !ledger.markRead(home,id,eventKey)) return send(409, {error:'回执已更新，请刷新后重试'})
      send(200, {})
    }),
    route('models', 'GET', ['model-division'], (send, _, models) => send(200, poolState(config(),models))),
    route('models/save', 'POST', ['model-division','config'], (send, body, models, store) => {
      const state = config()
      if (body.version !== poolState(state,models).version) return send(409, {error:'模型列表已更新，请重新加载'})
      if (!Array.isArray(body.modelPool)) return send(400, {error:'模型列表格式无效'})
      let modelPool
      try { modelPool = models.validateModelPool(body.modelPool) }
      catch { return send(400, {error:'请检查模型编号、提供方、模型、推理强度和角色，编号不能重复'}) }
      state.delegation = {...state.delegation, modelPool}
      store.saveConfig(state,home)
      send(200, poolState(state,models))
    }),
    route('models/propose', 'POST', ['model-division'], async (send, {goal,tasks,offlinePolicy}, models) => {
      if (typeof goal !== 'string' || !goal.trim() || !Array.isArray(tasks) || !tasks.length || tasks.length > 30) return send(400, {error:'请填写目标和 1–30 项分工'})
      const state = config()
      try { send(200, {proposal:await models.proposeForHost(state,{goal,tasks,offlinePolicy},home)}) }
      catch { send(400, {error:'无法生成提案，请检查角色、节点和模型配置'}) }
    })
  ]
}
