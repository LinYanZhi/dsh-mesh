import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'

const sessionId = 'session-testhistory'
test('src-only installation reads history without scripts and reports missing sessions', async t => {
  const home = mkdtempSync(join(import.meta.dirname, 'history-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  cpSync(join(import.meta.dirname, '../src'), join(home, 'src'), { recursive: true })
  const { buildSessionHistory } = await import(pathToFileURL(join(home, 'src/tools/session-history.js')))
  const query = async () => JSON.parse((await buildSessionHistory()[0].handler({ home, sessionId, limit: 1 })).content[0].text)
  assert.equal((await query()).code, 'E_NOT_FOUND')
  const dir = join(home, 'sessions', 'project', sessionId)
  mkdirSync(dir, {recursive: true})
  const frame = text => zstdCompressSync(Buffer.from(JSON.stringify({type:'user/message', data:{content:[{type:'text',text}]}})+'\n'))
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat([frame('first'), frame('last'), frame('pending').subarray(0,3)]))
  const result = await query()
  assert.equal(result.totalMessages, 2)
  assert.deepEqual(result.messages, [{role:'user', text:'last'}])
  const cli = execFileSync(process.execPath,[join(import.meta.dirname,'../scripts/session-history.mjs'),'--home',home,'--session',sessionId,'--limit','1'])
  assert.deepEqual(JSON.parse(cli), result)
  writeFileSync(file, 'broken')
  assert.equal((await query()).code, 'E_HISTORY')
})
