export function receipt(task, result) {
  const r = result?.receipt ?? result ?? {}
  const fields = ['startCommit', 'endCommit', 'changes', 'verification', 'push', 'sync', 'acceptance', 'remaining']
  return {
    machine: task.node ?? r.machine ?? null,
    provider: task.selection?.provider ?? r.provider ?? null,
    model: task.selection?.model ?? r.model ?? null,
    reasoning_effort: task.selection?.reasoning_effort ?? r.reasoning_effort ?? null,
    ...Object.fromEntries(fields.map(key => [key, r[key] ?? null]))
  }
}

export function receiptInstruction(path) {
  return `在发布 done、failed、question 之前，先写 ${path}，包含 taskId、证据和 receipt。开始前记录起始提交。回执格式 ${JSON.stringify(receipt({}))}。填写实际机器、模型和强度、起止提交、改动、验证命令及结果、推送、同步、验收状态和剩余事项，未知保留 null，不含凭据。`
}
