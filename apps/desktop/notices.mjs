import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CODEX_LICENSE, RIPGREP_LICENSE, RIPGREP_VERSION } from './codex-package.mjs'

const legal = /^(?:unlicen[cs]e|licen[cs]e|notice|copying|copyright)(?:[._-]|$)/i
const nameOK = /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/
const versionOK = /^[\w][\w.+-]*$/

// Some release archives declare a license but omit the upstream text.
// Use the exact source tag (Python/npm) or .cargo_vcs_info commit (Rust).
const supplemental = new Map([
  ['alloc-stdlib-0.3.0', ['dropbox/rust-alloc-no-stdlib/0a81fd6928ea3b33c8cd484aa4575d50ffb98012/LICENSE',
    'c0c56f26d9c051cac4d200c34c84e7ae9aaa853e01a982a1df08b09931e518ae']],
  ['dlopen2-0.8.2', ['OpenByteDev/dlopen2/cc80e4a0a90d499b677fdf7743699b4b3a43a989/LICENSE',
    '39fa265207450e77c62e90c5594a06c085b655d8374c7ced4bf7894b6bd95dd2']],
  ['docling-2.158.0', ['docling-project/docling/v2.158.0/LICENSE',
    'edb765d1e3e60d0c7a7d5fba5f2bb2c3c29f7465cecb5c22cf1185c884954e4c']],
  ['latex2mathml-3.81.1', ['roniemartinez/latex2mathml/3.81.1/LICENSE',
    '4ac1e1da07f6b343d54191c5e1716840534e08591b3f9eaec90d6800cdc47543']],
  ['libappindicator-sys-0.10.0', ['tauri-apps/libappindicator-rs/d9cfa26a20f9f1f91869d0253acd7d5adeda9999/LICENSE-MIT',
    'eb227437252b2a7a9c1fc342c93ade1f3d7ce38cc6dd754f613db07d53ceff0b']],
  ['saxes-6.0.0', ['lddubeau/saxes/v6.0.0/LICENSE',
    '0fac2374380621b22e6b50451057721a9c52935b02d16d106a9f04897f061d0e']],
  ['tokenizers-0.23.3', ['huggingface/tokenizers/v0.23.3/LICENSE',
    'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4']],
  ['webview2-com-0.39.1', ['wravery/webview2-rs/edc2caf886175ccaebe86078c9cfe1ae2a187328/LICENSE',
    '0dcf41516e608bbcb6cdc5229feb7b86fe4a643b85e7df251133c93408fdac73']],
  ['codex-0.178.0-LICENSE', ['openai/codex/rust-v0.178.0/LICENSE',
    'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc']],
  ['codex-0.178.0-NOTICE', ['openai/codex/rust-v0.178.0/NOTICE',
    '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915']],
  ['ripgrep-16.0.0-LICENSE-MIT', ['BurntSushi/ripgrep/16.0.0/LICENSE-MIT',
    '0f96a83840e146e43c0ec96a22ec1f392e0680e6c1226e6f3ba87e0740af850f']],
  ['ripgrep-16.0.0-UNLICENSE', ['BurntSushi/ripgrep/16.0.0/UNLICENSE',
    '7e12e5df4bae12cb21581ba157ced20e1986a0508dd10d0e8a4ab9a4cf94e85c']],
  ['ripgrep-16.0.0-COPYING', ['BurntSushi/ripgrep/16.0.0/COPYING',
    '01c266bced4a434da0051174d6bee16a4c82cf634e2679b6155d40d75012390f']],
])

export const NODE_LICENSE_PINS = Object.freeze({
  'v24.22.1': Object.freeze([
    'nodejs/node/v24.22.1/LICENSE',
    '5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace',
  ]),
  'v26.13.0': Object.freeze([
    'nodejs/node/v26.13.0/LICENSE',
    '8e603aa87c70d36e497004f0dec63111511cb61b7d65ace12e10ea791599286c',
  ]),
})

export const CODEX_THIRD_PARTY_LICENSES = Object.freeze([
  Object.freeze({
    dir: 'codex',
    file: 'LICENSE',
    component: 'codex-0.178.0-LICENSE',
    sha256: 'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc',
  }),
  Object.freeze({
    dir: 'codex',
    file: 'NOTICE',
    component: 'codex-0.178.0-NOTICE',
    sha256: '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915',
  }),
  Object.freeze({
    dir: 'ripgrep',
    file: 'LICENSE-MIT',
    component: 'ripgrep-16.0.0-LICENSE-MIT',
    sha256: '0f96a83840e146e43c0ec96a22ec1f392e0680e6c1226e6f3ba87e0740af850f',
  }),
  Object.freeze({
    dir: 'ripgrep',
    file: 'UNLICENSE',
    component: 'ripgrep-16.0.0-UNLICENSE',
    sha256: '7e12e5df4bae12cb21581ba157ced20e1986a0508dd10d0e8a4ab9a4cf94e85c',
  }),
  Object.freeze({
    dir: 'ripgrep',
    file: 'COPYING',
    component: 'ripgrep-16.0.0-COPYING',
    sha256: '01c266bced4a434da0051174d6bee16a4c82cf634e2679b6155d40d75012390f',
  }),
])
function supplement(name, version) {
  const component = (name === 'webview2-com-sys' ? 'webview2-com' : name) + '-' + version
  const pin = supplemental.get(component)
  if (!pin) return
  const raw = entry(process.cwd(), '.scratch/third-party/' + component + '.txt', true)
  if (Buffer.isBuffer(raw) && createHash('sha256').update(raw).digest('hex') === pin[1]) return raw.toString('utf8')
}

async function fetchPinned(file, path, sha, label) {
  const prior = entry(process.cwd(), file, true)
  if (Buffer.isBuffer(prior)) {
    if (createHash('sha256').update(prior).digest('hex') === sha) return
    throw Error('Cached license SHA-256 mismatch for ' + label + ': ' + file)
  }
  const response = await fetch('https://raw.githubusercontent.com/' + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) throw Error('Cannot obtain license for ' + label)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== sha) throw Error('Review the license for ' + label)
  writeFileSync(file, bytes, { flag: 'wx' })
}

if (import.meta.main) {
  for (const dir of ['.scratch', '.scratch/third-party']) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir)
    if (!lstatSync(dir).isDirectory()) throw Error('Invalid license directory')
  }
  for (const [component, [path, sha]] of supplemental) {
    await fetchPinned('.scratch/third-party/' + component + '.txt', path, sha, component)
  }
  const defaultNodePin = process.versions.node.split('.')[0] === '24' ? 'v24.22.1' : 'v26.13.0'
  const nodeVersion = NODE_LICENSE_PINS[process.version] ? process.version : defaultNodePin
  const [nodePath, nodeSha] = NODE_LICENSE_PINS[nodeVersion]
  await fetchPinned('.scratch/node-' + nodeVersion + '-LICENSE', nodePath, nodeSha, 'node-' + nodeVersion)
}

// Paths below a trusted build directory are package data. Never traverse a link.
function entry(base, path, raw = false) {
  let file = base,
    stat = lstatSync(file, { throwIfNoEntry: false })
  for (const part of path.split('/')) {
    if (!stat?.isDirectory() || !part || /[:\\\x00-\x1f\x7f]|[ .]$/.test(part)) return
    file = join(file, part)
    stat = lstatSync(file, { throwIfNoEntry: false })
  }
  if (stat?.isDirectory()) return readdirSync(file).sort()
  if (stat?.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024)
    return raw ? readFileSync(file) : readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim()
}

function packaged(root, dir, metadata = '') {
  const refs = new Set()
  const files = entry(root, dir)
  if (!Array.isArray(files)) return []
  function add(path) {
    const body = entry(root, path)
    if (typeof body !== 'string' || !body) return false
    refs.add(path)
    return true
  }
  for (const file of files) {
    if (legal.test(file)) add(dir + '/' + file)
    if (file === 'licenses')
      for (const child of entry(root, dir + '/licenses') ?? []) if (legal.test(child)) add(dir + '/licenses/' + child)
  }
  // PEP 639 includes nested third-party terms, often without LICENSE in the filename.
  for (const [, file] of metadata.matchAll(/^License-File: (.+)/gim)) {
    if (!add(dir + '/licenses/' + file) && !add(dir + '/' + file)) refs.add('GAP declared license file')
  }
  return [...refs].sort()
}

function rust(rows) {
  const run = (bin, ...args) =>
    execFileSync(bin, args, {
      cwd: 'src-tauri',
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const host = run('rustc', '--print', 'host-tuple').trim()
  const flags = ['--frozen', '--features=custom-protocol']
  const tree = run('cargo', 'tree', ...flags, '--prefix=none', '-e', 'normal,no-proc-macro')
  const wanted = new Set(tree.match(/^\S+ v\S+/gm)?.slice(1))
  const { packages } = JSON.parse(run('cargo', 'metadata', ...flags, '--format-version=1', '--filter-platform', host))
  for (const p of packages) {
    const key = p.name + ' v' + p.version
    if (!wanted.has(key) || !p.source?.startsWith('registry+')) continue
    wanted.delete(key)
    const dir = dirname(p.manifest_path)
    if (!lstatSync(dir).isDirectory()) throw Error('Linked registry source')
    const texts = readdirSync(dir)
      .sort()
      .filter((f) => legal.test(f) || f === p.license_file)
      .map((f) => entry(dir, f))
    rows.push(['Rust', p.name, p.version, p.license, [], texts])
  }
  if (wanted.size || !rows.some(([kind]) => kind === 'Rust')) rows.push(['Rust', 'unresolved-packages', String(wanted.size)])
}

// Vite reports the private re-export in write-excel-file 4.1.1 as a second package.
// Attribute only the known metadata-free entry point to its licensed parent. Any
// changed or orphaned entry must still reach the ordinary GAP checks below.
export function uiLicensePackages(packages) {
  const parent = packages.find(p => p?.name === 'write-excel-file')
  if (parent?.version !== '4.1.1' || parent.identifier !== 'MIT' || !parent.text?.trim()) return packages
  return packages.filter(p => !(
    p?.name === 'write-excel-file/universal' && p.version === '1.0.0' && Object.keys(p).length === 2
  ))
}

export function notices(root) {
  const { node, python, npm, packages, codex, optionalComponents } = JSON.parse(entry(root, 'versions.json'))
  const nodeRefs = packaged(root, 'licenses/node')
  const rows = [
    ['Runtime', 'Node.js', node, 'MIT', nodeRefs],
    [
      'Runtime',
      'SQLite',
      node === process.version ? process.versions.sqlite : undefined,
      'Public domain',
      ['https://sqlite.org/copyright.html'],
    ],
    [
      'Runtime',
      'CPython',
      python,
      'PSF-2.0',
      [...packaged(root, 'python'), ...packaged(root, 'python/lib/python3.13')],
    ],
  ]
  const optionalCodex = optionalComponents?.codex
  const legacyCodex = optionalCodex === undefined && codex !== undefined
  const codexKind = legacyCodex ? 'Runtime' : 'Optional'
  const codexMeta = legacyCodex ? codex : optionalCodex
  const codexRefs = packaged(root, 'licenses/codex')
  if (!codexRefs.includes('licenses/codex/LICENSE') || !codexRefs.includes('licenses/codex/NOTICE')) {
    codexRefs.push('GAP missing codex license')
  }
  const ripgrepRefs = packaged(root, 'licenses/ripgrep')
  if (
    !ripgrepRefs.includes('licenses/ripgrep/LICENSE-MIT') ||
    !ripgrepRefs.includes('licenses/ripgrep/UNLICENSE') ||
    !ripgrepRefs.includes('licenses/ripgrep/COPYING')
  ) {
    ripgrepRefs.push('GAP missing ripgrep license')
  }
  const codexLicense = typeof codexMeta?.license === 'string' && codexMeta.license.trim() ? codexMeta.license : CODEX_LICENSE
  const ripgrepVersion = legacyCodex
    ? RIPGREP_VERSION
    : (typeof codexMeta?.ripgrepVersion === 'string' && codexMeta.ripgrepVersion.trim() ? codexMeta.ripgrepVersion : undefined)
  const ripgrepLicense = typeof codexMeta?.ripgrepLicense === 'string' && codexMeta.ripgrepLicense.trim()
    ? codexMeta.ripgrepLicense
    : RIPGREP_LICENSE
  rows.push(
    [codexKind, 'codex-app-server', codexMeta?.version, codexLicense, codexRefs],
    [codexKind, 'ripgrep', ripgrepVersion, ripgrepLicense, ripgrepRefs],
  )
  if (!Object.keys(npm ?? {}).length) rows.push(['Server', 'empty-inventory'])
  for (const [name, p] of Object.entries(npm ?? {})) {
    const refs = packaged(root, 'licenses/' + name)
    if (name.startsWith('@napi-rs/keyring-') && p?.version === npm['@napi-rs/keyring']?.version)
      refs.push(...packaged(root, 'licenses/@napi-rs/keyring'))
    rows.push(['Server', name, p?.version, p?.license, refs])
  }
  const ui = JSON.parse(entry(process.cwd(), 'dist/.vite/license.json') || '[]')
  const expected = new Set([
    'react', 'react-dom', '@tauri-apps/api', '@xstate/react', 'pdfjs-dist', 'xstate', 'write-excel-file',
    '@fontsource-variable/albert-sans', '@fontsource-variable/source-serif-4', '@fontsource/ibm-plex-mono',
  ])
  for (const p of uiLicensePackages(ui)) {
    expected.delete(p?.name)
    rows.push([p?.name === 'pdfjs-dist' ? 'UI + PDF worker' : 'UI', p?.name, p?.version, p?.identifier, [], [p?.text]])
  }
  for (const name of expected) rows.push(['UI', name])

  if (!(entry(process.cwd(), 'dist/assets') ?? []).some((n) => /^pdf\.worker-.*\.mjs$/.test(n)))
    rows.push(['UI', 'pdf-worker'])
  const site = 'python/' + (process.platform === 'win32' ? 'Lib' : 'lib/python3.13') + '/site-packages'
  const pending = new Map(Object.entries(packages ?? {}))
  if (!pending.size) rows.push(['Wheel', 'empty-inventory'])
  for (const file of entry(root, site) ?? []) {
    if (!file.endsWith('.dist-info')) continue
    const dir = site + '/' + file
    const body = entry(root, dir + '/METADATA')
    const metadata = typeof body === 'string' ? body.split('\n\n', 1)[0] : ''
    const name = metadata
      .match(/^Name: (.+)/im)?.[1]
      .toLowerCase()
      .replace(/[-_.]+/g, '-')
    const version = metadata.match(/^Version: (.+)/im)?.[1]
    const id =
      metadata.match(/^License-Expression: (.+)/im)?.[1] ??
      metadata.match(/^License: (.{1,60})$/im)?.[1] ??
      metadata.match(/^Classifier: License :: .* :: (.+)/im)?.[1]
    if (pending.get(name) === version) pending.delete(name)
    const refs = packaged(root, dir, metadata)
    // ONNX Runtime ships both texts beside its Python modules, outside .dist-info.
    if (name === 'onnxruntime') {
      for (const file of ['LICENSE', 'ThirdPartyNotices.txt']) {
        const path = site + '/onnxruntime/' + file
        const text = entry(root, path)
        refs.push(typeof text === 'string' && text ? path : 'GAP missing onnxruntime ' + file)
      }
    }
    rows.push(['Wheel', name, version, id, refs])
  }
  for (const [name, version] of pending) rows.push(['Wheel', name, version])
  try {
    rust(rows)
  } catch {
    rows.push(['Rust', 'offline-inventory-unavailable'])
  }

  const texts = new Map(), index = new Set()
  for (const [kind, name, version, id, refs = [], bodies = []] of rows.sort()) {
    if (!nameOK.test(name ?? '') || !versionOK.test(version ?? '')) {
      index.add(kind + ' | GAP missing or invalid package metadata' + (nameOK.test(name ?? '') ? ' for ' + name : ''))
      continue
    }
    const sources = [...refs]
    if (!sources.length && !bodies.length && (kind === 'Rust' || kind === 'Wheel' || kind === 'Server'))
      bodies.push(supplement(name, version))
    for (const body of bodies) {
      if (typeof body !== 'string' || !body.trim()) continue
      const text = body.replace(/\r\n?/g, '\n').trim()
      if (/(?:\b[A-Z]:[\\/](?!\/)|\/(?:home|Users|tmp|private|mnt)\/|\x00)/i.test(text)) {
        sources.push('GAP unsafe text')
        continue
      }
      if (!texts.has(text)) texts.set(text, texts.size + 1)
      sources.push('[Text ' + texts.get(text) + ']')
    }
    const declared =
      typeof id === 'string' &&
      !/^(?:unknown|none|noassertion)$/i.test(id) &&
      /^[\w(][\w+.,() /-]{0,255}$/.test(id) &&
      !/\/(?:home|Users|tmp|private|mnt)\//i.test(id)
        ? id
        : 'GAP license identifier'
    index.add([kind, name, version, declared, sources.join(', ') || 'GAP license text'].join(' | '))
  }
  return [
    'FREE Desktop — third-party notices',
    'Paths refer to files in the runtime. GAP requires review before release.',
    'Inventory covers the staged runtime, optional downloadable runtimes, Vite chunks and normal native Cargo dependencies.',
    'Review bundled native libraries, installer components and separately obtained models independently.',
    'Vite provides a single text per component. License labels include package declarations and classifiers.',
    '',
    ...index,
    ...Array.from(texts, ([text, n]) => '\n[Text ' + n + ']\n' + text),
    '',
  ].join('\n')
}
