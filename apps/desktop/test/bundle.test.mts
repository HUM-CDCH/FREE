import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildEnv } from '../bundle.mjs'
import { manifest } from '../build.mjs'
const input = Object.freeze({ PATH: 'kept', LD_LIBRARY_PATH: 'unsafe', secret: 'test-only', NO_STRIP: '0' })
const tree = (t) => {
  const base = mkdtempSync(join(tmpdir(), 'free release-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'root')
  const lib = join(root, 'runtime/python/lib')
  const site = join(lib, 'python3.13/site-packages')
  return { base, root, lib, site }
}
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
