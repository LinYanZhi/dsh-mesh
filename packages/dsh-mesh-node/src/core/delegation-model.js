import { z } from 'zod'

export const modelFields = {
  provider: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(512).optional(),
  reasoning_effort: z.string().min(1).max(80).optional()
}

export function requestedModel(input, continuation) {
  const selection = Object.fromEntries(Object.keys(modelFields).filter(k => input[k] !== undefined).map(k => [k, input[k]]))
  if (!Object.keys(selection).length) return undefined
  if (continuation || !selection.provider || !selection.model || Object.values(selection).some(v => !v.trim() || v !== v.trim())) {
    throw new Error('E_MODEL_UNSUPPORTED: specify provider and model on a fresh session only')
  }
  return selection
}

export function verifyModel(requested, response) {
  if (requested && Object.entries(requested).some(([k, v]) => response?.selection?.[k] !== v)) {
    throw new Error('E_MODEL_MISMATCH: exact model selection unconfirmed')
  }
  return response
}
