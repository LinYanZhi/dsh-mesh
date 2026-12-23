import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function readPluginManifest(repo) {
  const local = join(repo, 'plugin')
  const host = existsSync(local) ? local : join(repo, '..', 'dsh-mesh-host')
  // The public npm package has its own release sequence. Legacy layouts use version.
  const manifest = JSON.parse(readFileSync(join(host, 'package.json'), 'utf8'))
  const manifestVersion = manifest.meshRuntimeVersion ?? manifest.version
  const source = readFileSync(join(host, 'lib', 'index.js'), 'utf8')
  const runtimeVersion = /^\s*export\s+const\s+PLUGIN_VERSION\s*=\s*['"]([^'"]+)['"]/m.exec(source)?.[1]
  return { manifestVersion, runtimeVersion, consistent: !!runtimeVersion && manifestVersion === runtimeVersion }
}

export function pluginVersionMismatch({ manifestVersion, runtimeVersion, consistent }) {
  return consistent ? null : `Host package version ${manifestVersion} differs from PLUGIN_VERSION ${runtimeVersion}`
}
