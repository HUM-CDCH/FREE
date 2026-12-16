import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export function buildEnv(root = process.cwd(), platform = process.platform, env = process.env) {
  if (platform !== 'linux') return { ...env }

  const lib = resolve(root, 'runtime/python/lib')
  const site = join(lib, 'python3.13/site-packages')
  let current = parse(site).root
  for (const name of site.slice(current.length).split(sep)) {
    current = join(current, name)
    if (!lstatSync(current, { throwIfNoEntry: false })?.isDirectory())
      throw Error('Missing or linked desktop Python directory.')
  }

  // linuxdeploy runs ldd on extension modules, including those outside the Python wheels.
  const wheels = []
  function collect(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const child = join(dir, entry.name)
      if (entry.name === 'lib' || entry.name.endsWith('.libs')) wheels.push(child)
      collect(child)
    }
  }
  collect(site)
  const paths = [lib, ...wheels.sort()]
  // The Linux loader splits on both separators and expands dynamic string tokens.
  if (paths.some(path => /[:;]|\$\{?(ORIGIN|LIB|PLATFORM)/.test(path)))
    throw Error('Desktop library path cannot be represented in LD_LIBRARY_PATH.')
  return { ...env, APPIMAGE_EXTRACT_AND_RUN: '1', NO_STRIP: '1', LD_LIBRARY_PATH: paths.join(':') }
}

if (import.meta.main) {
  const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'))
  const args = [cli, 'build', '--config', 'src-tauri/tauri.release.conf.json', ...process.argv.slice(2)]
  const child = spawnSync(process.execPath, args, { env: buildEnv(), stdio: 'inherit', windowsHide: true })
  process.exitCode = child.status ?? 1
}
