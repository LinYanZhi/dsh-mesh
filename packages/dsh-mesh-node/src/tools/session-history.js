// @generated 2026-10-27 P1：session_history（远程只读导出某条 DSH 会话正文）
// [why] 以前只有两条路：① 委托对端 AI 导出（起会话、花 token、慢）；② 人跑到对端机器上用
//       my-skills 的 dsh-sessions.mjs。现在 mesh server 在目标机本地跑 src/core/session-history.mjs
//       解 zstd 会话日志 → 跨机一条命令看正文。
import { spawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { fail, ok } from '../core/result.js'

// Some overlays distribute only src. Keep the worker in the same deployment unit.
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'core', 'session-history.mjs')

/**
 * Resolve the DSH home directory for an instance name.
 *
 * Historically this only knew the multi-instance layout (`~/.dsh0`, `~/.dsh1`, …).
 * That breaks on single-home deployments: the Windows desktop app uses `~/.dsh`
 * (no numeric suffix) and app-center installs use an arbitrary root passed via
 * `DSH_HOME` (e.g. `/vol1/@apphome/fn-deepseek-harness`). This function now tries
 * `DSH_HOME` → `~/.dsh` → `~/.dshN`, and only accepts a candidate when its
 * `sessions/` directory actually exists; otherwise it falls back to the old
 * `~/.dshN` path so error messages stay predictable.
 *
 * @param {string} [instance] Instance id, e.g. `dsh0` / `dsh1`.
 * @returns {string} Absolute DSH home directory.
 */
export function homeOf(instance, sessionId) {
  const id = String(instance || 'dsh0').trim()
  const match = /^dsh(\d+)$/.exec(id)
  const index = match ? Number(match[1]) : 0
  const candidates = []
  if (index === 0) {
    const dshHome = String(process.env.DSH_HOME || '').trim()
    if (dshHome) candidates.push(dshHome)
    candidates.push(join(homedir(), '.dsh'))
  }
  candidates.push(join(homedir(), `.dsh${index}`))
  const found = candidates.find((dir) => {
    try {
      return existsSync(join(dir, 'sessions'))
    } catch {
      return false
    }
  })
  const fallback = found || candidates[candidates.length - 1]
  if (!sessionId) return fallback
  // Minted layouts (e.g. `~/.dsh0-022`) are neither `.dsh` nor `.dshN`, so the
  // name-based candidates above miss them and the read fails with E_NOT_FOUND
  // even though the session is right there (home 实测 2026-12-11). Resolve by
  // evidence instead: the home whose session store actually contains this id.
  for (const dir of candidates) {
    if (sessionDirIn(dir, sessionId)) return dir
  }
  for (const dir of siblingHomes()) {
    if (sessionDirIn(dir, sessionId)) return dir
  }
  return fallback
}

/** `<home>/sessions/<workspace-slug>/<session-id>/session.v4.jsonl.zstd` 的会话目录。 */
function sessionDirIn(home, sessionId) {
  const id = String(sessionId || '').trim()
  if (!id) return null
  // Stored directory names carry the full id (`session-<uuid>`); some older
  // stores used the bare uuid, so accept both spellings instead of guessing.
  const names = [id, id.replace(/^session-/, '')].filter((name, index, all) => name && all.indexOf(name) === index)
  const sessions = join(home, 'sessions')
  let slugs = []
  try {
    slugs = readdirSync(sessions, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return null
  }
  for (const slug of slugs) {
    for (const name of names) {
      const dir = join(sessions, slug.name, name)
      if (existsSync(dir)) return dir
    }
  }
  return null
}

/** Sibling DSH homes under the user profile, including minted `~/.dshN-<suffix>` layouts. */
function siblingHomes() {
  try {
    return readdirSync(homedir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\.dsh[^\\/]*$/i.test(entry.name) && entry.name !== '.dsh-mesh')
      .map((entry) => join(homedir(), entry.name))
  } catch {
    return []
  }
}

export function buildSessionHistory() {
  return [
    {
      name: 'session_history',
      title: 'Read one DSH session transcript (read-only)',
      description:
        'Read the last N messages of one session log on THIS machine (decompresses the append-only zstd session log, no model round-trip). Use peer-inspect/host_sessions to find the sessionId first. Read-only; returns role/text/time/seq + title. The DSH home is resolved by looking for the session on disk, so minted layouts such as ~/.dsh0-022 work; pass `home` to override. Requires the node ACL to allow `session_history`.',
      inputSchema: z.object({
        sessionId: z.string().describe('DSH session id, e.g. session-abf88d8c-8798-43c7-a7d7-f6266bac075a'),
        instance: z.string().optional().describe('Local DSH instance whose session store to read (default dsh0 → ~/.dsh0).'),
        home: z
          .string()
          .optional()
          .describe('Absolute DSH home override (e.g. C:\\Users\\you\\.dsh0-022). Default: resolve the home that actually contains this session.'),
        limit: z.number().int().min(1).max(200).optional().describe('How many trailing messages (default 40).')
      }),
      handler: async ({ sessionId, instance, home: homeArg, limit }) => {
        const id = String(sessionId || '').trim()
        if (!/^[A-Za-z0-9._-]{8,120}$/.test(id)) return fail('E_INVALID_ARG', 'sessionId looks invalid', { sessionId: id })
        const override = String(homeArg || '').trim()
        if (override && !isAbsolute(override)) return fail('E_INVALID_ARG', 'home must be an absolute path', { home: override })
        const home = override || homeOf(instance, id)
        const lines = Math.min(Math.max(Number(limit) || 40, 1), 200)
        const run = spawnSync(process.execPath, [SCRIPT, '--home', home, '--session', id, '--limit', String(lines)], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60000,
          // The desktop app runs the host inside Electron; process.execPath is the
          // Electron binary, so spawning it without this flag opens a GUI instead of
          // running the script (issue #3).  collect.js run() already does this.
          env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
        })
        const stdout = (run.stdout || '').trim()
        if (!stdout) {
          return fail('E_HISTORY', `session-history.mjs produced no output (exit ${run.status})`, {
            stderr: (run.stderr || '').slice(-400),
            sessionId: id,
            home
          })
        }
        try {
          const parsed = JSON.parse(stdout)
          if (parsed.ok !== true) return fail(parsed.code || 'E_HISTORY', parsed.message || 'session history failed', parsed)
          return ok(parsed)
        } catch (error) {
          return fail('E_HISTORY', `cannot parse session-history output: ${error?.message || error}`, { sample: stdout.slice(0, 300) })
        }
      }
    }
  ]
}
