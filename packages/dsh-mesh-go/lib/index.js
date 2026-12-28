export const name = 'dsh-mesh-go'

// Keep Mesh internals behind one adapter until the client has a public export.
export async function query() {
  const root = import.meta.resolve('dsh-mesh-node/package.json')
  const { loadPeers } = await import(new URL('src/core/pairing.js', root))
  const { callPeerTool } = await import(new URL('src/core/peer-client.js', root))
  return snapshot(loadPeers().items, callPeerTool)
}

export async function snapshot(peers, call) {
  const rows = await Promise.all(peers.slice(0, 12).map(async peer => {
    const label = String(peer?.name || '未命名').replace(/[\r\n\t]/g, ' ').slice(0, 40)
    if (!peer?.certFingerprint || !/^https:\/\//i.test(peer.url)) return `${label} · 未配置可信连接`
    try {
      const out = await call(peer, { tool: 'delegate_list', args: { activeOnly: true, limit: 100 }, timeoutMs: 3500 })
      if (!out.ok) return `${label} · Mesh 委托不可读`
      const { activeCount: n, staleActiveCount: stale } = JSON.parse(out.result.content[0].text)
      if (![n, stale].every(x => Number.isSafeInteger(x) && x >= 0) || stale > n) return `${label} · 数据不完整`
      return `${label} · Mesh 查询成功\nMesh 委托在办 ${n}　其中久未更新 ${stale}`
    } catch (err) {
      const reason = {
        E_PEER_AUTH: '认证失败', E_PEER_NO_TOKEN: '缺少配对凭据',
        E_PEER_PIN_MISMATCH: '证书不匹配', E_PEER_TIMEOUT: '查询超时',
        E_PEER_OFFLINE: 'Mesh 不可达', ECONNREFUSED: 'Mesh 拒绝连接'
      }
      const code = /\bECONNREFUSED\b/.test(err?.message) ? 'ECONNREFUSED' : err?.code
      return `${label} · ${Object.hasOwn(reason, code) ? reason[code] : '查询失败'}`
    }
  }))
  if (peers.length > rows.length) rows.push(`仅显示前 ${rows.length} 个节点`)
  return { body: rows.join('\n\n') || '未发现配对节点，请检查引擎的 Mesh 配对。', stamp: new Date().toISOString() }
}

export function register(bridge, read = query) {
  const feeds = new Set()
  let pending
  function refresh() {
    if (pending) return pending
    pending = Promise.resolve().then(read).catch(() => ({ body: '无法读取 Mesh，请检查依赖与配对。', stamp: '' }))
      .then(data => { for (const emit of feeds) emit(data) })
      .finally(() => { pending = undefined })
    return pending
  }
  bridge.panel('peers', {
    view: () => ({ type: 'stack', children: [
      { type: 'text', text: '仅查询已配对的远端 Mesh 节点，不含本机和蜂巢任务。', tone: 'muted' },
      { type: 'text', text: { $: 'data.body' } },
      { type: 'text', text: { $: 'data.stamp' }, tone: 'muted' },
      { type: 'actions', items: [{ label: '刷新', action: 'refresh' }] }
    ] }),
    data(scope, emit) {
      feeds.add(emit)
      emit({ body: '正在查询…', stamp: '' })
      void refresh()
      return () => feeds.delete(emit)
    },
    actions: { refresh: () => { void refresh(); return [] } }
  })
}

export function apply(ctx) {
  ctx.inject(['dshGo'], scope => register(scope.dshGo))
}
