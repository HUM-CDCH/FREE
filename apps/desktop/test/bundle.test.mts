import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { buildEnv } from '../bundle.mjs'
import { NODE_LICENSE_PINS, notices, uiLicensePackages } from '../notices.mjs'
import { SUPPORTED_DESKTOP_NODE_MAJORS, assertNoBundledCodex, hasLicenseGap, manifest, portable, readOptionalCodexCatalog, stageCrt } from '../build.mjs'
import {
  extractCodexArchive,
  parseTarGz,
  resolveCodexTarget,
  stageCodexPackage,
  validateCodexManifest,
} from '../codex-package.mjs'
const input = Object.freeze({ PATH: 'kept', LD_LIBRARY_PATH: 'unsafe', secret: 'test-only', NO_STRIP: '0' })
const tree = (t) => {
  const base = mkdtempSync(join(tmpdir(), 'free release-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'root')
  const lib = join(root, 'runtime/python/lib')
  const site = join(lib, 'python3.13/site-packages')
  return { base, root, lib, site }
}
test('Windows bundles use a complete CRT for both executables without relying on global DLLs', (t) => {
  const { base } = tree(t)
  const target = join(base, 'next')
  const names = ['vcruntime140', 'vcruntime140_1', 'vcruntime140_threads', 'msvcp140', 'msvcp140_atomic_wait']
  for (const name of names) {
    assert.throws(() => stageCrt(target, true, base), /Missing/)
    writeFileSync(join(base, name + '.dll'), name)
  }
  writeFileSync(join(base, 'unrelated.dll'), 'other')
  stageCrt(target, true, base)
  for (const folder of ['python', 'node']) {
    assert(!existsSync(join(target, folder, 'unrelated.dll')))
    for (const name of names) assert.equal(readFileSync(join(target, folder, name + '.dll'), 'utf8'), name)
  }
})

for (const os of ['win32', 'darwin'])
  test(os + ' unchanged', () => {
    assert.deepEqual(buildEnv('missing', os, input), input)
  })
if (process.platform === 'linux') {
  test('loader exact roots and order, skip links', (t) => {
    const { root, lib, site } = tree(t)
    const expected = ['z/lib', 'aa.libs', 'torch/lib', 'with spaces/my name.libs', 'lib'].map((s) => join(site, s))
    for (const path of [...expected, join(site, 'wronglibs'), join(site, 'libraries')])
      mkdirSync(path, { recursive: true })
    symlinkSync('/missing', join(site, 'other.libs'))
    symlinkSync(lib, join(site, 'cycle'))
    writeFileSync(join(site, 'file.libs'), 'x')
    assert.deepEqual(buildEnv(root, 'linux', input), {
      ...input,
      NO_STRIP: '1',
      APPIMAGE_EXTRACT_AND_RUN: '1',
      LD_LIBRARY_PATH: [lib, ...expected.sort()].join(':'),
    })
  })
  test('missing runtime', (t) => assert.throws(() => buildEnv(tree(t).root)))
  for (const bad of ['colon:name', 'semi;colon', '$ORIGIN', '${ORIGIN}', '${PLATFORM}', '$LIB'])
    test('unsafe name ' + bad, (t) => {
      const { root, site } = tree(t)
      mkdirSync(join(site, bad, 'lib'), { recursive: true })
      assert.throws(() => buildEnv(root))
    })
  for (const bad of [
    'root',
    'root/runtime',
    'root/runtime/python',
    'root/runtime/python/lib',
    'root/runtime/python/lib/python3.13/site-packages',
  ])
    test('linked ' + bad, (t) => {
      const { base, root, site } = tree(t)
      const original = join(base, bad),
        other = join(base, 'alias')
      mkdirSync(site.replace(original, other), { recursive: true })
      mkdirSync(join(original, '..'), { recursive: true })
      symlinkSync(other, original)
      assert.throws(() => buildEnv(root))
    })
}

test('bundle reads native wheel paths and never includes parent entries', (t) => {
  const windows = process.platform === 'win32'
  const python = join(import.meta.dirname, '../python/.venv', windows ? 'Scripts/python.exe' : 'bin/python3')
  if (!existsSync(python)) return t.skip('requires the Desktop Python environment')
  const { base } = tree(t)
  const site = 'python/.venv/Lib/site-packages'
  const meta = 'sample-1.dist-info'
  function file(path: string, text = '') {
    mkdirSync(dirname(join(base, path)), { recursive: true })
    writeFileSync(join(base, path), text)
  }
  file('python/pdf.py')
  file('python/reader.py')
  file('python/pyproject.toml', '[project]\ndependencies=["sample"]')
  file('python/uv.lock', '[[package]]\nname="sample"\nversion="1"')
  file(site + '/' + meta + '/METADATA', 'Name: sample\nVersion: 1\n')
  file(site + '/sample/data')
  file(site + '/sample/one')
  file(site + '/../outside')
  const rows = [meta + '/METADATA', 'sample/data', 'sample\\one', '../outside', 'sample\\..\\..\\outside']
  file(site + '/' + meta + '/RECORD', rows.map(name => name + ',,\n').join(''))
  const output = execFileSync(python, ['-I', '-S', '-B', '-c', manifest, 'Lib', 'bundle'], {
    cwd: base, encoding: 'utf8', windowsHide: true,
  })
  const expected = [meta + '/METADATA', 'sample/data']
  if (windows) expected.push('sample/one')
  assert.deepEqual(JSON.parse(output).wheels, [expected])
})

test('bundle keeps third-party wheel licenses even below upstream test directories', () => {
  const part = 'torch-2.dist-info/licenses/third_party/fbgemm/test/quantize/'
  for (const file of ['LICENSE', 'LICENSE.txt', 'LICENSE.md', 'LICENSE.rst']) assert(portable(part + file))
  for (const file of ['test.py', 'LICENSE.exe', '.env', '../LICENSE']) assert(!portable(part + file))
  assert(!portable('torch/test/LICENSE'))
})

test('inventory uses only packaged license texts and reports missing, linked and invalid entries', (t) => {
  const { base } = tree(t)
  const root = join(base, 'staged')
  const site = process.platform === 'win32' ? 'Lib' : 'lib/python3.13'
  const dir = 'python/' + site + '/site-packages/dummy-1.dist-info'
  function file(path: string, text: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  file('versions.json', JSON.stringify({
    node: process.version, python: '3.13', packages: { dummy: '1', missing: '2' },
    npm: { app: { version: '1', license: 'MIT' }, bad: { version: '1', license: 'file:///home/person' } },
  }))
  file('licenses/app/LICENSE', 'MIT')
  file('licenses/node/LICENSE', 'Node')
  file('python/lib/python3.13/LICENSE.txt', 'PSF')
  file(dir + '/METADATA', 'Name: dummy\r\nVersion: 1\r\nLicense-Expression: MIT\r\nLicense-File: nested/refs.md\r\nLicense-File: ../../../../outside\r\n\r\n')
  file(dir + '/licenses/nested/refs.md', 'Notice')
  symlinkSync(join(root, 'licenses/app'), join(root, 'licenses/bad'), process.platform === 'win32' ? 'junction' : 'dir')
  const report = notices(root)
  assert.match(report, /dummy .*licenses\/nested\/refs.md.*GAP|dummy .*GAP.*licenses\/nested\/refs.md/)
  assert.match(report, /missing .*GAP/)
  assert.match(report, /app .*licenses\/app\/LICENSE/)
  assert.match(report, /CPython .*python\/lib\/python3.13\/LICENSE.txt/)
  assert.match(report, /bad .*GAP/)
  assert(!report.includes(base) && !report.includes('licenses/bad/LICENSE'))
  assert(!report.includes('/home/person') && !report.includes('../../../../outside'))
})

test('ONNX Runtime requires both license texts in the bundled package directory', (t) => {
  const { base } = tree(t)
  const root = join(base, 'staged')
  const site = join(root, 'python', process.platform === 'win32' ? 'Lib' : 'lib/python3.13', 'site-packages')
  const meta = join(site, 'onnxruntime-1.dist-info')
  const pkg = join(site, 'onnxruntime')
  mkdirSync(meta, { recursive: true })
  mkdirSync(pkg)
  writeFileSync(join(root, 'versions.json'), JSON.stringify({ packages: { onnxruntime: '1' } }))
  writeFileSync(join(meta, 'METADATA'), 'Name: onnxruntime\nVersion: 1\nLicense: MIT License\n')
  writeFileSync(join(pkg, 'LICENSE'), 'MIT')
  writeFileSync(join(pkg, 'ThirdPartyNotices.txt'), 'Third-party notices')
  assert.match(notices(root), /onnxruntime \| 1 \| MIT License \| .*onnxruntime\/LICENSE, .*onnxruntime\/ThirdPartyNotices\.txt/)

  writeFileSync(join(pkg, 'LICENSE'), '  ')
  rmSync(join(pkg, 'ThirdPartyNotices.txt'))
  assert.match(notices(root), /GAP missing onnxruntime LICENSE, GAP missing onnxruntime ThirdPartyNotices\.txt/)
})

function tarHeader(name: string, size: number, typeflag = '0', mode = 0o644) {
  const hdr = Buffer.alloc(512, 0)
  hdr.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8')
  hdr.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii')
  hdr.write('0000000\0', 108, 8, 'ascii')
  hdr.write('0000000\0', 116, 8, 'ascii')
  hdr.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  hdr.write('00000000000\0', 136, 12, 'ascii')
  hdr.fill(0x20, 148, 156)
  hdr[156] = typeflag.charCodeAt(0)
  hdr.write('ustar\0', 257, 6, 'ascii')
  hdr.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += hdr[i]
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return hdr
}

function buildTarGz(entries: Array<{ name: string; type?: string; mode?: number; data?: Buffer | string }>) {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const data =
      entry.data == null ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    chunks.push(tarHeader(entry.name, data.length, entry.type ?? '0', entry.mode ?? 0o644))
    if (data.length > 0) {
      chunks.push(data)
      const rem = data.length % 512
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

function paxRecord(key: string, value: string) {
  const body = ` ${key}=${value}\n`
  let len = Buffer.byteLength(body) + 1
  while (String(len).length + Buffer.byteLength(body) !== len) {
    len = String(len).length + Buffer.byteLength(body)
  }
  return Buffer.from(`${len}${body}`, 'utf8')
}

test('resolveCodexTarget maps all 6 pinned targets and rejects unsupported platforms', () => {
  const cases = [
    ['win32', 'x64', 'x86_64-pc-windows-msvc', '340f10be484b461023ebec5a315b27a4de4a770f109efe997c1e301939911b4a'],
    ['win32', 'arm64', 'aarch64-pc-windows-msvc', 'c70ff0acf3ddfd51cda6aa0c7c9bc46f488041e8cf67f545be775b0e19354dcb'],
    ['darwin', 'arm64', 'aarch64-apple-darwin', 'e29c972c91061059a441274febf42e372c4082f9a2e744de0dce2d31b3dcc675'],
    ['darwin', 'x64', 'x86_64-apple-darwin', 'cbdca6ac3c1512861e9137cf02fc4406e97f5fd208ba5e926ca7664582dc776c'],
    ['linux', 'x64', 'x86_64-unknown-linux-musl', '967f7be97e200ea48919747ffec0cc588083748bc1146d5d0fe388ce9a3dc586'],
    ['linux', 'arm64', 'aarch64-unknown-linux-musl', 'd64bf2af48f002647043cd2bf416d5ddb2c70f48eb9a6471585bea2cd58601d9'],
  ] as const
  for (const [platform, arch, expectedTarget, expectedSha] of cases) {
    const info = resolveCodexTarget(platform, arch)
    assert.equal(info.target, expectedTarget)
    assert.equal(info.sha256, expectedSha)
    assert.equal(info.version, '0.178.0')
    assert.equal(info.license, 'Apache-2.0')
  }
  assert.throws(() => resolveCodexTarget('freebsd', 'x64'), /Unsupported/)
})

test('parseTarGz and extractCodexArchive reject traversal, links, reserved names, duplicates and SHA mismatch', (t) => {
  const { base } = tree(t)
  const validGz = buildTarGz([
    { name: '././@PaxHeader', type: 'x', data: paxRecord('mtime', '1700000000') },
    { name: 'bin/', type: '5', mode: 0o755 },
    { name: 'bin/codex-app-server', type: '0', mode: 0o755, data: 'bin-data' },
  ])
  const entries = parseTarGz(validGz)
  assert.equal(entries.length, 2)
  assert.equal(entries[1]?.path, 'bin/codex-app-server')
  assert.equal(entries[1]?.mode, 0o755)

  assert.throws(
    () => extractCodexArchive(validGz, join(base, 'out'), '0'.repeat(64)),
    /SHA-256 mismatch/,
  )

  const badEntries: Array<{ label: string; entries: Array<{ name: string; type?: string; data?: Buffer | string }> }> = [
    { label: 'parent traversal', entries: [{ name: '../escape', data: 'x' }] },
    { label: 'nested traversal', entries: [{ name: 'bin/../escape', data: 'x' }] },
    { label: 'absolute path', entries: [{ name: '/etc/passwd', data: 'x' }] },
    { label: 'backslash', entries: [{ name: 'bin\\app', data: 'x' }] },
    { label: 'control char', entries: [{ name: 'bin/bad\x01name', data: 'x' }] },
    { label: 'reserved win name', entries: [{ name: 'codex-path/CON.exe', data: 'x' }] },
    { label: 'symlink', entries: [{ name: 'bin/link', type: '2', data: '' }] },
    { label: 'hardlink', entries: [{ name: 'bin/hard', type: '1', data: '' }] },
    {
      label: 'duplicate',
      entries: [
        { name: 'codex-package.json', data: '{}' },
        { name: 'codex-package.json', data: '{}' },
      ],
    },
    {
      label: 'case-colliding duplicate files',
      entries: [
        { name: 'bin/codex.exe', data: 'a' },
        { name: 'bin/CODEX.EXE', data: 'b' },
      ],
    },
    {
      label: 'case-colliding file/dir conflict',
      entries: [
        { name: 'Bin', data: 'file' },
        { name: 'bin/sub.txt', data: 'sub' },
      ],
    },
    {
      label: 'PAX linkpath',
      entries: [
        { name: '././@PaxHeader', type: 'x', data: paxRecord('linkpath', '/etc/passwd') },
        { name: 'bin/ok', data: 'x' },
      ],
    },
    {
      label: 'PAX empty size',
      entries: [
        { name: '././@PaxHeader', type: 'x', data: paxRecord('size', '') },
        { name: 'bin/ok', data: 'x' },
      ],
    },
    {
      label: 'PAX hex size',
      entries: [
        { name: '././@PaxHeader', type: 'x', data: paxRecord('size', '0x10') },
        { name: 'bin/ok', data: 'x' },
      ],
    },
    {
      label: 'PAX scientific size',
      entries: [
        { name: '././@PaxHeader', type: 'x', data: paxRecord('size', '1e1') },
        { name: 'bin/ok', data: 'x' },
      ],
    },
  ]
  for (const { label, entries: bad } of badEntries) {
    assert.throws(() => parseTarGz(buildTarGz(bad)), `expected rejection for ${label}`)
  }
})

test('validateCodexManifest validates declared paths across Windows and Unix layouts without hardcoding .exe', (t) => {
  const { base } = tree(t)
  const writePkg = (name: string, files: Record<string, string>, execMode = 0o755) => {
    const dir = join(base, name)
    for (const [rel, body] of Object.entries(files)) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, body, { mode: rel.startsWith('bin/') || rel.startsWith('codex-path/') ? execMode : 0o644 })
    }
    return dir
  }

  const winDir = writePkg('win', {
    'codex-package.json': JSON.stringify({
      layoutVersion: 1,
      version: '0.178.0',
      target: 'x86_64-pc-windows-msvc',
      variant: 'codex-app-server',
      entrypoint: 'bin/codex-app-server.exe',
      execServer: 'bin/codex-exec-server.exe',
      pathDir: 'codex-path',
      resourcesDir: 'codex-resources',
    }),
    'bin/codex-app-server.exe': 'app',
    'bin/codex-exec-server.exe': 'exec',
    'bin/codex-code-mode-host.exe': 'host',
    'codex-path/rg.exe': 'rg',
    'codex-resources/codex-command-runner.exe': 'runner',
  })
  const winResult = validateCodexManifest(winDir, 'x86_64-pc-windows-msvc')
  assert.equal(winResult.manifest.entrypoint, 'bin/codex-app-server.exe')

  const unixDir = writePkg('darwin', {
    'codex-package.json': JSON.stringify({
      layoutVersion: 1,
      version: '0.178.0',
      target: 'aarch64-apple-darwin',
      variant: 'codex-app-server',
      entrypoint: 'bin/codex-app-server',
      execServer: 'bin/codex-exec-server',
      pathDir: 'codex-path',
      resourcesDir: 'codex-resources',
    }),
    'bin/codex-app-server': 'app',
    'bin/codex-exec-server': 'exec',
    'codex-path/rg': 'rg',
    'codex-resources/helper': 'helper',
  })
  const unixResult = validateCodexManifest(unixDir, 'aarch64-apple-darwin')
  assert.equal(unixResult.manifest.entrypoint, 'bin/codex-app-server')

  // Reject target mismatch and missing execServer.
  assert.throws(() => validateCodexManifest(unixDir, 'x86_64-apple-darwin'), /target/)
  symlinkSync(
    join(unixDir, 'bin'),
    join(unixDir, 'codex-resources/linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  assert.throws(() => validateCodexManifest(unixDir, 'aarch64-apple-darwin'), /link/)
  rmSync(join(unixDir, 'codex-resources/linked'))
  rmSync(join(unixDir, 'bin/codex-exec-server'))
  assert.throws(() => validateCodexManifest(unixDir, 'aarch64-apple-darwin'), /codex-exec-server/)
})

test('stageCodexPackage stages archive with per-file SHA-256 and rejects missing or tampered archives', (t) => {
  const { base } = tree(t)
  const root = join(base, 'runtime')
  const cacheDir = join(base, 'cache')
  mkdirSync(root, { recursive: true })

  assert.equal(stageCodexPackage(root, 'x86_64-pc-windows-msvc', cacheDir, false), null)
  assert.throws(() => stageCodexPackage(root, 'x86_64-pc-windows-msvc', cacheDir, true), /Missing cached Codex archive/)

  const manifestJson = JSON.stringify({
    layoutVersion: 1,
    version: '0.178.0',
    target: 'x86_64-pc-windows-msvc',
    variant: 'codex-app-server',
    entrypoint: 'bin/codex-app-server.exe',
    execServer: 'bin/codex-exec-server.exe',
    pathDir: 'codex-path',
    resourcesDir: 'codex-resources',
  })
  const gz = buildTarGz([
    { name: 'codex-package.json', data: manifestJson },
    { name: 'bin/codex-app-server.exe', mode: 0o755, data: 'server-bytes' },
    { name: 'bin/codex-exec-server.exe', mode: 0o755, data: 'exec-bytes' },
    { name: 'codex-path/rg.exe', mode: 0o755, data: 'rg-bytes' },
    { name: 'codex-resources/codex-command-runner.exe', mode: 0o755, data: 'runner-bytes' },
  ])
  const archiveDir = join(cacheDir, '0.178.0/x86_64-pc-windows-msvc')
  mkdirSync(archiveDir, { recursive: true })
  const archivePath = join(archiveDir, 'codex-app-server-package-x86_64-pc-windows-msvc.tar.gz')
  writeFileSync(archivePath, gz)

  // Default pinned SHA rejects synthetic archive.
  assert.throws(() => stageCodexPackage(root, 'x86_64-pc-windows-msvc', cacheDir, true), /SHA-256 mismatch/)

  const sha = createHash('sha256').update(gz).digest('hex')
  const meta = stageCodexPackage(root, 'x86_64-pc-windows-msvc', cacheDir, true, { expectedSha256: sha })
  assert.ok(meta)
  assert.equal(meta.version, '0.178.0')
  assert.equal(meta.target, 'x86_64-pc-windows-msvc')
  assert.equal(meta.variant, 'codex-app-server')
  assert.equal(meta.entrypoint, 'bin/codex-app-server.exe')
  assert.equal(
    meta.files['bin/codex-app-server.exe'],
    createHash('sha256').update('server-bytes').digest('hex'),
  )
  assert.equal(readFileSync(join(root, 'codex/codex-path/rg.exe'), 'utf8'), 'rg-bytes')
})

test('only the known XLSX entry point with its licensed parent shares a UI notice', () => {
  const parent = { name: 'write-excel-file', version: '4.1.1', identifier: 'MIT', text: 'MIT license' }
  const entry = { name: 'write-excel-file/universal', version: '1.0.0' }
  assert.deepEqual(uiLicensePackages([entry, parent]), [parent])
  for (const inventory of [
    [entry],
    [entry, { ...parent, text: '' }],
    [entry, { ...parent, version: '5.0.0' }],
    [{ ...entry, identifier: 'other' }, parent],
    [{ ...entry, version: '2.0.0' }, parent],
    [{ ...entry, name: 'other/universal' }, parent],
  ]) assert.deepEqual(uiLicensePackages(inventory), inventory)
})

test('notices includes Optional Codex and Ripgrep rows and detects missing license files', (t) => {
  const { base } = tree(t)
  const root = join(base, 'staged')
  function file(path: string, text: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  file(
    'versions.json',
    JSON.stringify({
      node: process.version,
      python: '3.13.18',
      packages: { dummy: '1' },
      npm: { app: { version: '1', license: 'MIT' } },
      optionalComponents: {
        codex: {
          version: '0.178.0',
          tag: 'rust-v0.178.0',
          license: 'Apache-2.0',
          ripgrepVersion: '16.0.0',
          ripgrepLicense: 'MIT OR Unlicense',
        },
      },
    }),
  )
  file('licenses/app/LICENSE', 'MIT')
  file('licenses/node/LICENSE', 'Node')
  file('licenses/codex/LICENSE', 'Apache-2.0')
  file('licenses/codex/NOTICE', 'Ratatui MIT notice')
  file('licenses/ripgrep/LICENSE-MIT', 'MIT')
  file('licenses/ripgrep/UNLICENSE', 'Unlicense')
  file('licenses/ripgrep/COPYING', 'Dual MIT/Unlicense')
  file('python/lib/python3.13/LICENSE.txt', 'PSF')
  const site = process.platform === 'win32' ? 'Lib' : 'lib/python3.13'
  const dummyMeta = `python/${site}/site-packages/dummy-1.dist-info/METADATA`
  file(dummyMeta, 'Name: dummy\nVersion: 1\nLicense-Expression: MIT\n')
  file(`python/${site}/site-packages/dummy-1.dist-info/LICENSE`, 'MIT')

  const okReport = notices(root)
  assert.equal(hasLicenseGap(okReport), false)
  assert.match(okReport, /UI \| write-excel-file \| [^|]+ \| MIT \| \[Text /)
  assert.match(okReport, /Optional \| codex-app-server \| 0\.178\.0 \| Apache-2\.0 \| licenses\/codex\/LICENSE, licenses\/codex\/NOTICE/)
  assert.match(okReport, /Optional \| ripgrep \| 16\.0\.0 \| MIT OR Unlicense \| licenses\/ripgrep\/COPYING, licenses\/ripgrep\/LICENSE-MIT, licenses\/ripgrep\/UNLICENSE/)

  rmSync(join(root, 'licenses/codex/NOTICE'))
  const gapReport = notices(root)
  assert.equal(hasLicenseGap(gapReport), true)
  assert.match(gapReport, /codex-app-server .*GAP/)

  // Omitting optionalComponents.codex entirely MUST also produce a GAP (never silently skip).
  file('licenses/codex/NOTICE', 'Ratatui MIT notice')
  file(
    'versions.json',
    JSON.stringify({
      node: process.version,
      python: '3.13.18',
      packages: { dummy: '1' },
      npm: { app: { version: '1', license: 'MIT' } },
    }),
  )
  const missingMetaReport = notices(root)
  assert.equal(hasLicenseGap(missingMetaReport), true)
  assert.match(missingMetaReport, /Optional \| GAP missing or invalid package metadata for codex-app-server/)
})

test('readOptionalCodexCatalog validates all 6 targets strictly and assertNoBundledCodex rejects bundled binaries', (t) => {
  const catalogPath = join(import.meta.dirname, '../src/codex-release-catalog.json')
  const meta = readOptionalCodexCatalog(catalogPath)
  assert.equal(meta.version, '0.178.0')
  assert.equal(meta.tag, 'rust-v0.178.0')
  assert.equal(meta.license, 'Apache-2.0')
  assert.equal(meta.ripgrepVersion, '16.0.0')
  assert.equal(meta.ripgrepLicense, 'MIT OR Unlicense')
  assert.equal(meta.targets.length, 6)

  const { base } = tree(t)
  const rawBase = JSON.parse(readFileSync(catalogPath, 'utf8'))
  const checkBadCatalog = (mutate: (c: any) => void, expected: RegExp) => {
    const clone = structuredClone(rawBase)
    mutate(clone)
    const p = join(base, `bad-${Math.random().toString(16).slice(2)}.json`)
    writeFileSync(p, JSON.stringify(clone))
    assert.throws(() => readOptionalCodexCatalog(p), expected)
  }

  checkBadCatalog(c => { c.targets['win32:x64'].archive.sha256 = '0'.repeat(64) }, /SHA-256 mismatch/)
  checkBadCatalog(c => { c.targets['darwin:arm64'].archive.expandedSize += 1 }, /expandedSize mismatch/)
  checkBadCatalog(c => { c.targets['freebsd:x64'] = structuredClone(c.targets['linux:x64']) }, /target keys mismatch/)
  checkBadCatalog(c => { delete c.targets['linux:arm64'] }, /target keys mismatch/)
  checkBadCatalog(c => { c.targets['win32:x64'].archive.name = 'wrong.tar.gz' }, /archive name mismatch/)
  checkBadCatalog(c => { c.targets['win32:x64'].files[0].sha256 = 'not-a-sha' }, /invalid file SHA-256/)
  checkBadCatalog(c => {
    const first = structuredClone(c.targets['win32:x64'].files[0])
    first.path = first.path.toUpperCase()
    c.targets['win32:x64'].files.push(first)
  }, /duplicate or case-colliding/)
  checkBadCatalog(c => {
    c.targets['win32:x64'].files = c.targets['win32:x64'].files.filter((f: any) => f.path !== 'codex-package.json')
    c.targets['win32:x64'].archive.expandedSize = c.targets['win32:x64'].files.reduce((s: number, f: any) => s + f.size, 0)
  }, /missing required file codex-package\.json/)

  // assertNoBundledCodex passes on clean runtime and fails on runtime/codex or nested codex binaries.
  const cleanDir = join(base, 'clean-runtime')
  mkdirSync(join(cleanDir, 'service'), { recursive: true })
  writeFileSync(join(cleanDir, 'service/server.cjs'), 'ok')
  assert.doesNotThrow(() => assertNoBundledCodex(cleanDir))

  const nestedBin = join(cleanDir, 'service/codex-app-server.exe')
  writeFileSync(nestedBin, 'bad')
  assert.throws(() => assertNoBundledCodex(cleanDir), /Unexpected bundled Codex artifact/)
  rmSync(nestedBin)

  mkdirSync(join(cleanDir, 'codex'), { recursive: true })
  assert.throws(() => assertNoBundledCodex(cleanDir), /runtime\/codex must not be bundled/)

  assert.equal(SUPPORTED_DESKTOP_NODE_MAJORS.has('24'), true)
  assert.equal(SUPPORTED_DESKTOP_NODE_MAJORS.has('26'), true)
  assert.equal(SUPPORTED_DESKTOP_NODE_MAJORS.has('22'), false)
  assert.ok(NODE_LICENSE_PINS['v24.22.1'])
  assert.ok(NODE_LICENSE_PINS['v26.13.0'])
})

test('hasLicenseGap inspects only the inventory index block', () => {
  const clean = [
    'FREE Desktop — third-party notices',
    'Paths refer to files in the runtime. GAP requires review before release.',
    '',
    'Runtime | Node.js | v24.22.1 | MIT | licenses/node/LICENSE',
    'Runtime | codex-app-server | 0.178.0 | Apache-2.0 | licenses/codex/LICENSE, licenses/codex/NOTICE',
    'Wheel | my-GAP-pkg | 1.0.0-GAP | MIT | licenses/my-GAP-pkg/LICENSE',
    '',
    '[Text 1]',
    'This license text happens to mention GAP in prose.',
    '',
  ].join('\n')
  assert.equal(hasLicenseGap(clean), false)

  for (const gapRow of [
    'Runtime | Node.js | v24.22.1 | MIT | GAP license text',
    'Wheel | foo | 1.0.0 | GAP license identifier | licenses/foo/LICENSE',
    'Wheel | foo | 1.0.0 | MIT | licenses/foo/LICENSE, GAP declared license file',
    'Rust | GAP missing or invalid package metadata for foo',
  ]) {
    const withGap = [
      'FREE Desktop — third-party notices',
      'Paths refer to files in the runtime. GAP requires review before release.',
      '',
      gapRow,
      '',
      '[Text 1]',
      'MIT',
      '',
    ].join('\n')
    assert.equal(hasLicenseGap(withGap), true, `expected GAP detection for ${gapRow}`)
  }
  assert.equal(hasLicenseGap('invalid report without separator'), true)
})

test('Server packages without a bundled license file use pinned supplemental notices and still GAP when unpinned', (t) => {
  const { base } = tree(t)
  const root = join(base, 'staged')
  function file(path: string, text: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  file('versions.json', JSON.stringify({
    node: process.version,
    python: '3.13',
    packages: {},
    npm: {
      saxes: { version: '6.0.0', license: 'ISC' },
      'unpinned-pkg': { version: '1.0.0', license: 'MIT' },
    },
  }))
  file('licenses/node/LICENSE', 'Node')
  file('python/lib/python3.13/LICENSE.txt', 'PSF')
  // L7: Deterministic fixture covering missing, tampered, and exact SHA-256 matched saxes@6.0.0 license text
  // without depending on whether `.scratch/third-party/saxes-6.0.0.txt` was pre-populated on checkout.
  const work = mkdtempSync(join(tmpdir(), 'free-notices-cwd-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const saxesFile = join(work, '.scratch', 'third-party', 'saxes-6.0.0.txt')
  const pinnedSaxesLicense = [
    'The ISC License',
    '',
    'Copyright (c) Contributors',
    '',
    'Permission to use, copy, modify, and/or distribute this software for any',
    'purpose with or without fee is hereby granted, provided that the above',
    'copyright notice and this permission notice appear in all copies.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES',
    'WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF',
    'MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR',
    'ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES',
    'WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN',
    'ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR',
    'IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.',
    '',
    '====',
    '',
    'The following license is the one that governed sax, from which saxes',
    'was forked. Isaac Schlueter is not *directly* involved with saxes so',
    "don't go bugging him for saxes issues.",
    '',
    'The ISC License',
    '',
    'Copyright (c) Isaac Z. Schlueter and Contributors',
    '',
    'Permission to use, copy, modify, and/or distribute this software for any',
    'purpose with or without fee is hereby granted, provided that the above',
    'copyright notice and this permission notice appear in all copies.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES',
    'WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF',
    'MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR',
    'ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES',
    'WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN',
    'ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR',
    'IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.',
    '',
    '====',
    '',
    '`String.fromCodePoint` by Mathias Bynens is no longer used, but it can',
    'still be found in old commits. It was once used according to terms of',
    'MIT License, as follows:',
    '',
    '    Copyright Mathias Bynens <https://mathiasbynens.be/>',
    '',
    '    Permission is hereby granted, free of charge, to any person obtaining',
    '    a copy of this software and associated documentation files (the',
    '    "Software"), to deal in the Software without restriction, including',
    '    without limitation the rights to use, copy, modify, merge, publish,',
    '    distribute, sublicense, and/or sell copies of the Software, and to',
    '    permit persons to whom the Software is furnished to do so, subject to',
    '    the following conditions:',
    '',
    '    The above copyright notice and this permission notice shall be',
    '    included in all copies or substantial portions of the Software.',
    '',
    '    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,',
    '    EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF',
    '    MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND',
    '    NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE',
    '    LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION',
    '    OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION',
    '    WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
    '',
  ].join('\n')
  const prevCwd = process.cwd()
  process.chdir(work)
  try {
    // 1. Missing supplemental file -> GAP
    const missingReport = notices(root)
    assert.match(missingReport, /Server \| saxes \| 6\.0\.0 \| ISC \| GAP license text/)
    assert.match(missingReport, /Server \| unpinned-pkg \| 1\.0\.0 \| MIT \| GAP license text/)

    // 2. Tampered supplemental file -> GAP (digest mismatch)
    mkdirSync(dirname(saxesFile), { recursive: true })
    writeFileSync(saxesFile, 'tampered license text\n')
    const tamperedReport = notices(root)
    assert.match(tamperedReport, /Server \| saxes \| 6\.0\.0 \| ISC \| GAP license text/)

    // 3. Exact pinned bytes -> resolved as [Text N] without GAP
    writeFileSync(saxesFile, pinnedSaxesLicense)
    const matchedReport = notices(root)
    assert.match(matchedReport, /Server \| saxes \| 6\.0\.0 \| ISC \| \[Text \d+\]/)
    assert.doesNotMatch(matchedReport, /Server \| saxes \| 6\.0\.0 \| ISC \| GAP/)
    assert.match(matchedReport, /Server \| unpinned-pkg \| 1\.0\.0 \| MIT \| GAP license text/)
  } finally {
    process.chdir(prevCwd)
  }
})
