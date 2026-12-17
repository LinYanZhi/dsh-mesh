// @generated 2026-12-11 委托注入信封：给跨机委托一个可辨认的独立身份
//
// [why] 2026-12-11 事故：peer-node → home 的委托在对端会话里只有一行 `[dsh-mesh delegation]`
//       + taskId，既没写明"这是跨机委托任务"，也没标来源节点/实例；同一会话里 DSH 自己的
//       定时任务投递是 `[SCHEDULE REMINDER BATCH]`（由 @deepseek-ai/dsh-schedule 生成，
//       只经 schedule runtime 投递），两者在纯文本层很难一眼区分，事后也无法按来源辨别。
//       本模块只负责"注入文本的身份头"；DSH 的 schedule 投递链一行都不改。
//
// 兼容性：首行的 `[dsh-mesh delegation]` / `[dsh-mesh delegation answer]` /
// `[dsh-mesh delegation cancel]` 保持不变（`scripts/drill-delegate-cancel.mjs` 与 e2e 断言
// 依赖这些锚点）；原有 `taskId=` / `conversationId=` / `policy=` / `dedicated=` 行也保留，
// 只是新增身份行，对端旧版本 mesh 与旧解析习惯都不受影响。

/** 节点中文名（与 dsh-mesh-ui 的显示口径一致；只影响注入文本，不影响路由）。 */
export const NODE_LABELS = {
  home: 'peer-x',
  company: 'peer-x',
  company2: 'peer-x',
  'company2-lan': 'peer-x（LAN）',
  home2: 'peer-x',
  'home2-wan': 'peer-x（WAN）',
  phone1: '手机',
  local: '本机'
}

/** 节点名 → 中文名；未知节点原样返回，绝不返回空串。 */
export function nodeLabel(name) {
  const raw = String(name || '').trim()
  if (!raw) return '未知节点'
  return NODE_LABELS[raw.toLowerCase()] || raw
}

/**
 * 「peer-x (peer-node · dsh0)」——中文 + 原始节点名 + 实例，实例缺失时只写节点。
 * @param {string} name - mesh 节点名。
 * @param {string} [instance] - DSH 实例名（dsh0/dsh1…）；`unknown` 视为缺失。
 * @returns {string} 稳定的来源/目标描述。
 */
export function describeNode(name, instance) {
  const raw = String(name || '').trim() || 'unknown'
  const inst = String(instance || '').trim()
  const instText = inst && inst !== 'unknown' ? ` · ${inst}` : ''
  return `${nodeLabel(raw)} (${raw}${instText})`
}

/** 身份行：明确否掉"定时任务"与"本机用户消息"两种误读（模型侧也读得到）。 */
export const ORIGIN_LINE =
  'origin=cross-machine delegation (dsh-mesh) — NOT a scheduled task, NOT a message from the local user; '
  + 'do not read it as a schedule reminder'

/** 状态语义说明：只有 status.json 是权威，消息里的 state 是投递时的快照。 */
export const STATE_FLOW = 'submitted → working / question → answered → working → done（或 failed）；权威状态看对端 .mesh/tasks/<taskId>/status.json'

const OPENERS = {
  delegation: '[dsh-mesh delegation] 委托任务（跨机；不是定时任务，也不是本机用户消息）',
  answer: '[dsh-mesh delegation answer] 委托任务回复（跨机；不是定时任务，也不是本机用户消息）',
  cancel: '[dsh-mesh delegation cancel] 委托任务终止请求（跨机；不是定时任务，也不是本机用户消息）'
}

/**
 * 构造注入信封的身份头（不含正文）。
 *
 * @param {object} spec - 身份字段。
 * @param {'delegation'|'answer'|'cancel'} [spec.kind] - 信封种类。
 * @param {string} spec.taskId - 任务 id（T-…）。
 * @param {string} [spec.conversationId] - 对话 id（C-…）。
 * @param {string} [spec.from] - 发起节点名。
 * @param {string} [spec.fromInstance] - 发起 DSH 实例。
 * @param {string} [spec.to] - 目标节点名。
 * @param {string} [spec.toInstance] - 目标 DSH 实例。
 * @param {string} [spec.state] - 投递时的状态快照。
 * @param {string} [spec.policy] - new / continue。
 * @param {boolean} [spec.dedicated] - 是否专用委托会话。
 * @param {string} [spec.workspace] - 目标工作区。
 * @param {string} [spec.requestPath] - 请求原文路径（可选，只读）。
 * @param {boolean} [spec.stateFlow] - 是否附状态机说明（默认仅首轮委托附）。
 * @returns {string} 多行身份头，`\n\n` 之后由调用方拼接正文。
 */
export function delegationHeader(spec = {}) {
  const kind = Object.hasOwn(OPENERS, spec.kind) ? spec.kind : 'delegation'
  const lines = [OPENERS[kind], `taskId=${spec.taskId || ''}`]
  if (spec.conversationId) lines.push(`conversationId=${spec.conversationId}`)
  if (spec.from) lines.push(`from=${describeNode(spec.from, spec.fromInstance)}`)
  if (spec.to) lines.push(`to=${describeNode(spec.to, spec.toInstance)}`)
  if (spec.state) lines.push(`state=${spec.state}`)
  if (spec.policy) lines.push(`policy=${spec.policy}`)
  if (typeof spec.dedicated === 'boolean') lines.push(`dedicated=${spec.dedicated}`)
  if (spec.workspace) lines.push(`workspace=${spec.workspace}`)
  if (spec.requestPath) lines.push(`request=${spec.requestPath}`)
  const withFlow = spec.stateFlow === undefined ? kind === 'delegation' : spec.stateFlow === true
  if (withFlow) lines.push(`stateFlow=${STATE_FLOW}`)
  lines.push(ORIGIN_LINE)
  return lines.join('\n')
}
