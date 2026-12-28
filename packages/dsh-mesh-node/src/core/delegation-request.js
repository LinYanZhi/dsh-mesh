import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function recordPath(ctx, requestId) {
  if (!ctx.peerId) throw new Error('delegation request requires an authenticated peer')
  return join(ctx.home, 'delegation-requests', hash([ctx.peerId, requestId.toLowerCase()]) + '.json')
}

function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    // Interrupted initial reservation: never guess whether it is safe to retry.
    if (error instanceof SyntaxError) return {}
    throw error
  }
}

export function lookupRequest(ctx, requestId) {
  const record = read(recordPath(ctx, requestId))
  if (!record) return { requestId, state: 'unknown', reason: 'request_not_found' }
  return record.response ?? { requestId, state: 'unknown', reason: 'dispatch_unconfirmed' }
}

// Reserve before any host side effect. Never expire an ambiguous request or resend
// a prompt on recovery. A fresh UUID is required to intentionally run again.
export function reserveRequest(ctx, requestId, args) {
  const file = recordPath(ctx, requestId)
  const digest = hash(Object.keys(args).filter(key => args[key] !== undefined).sort().map(key => [key, args[key]]))
  mkdirSync(join(ctx.home, 'delegation-requests'), { recursive: true, mode: 0o700 })
  const options = { mode: 0o600, flag: 'wx', flush: true }
  try { writeFileSync(file, JSON.stringify({ digest }), options) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    const prior = read(file)
    return { conflict: Boolean(prior?.digest && prior.digest !== digest) }
  }
  return {
    save(response) {
      const tmp = `${file}.${randomUUID()}`
      writeFileSync(tmp, JSON.stringify({ digest, response: { ...response, requestId } }), options)
      renameSync(tmp, file)
    }
  }
}
