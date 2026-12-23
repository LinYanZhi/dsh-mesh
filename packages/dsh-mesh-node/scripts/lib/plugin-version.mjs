import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function readPluginManifest(repo) {
  const local = join(repo, 'plugin')
  const host = existsSync(local) ? local : join(repo, '..', 'dsh-mesh-host')
  const manifestVersion = JSON.parse(readFileSync(join(host, 'package.json'), 'utf8')).version
  const source = readFileSync(join(host, 'lib', 'index.js'), 'utf8')
  const runtimeVersion = /^\s*export\s+const\s+PLUGIN_VERSION\s*=\s*['"]([^'"]+)['"]/m.exec(source)?.[1]
  return { manifestVersion, runtimeVersion, consistent: !!runtimeVersion && manifestVersion === runtimeVersion }
}

export function pluginVersionMismatch({ manifestVersion, runtimeVersion, consistent }) {
  return consistent ? null : `Host package version ${manifestVersion} differs from PLUGIN_VERSION ${runtimeVersion}`
}
