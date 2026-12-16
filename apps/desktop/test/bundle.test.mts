import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildEnv } from '../bundle.mjs'
import { notices } from '../notices.mjs'
import { manifest, portable, stageCrt } from '../build.mjs'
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
