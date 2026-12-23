// Windows desktop only. Install outside node_modules in ~/.dsh-mesh/restart/.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export function idlePid(info) {
  const pid = info?.node?.pid
  if (!info?.ok || !Number.isSafeInteger(pid) || pid < 1 || !Array.isArray(info.agents)) throw Error('invalid host status')
  if (info.agents.some(a => a.status !== 'idle')) throw Error('busy host; retry when all sessions are idle')
  return pid
}

export async function restart(probe, relaunch, wait = sleep, attempts = 65) {
  const before = idlePid(await probe())
  if (idlePid(await probe()) !== before) throw Error('host changed during preflight')
  await relaunch(before)
  const deadline = Date.now() + 65000
  for (let i = 0; i < attempts && Date.now() < deadline; i++) {
    await wait(1000)
    let info
    try { info = await probe() } catch { continue }
    const after = info?.node?.pid
    if (info?.ok && Number.isSafeInteger(after) && after > 0 && after !== before && info.tools?.length) return { before, after }
  }
  throw Error(`no healthy replacement for host ${before}`)
}

async function probe() {
  const token = readFileSync(join(homedir(), '.dsh-mesh', 'host-token'), 'utf8').trim()
  const response = await fetch('http://127.0.0.1:9100/host/self', { redirect: 'error', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500) })
  if (!response.ok) throw Error(`host HTTP ${response.status}`)
  return response.json()
}

function relaunch(pid, checkOnly = false) {
  // Verify the listener, its Electron parent and the registered launch action before stopping anything.
  const script = `
$ErrorActionPreference='Stop'
$worker=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'
$app=Get-Process -Id $worker.ParentProcessId
$exe=Join-Path $env:LOCALAPPDATA 'Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
if ($worker.ExecutablePath -ne $exe -or $app.Path -ne $exe -or $app.SessionId -ne $worker.SessionId -or $app.StartTime -gt $worker.CreationDate) {throw 'wrong process tree'}
if (!(Get-NetTCPConnection -LocalPort 9100 -State Listen -OwningProcess ${pid})) {throw 'wrong listener'}
$task=Get-ScheduledTask -TaskName DSH-Relaunch -TaskPath '\\'
if ($task.State -ne 'Ready' -or $task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $exe -or $task.Actions[0].Arguments) {throw 'expected a direct, argument-free Desktop launch task'}
${checkOnly ? 'exit 0' : `
$headers=@{Authorization='Bearer '+([IO.File]::ReadAllText((Join-Path $env:USERPROFILE '.dsh-mesh\\host-token'))).Trim()}
$info=Invoke-RestMethod -Uri 'http://127.0.0.1:9100/host/self' -Headers $headers -TimeoutSec 3 -MaximumRedirection 0
if (!$info.ok -or $info.node.pid -ne ${pid} -or $null -eq $info.agents -or @($info.agents | Where-Object {$_.status -ne 'idle'}).Count) {throw 'busy or changed host'}
$null=$app.CloseMainWindow()
if (!$app.WaitForExit(6000)) {Stop-Process -InputObject $app -ErrorAction Stop; $app.WaitForExit(5000) | Out-Null}
if (!$app.HasExited) {throw 'old desktop still running'}
Start-Sleep -Seconds 2
Start-ScheduledTask -InputObject $task`}`
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 30000, stdio: ['ignore','ignore','inherit'] })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.platform !== 'win32') throw Error('Windows Desktop required')
  if (process.argv[2] === '--check') {
    const info = await probe()
    const pid = idlePid(info)
    relaunch(pid, true)
    console.log('validated process tree and launcher', pid)
  } else if (process.argv.length === 2) console.log(JSON.stringify(await restart(probe, relaunch)))
  else throw Error('unexpected argument')
}
