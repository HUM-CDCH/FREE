import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildEnv } from '../bundle.mjs'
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
