// Return only catalog fields. Never forward adapter errors or settings to peers.
export async function modelCatalog(llm, timeoutMs = 8000) {
  if (!llm?.listProviders || !llm.listModels || !llm.resolveModelInfo) {
    return {ok:false,code:'E_HOST_NO_LLM',message:'model catalog unavailable'}
  }
  let partial = false
  const models = []
  const signal = AbortSignal.timeout(timeoutMs)
  const expiry = new Promise(resolve => signal.addEventListener('abort', () => resolve({ok:true,models:[...models],partial:true}), {once:true}))
  async function collect() {
    const providers = await llm.listProviders()
    for (const {id:provider} of providers) {
      if (signal.aborted) break
      try {
        const entries = await llm.listModels(provider)
        for (const {id:model,name} of entries) {
          if (signal.aborted || models.length >= 500) return {ok:true,models,partial:true}
          if (typeof model !== 'string' || typeof provider !== 'string') { partial = true; continue }
          const row = {provider,model,name:typeof name === 'string' ? name : model}
          try {
            const info = await llm.resolveModelInfo(provider,model,signal)
            if (info.provider !== provider || info.id !== model) throw Error('model mismatch')
            const efforts = (info.reasoning?.efforts ?? []).map(e=>e.id).filter(id=>typeof id === 'string')
            const effort = info.reasoning?.defaultEffort
            models.push({...row,verified:true,efforts,defaultEffort:efforts.includes(effort) ? effort : null})
          } catch { models.push({...row,verified:false,efforts:null,defaultEffort:null}) }
        }
      } catch { partial = true }
    }
    return {ok:true,models,partial}
  }
  return Promise.race([collect().catch(()=>({ok:true,models,partial:true})),expiry])
}
