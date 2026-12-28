// Pure projection. Callers persist the returned cursor with the task, and own delivery.
import { createHash } from 'node:crypto'

const terminal = new Set(['done', 'failed', 'cancelled'])
const delays = [15, 30, 60, 120, 180]
const iso = ms => new Date(ms).toISOString()
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const brief = value => typeof value === 'string' ? value.trim().slice(0, 240) : ''

export function monitorDue(previous, now = Date.now()) {
  if (terminal.has(previous?.state)) return false
  const next = Date.parse(previous?.nextPollAt)
  return !Number.isFinite(next) || now >= next || now < Date.parse(previous?.checkedAt)
}

function latest(now, ...timestamps) {
  const times = timestamps.map(value => Date.parse(value)).filter(ms => ms <= now)
  return times.length ? iso(Math.max(...times)) : null
}

export function monitorUpdate(previous, status, { now = Date.now(), idleNoticeSec = 900 } = {}) {
  const prior = previous ?? {}
  if (terminal.has(prior.state)) return { ...prior, delta: null }
  const schedule = reset => {
    const step = reset ? 0 : Math.min((prior.step ?? -1) + 1, delays.length - 1)
    return { step, checkedAt: iso(now), nextPollAt: iso(now + 1000 * delays[step]) }
  }
  const state = brief(status?.state)
  if (!state || status.transient || state === 'unknown') {
    return { ...prior, ...schedule(false), transient: true, delta: null }
  }

  const worker = status.worker
  const heartbeatAt = latest(now, prior.heartbeatAt, status.heartbeatAt, worker?.updatedAt)
  const phase = brief(status.phase) || prior.phase || ''
  const phaseChanged = !!prior.state && (state !== prior.state || phase !== prior.phase)
  const summary = brief(status.summary)
  const question = state === 'question' ? digest([status.questionId, status.question]) : null
  const error = status.error ? digest(status.error) : null
  const evidence = digest([status.summary, status.commit, status.artifacts, status.endCommit,
    status.agents?.filter?.(a => terminal.has(a?.phase) || a?.phase === 'completed')
      .map(a => `${a.name}:${a.phase}`).sort()])
  const done = Number.isSafeInteger(worker?.done) && worker.done >= 0 ? worker.done : 0
  const workerDone = phaseChanged ? done : Math.max(done, prior.workerDone ?? 0)
  const progressAt = latest(now, prior.reportedAt, status.lastEffectiveProgressAt, status.lastProgressAt)
  const advanced = phaseChanged || evidence !== prior.evidence || workerDone > prior.workerDone ||
    progressAt !== prior.reportedAt || question !== prior.question
  const lastEffectiveProgressAt = advanced ? iso(now) : prior.lastEffectiveProgressAt
  const threshold = Number.isFinite(idleNoticeSec) && idleNoticeSec > 0 ? idleNoticeSec * 1000 : 900000
  // Never count an offline/sleep gap as observed inactivity. Require independent
  // evidence of an idle execution session as well as stale work and heartbeat.
  const gap = prior.transient || now - Date.parse(prior.nextPollAt) > delays.at(-1) * 1000
  const observedSince = advanced || gap ? iso(now) : prior.observedSince
  const quietSince = latest(now, observedSince, heartbeatAt, lastEffectiveProgressAt)
  const anomaly = ['working', 'running', 'accepted'].includes(state) && status.stalled === true &&
    status.sessionState === 'idle' && !!quietSince && now - Date.parse(quietSince) >= threshold

  let type
  if (terminal.has(state)) type = 'terminal'
  else if (question && question !== prior.question) type = 'question'
  else if (error && error !== prior.error) type = 'error'
  else if (phaseChanged) type = 'phase_changed'
  else if (anomaly && !prior.anomaly) type = 'confirmed_anomaly'
  return {
    ...schedule(advanced || gap), state, phase, heartbeatAt, lastEffectiveProgressAt,
    observedSince, reportedAt: progressAt, evidence, workerDone, question, error, anomaly,
    delta: type ? { type, state, phase, summary } : null
  }
}
