// sessionController.selectModel also persists the user's default. Only touch the fresh agent.
export async function selectFreshModel(agent, llm, payload) {
  const { provider, model, reasoning_effort } = payload
  if ([provider, model, reasoning_effort].every(v => v === undefined)) return undefined
  const requested = { provider, model, ...(reasoning_effort === undefined ? {} : { reasoningEffort: reasoning_effort }) }
  const exact = value => Object.entries(requested).every(([key, v]) => value?.[key] === v)
  if (payload.sessionId !== undefined || Object.values(requested).some(v => typeof v !== 'string' || !v.trim()) ||
      !agent?.model?.select || !agent.model.current || !llm?.resolveCallConfig) {
    throw new Error('E_MODEL_UNSUPPORTED: fresh session with provider and model required')
  }
  const resolved = await llm.resolveCallConfig(requested)
  if (!exact(resolved)) throw new Error('E_MODEL_MISMATCH: resolver changed selection')
  await agent.model.select(requested)
  const current = agent.model.current()
  if (!exact(current)) throw new Error('E_MODEL_MISMATCH: session readback failed')
  return { provider, model, reasoning_effort: current.reasoningEffort ?? resolved.reasoningEffort ?? null }
}
