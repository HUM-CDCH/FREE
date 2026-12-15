import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { models } from '../src/models.ts'
import { Preparation } from '../src/preparation.ts'
const root = resolve('private-models')
const layout = { kind: 'layout', revision: models.layout.revision }
const ocr = { kind: 'ocr', revision: models.ocr.revision }
const bytes = (kind) => models[kind].files.reduce((s, f) => s + f.size, 0)

for (const raw of [
  null,
  [],
  0,
  'ocr',
  {},
  { kind: 'foo' },
  { kind: '__proto__', revision: 'x' },
  { kind: 'layout' },
  { ...layout, revision: ocr.revision },
  { ...ocr, revision: ocr.revision.toUpperCase() },
  { ...ocr, repo: models.ocr.repo },
  { ...ocr, kind: ['ocr'] },
  { ...layout, url: 'https://invalid.invalid' },
  { ...layout, root: 'somewhere' },
  JSON.parse('{"__proto__":{},"kind":"layout","revision":"' + layout.revision + '"}'),
]) {
  test('reject ' + JSON.stringify(raw), () => {
    let calls = 0
    const p = new Preparation(root, async () => {
      calls++
    })
    assert.throws(() => p.start(raw), /invalid_request/)
    assert.equal(calls, 0)
    assert.equal(p.read(), null)
  })
}
test('no startup work, fixed manifest, snapshots contain only safe transfer counters', async () => {
  const log = []
  const p = new Preparation(root, async (directory, files, signal, progress) => {
    log.push({ directory, files, signal, progress })
  })
  assert.equal(p.read(), null)
  const local = p.local
  assert.equal(local.root, root)
  for (const k of ['layout', 'ocr']) assert.deepEqual(local.models[k], models[k])
  p.cancel()
  await p.finish()
  assert.equal(log.length, 0)
  for (const request of [layout, ocr]) {
    const { kind } = request
    const payload = { ...request }
    p.start(payload)
    payload.kind = 'bad'
    await p.finish()
    const { repo, revision, files } = models[kind]
    const item = log.at(-1)
    assert.equal(item.directory, root)
    assert.deepEqual(
      item.files,
      files.map((file) => ({ ...file, repo, revision })),
    )
    assert.equal(item.signal.aborted, false)
    const result = p.read()
    assert.deepEqual(result, { kind, state: 'ready', bytes: bytes(kind), total: bytes(kind) })
    result.bytes = 0
    assert.equal(p.read().bytes, bytes(kind))
  }
  assert.equal(log.length, 2)
})
test('concurrent starts, ordered progress, stale callbacks, release after cancellation', async () => {
  const active = []
  const p = new Preparation(root, (_dir, _files, signal, progress) => {
    const { promise, resolve, reject } = Promise.withResolvers()
    active.push({ promise, resolve, reject, signal, progress })
    return promise
  })
  p.start(ocr)
  assert.deepEqual(p.read(), { kind: 'ocr', state: 'downloading', bytes: 0, total: bytes('ocr') })
  assert.throws(() => p.start(layout), /download_busy/)
  assert.equal(active.length, 1)
  const a = active[0]
  a.progress(100)
  const snapshot = p.read()
  a.progress(125)
  assert.equal(snapshot.bytes, 100)
  for (const n of [12, 0, -1, 125.6, NaN, Infinity, bytes('ocr') + 1]) a.progress(n)
  assert.equal(p.read().bytes, 125)
  let settled = false
  const draining = p.finish().then(() => {
    settled = true
  })
  p.cancel()
  p.cancel()
  assert(a.signal.aborted)
  a.progress(126)
  assert.equal(p.read().bytes, 125)
  assert.throws(() => p.start(layout), /download_busy/)
  await tick()
  assert.equal(settled, false)
  a.resolve()
  await draining
  assert.equal(p.read().state, 'cancelled')
  p.start(layout)
  const b = active[1]
  a.progress(128)
  assert.equal(b.signal.aborted, false)
  assert.equal(p.read().bytes, 0)
  b.progress(33)
  b.resolve()
  await p.finish()
  b.progress(40)
  assert.deepEqual(p.read(), { kind: 'layout', state: 'ready', bytes: bytes('layout'), total: bytes('layout') })
})
for (const sync of [false, true])
  test('errors remain private and manual retry works, sync=' + sync, async () => {
    let calls = 0
    const p = new Preparation(root, () => {
      if (calls++) return Promise.resolve()
      const err = Error('private error')
      if (sync) throw err
      return Promise.reject(err)
    })
    p.start(layout)
    await p.finish()
    assert.deepEqual(p.read(), { kind: 'layout', state: 'failed', bytes: 0, total: bytes('layout') })
    assert.equal(calls, 1)
    p.start(ocr)
    await p.finish()
    assert.equal(p.read().state, 'ready')
    assert.equal(calls, 2)
  })
test('cancel aborts a pending write, waits for rejection and never marks it ready', async () => {
  const p = new Preparation(root, async (_dir, _files, signal) => {
    await tick()
    signal.throwIfAborted()
  })
  p.start(ocr)
  p.cancel()
  await p.finish()
  assert.equal(p.read().state, 'cancelled')
})

const spec = {
  format: 'free-cuda-1',
  target: process.platform === 'win32' ? 'win-amd64-cpython-313' : 'linux-x86_64-cpython-313',
  repo: 'example/component',
  revision: 'f'.repeat(40),
  tree: 'a'.repeat(64),
  lock: 'b'.repeat(64),
  sha256: 'c'.repeat(64),
  name: 'runtime.zip',
  size: 10,
  expanded: 20,
}
const gpu = { kind: 'cuda', revision: spec.revision }

test('GPU offer requires a trusted local descriptor and an installer', () => {
  const unexpected = () => assert.fail('unexpected transfer')
  assert.equal(new Preparation(root, unexpected, JSON.stringify(spec)).cuda, null)
  for (const item of [
    undefined,
    { target: 'wrong' },
    { revision: 'main' },
    { repo: 'org/../folder' },
    { name: 'CON.zip' },
    { name: '../runtime.zip' },
    { sha256: 'invalid' },
    { size: 0 },
    { expanded: Number.MAX_SAFE_INTEGER },
    { source: 'override' },
  ]) {
    const descriptor = item ? JSON.stringify({ ...spec, ...item }) : undefined
    const p = new Preparation(root, unexpected, descriptor, unexpected)
    assert.equal(p.cuda, null)
    assert.equal(p.runtime, null)
    assert.throws(() => p.start(gpu), /invalid_request/)
  }
})

test(
  'GPU installation is explicit, drains cancellation and resumes only in its own directory',
  { skip: process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform) },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'free-models-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const folder = join(dir, spec.revision, 'example--component'),
      site = join(folder, spec.tree)
    const descriptor = JSON.stringify(spec)
    const transfers = []
    let installs = 0
    const p = new Preparation(
      dir,
      async (root, files) => {
        transfers.push({ root, files })
        mkdirSync(folder, { recursive: true })
      },
      descriptor,
      async (path, raw, signal) => {
        assert.equal(path, folder)
        assert.equal(raw, descriptor)
        installs++
        if (installs === 1) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        else mkdirSync(site)
      },
    )
    assert.equal(p.runtime, null)
    assert.deepEqual(p.cuda, { repo: spec.repo, revision: spec.revision, size: 10, expanded: 20, installed: false })
    assert.equal(existsSync(folder), false)
    for (const invalid of [
      { ...gpu, revision: 'a'.repeat(40) },
      { ...gpu, repo: spec.repo },
      { ...gpu, name: spec.name },
    ])
      assert.throws(() => p.start(invalid), /invalid_request/)
    assert.equal(transfers.length, 0)
    p.start(gpu)
    await tick()
    assert.equal(installs, 1)
    assert.equal(p.runtime, null)
    assert.deepEqual(p.read(), { kind: 'cuda', state: 'downloading', bytes: 10, total: 10 })
    p.cancel()
    assert.throws(() => p.start(gpu), /download_busy/)
    await p.finish()
    assert.equal(p.read().state, 'cancelled')
    assert.equal(p.runtime, null)
    p.start(gpu)
    await p.finish()
    assert.equal(p.read().state, 'ready')
    const { name, repo, revision, size, sha256 } = spec
    assert.deepEqual(transfers, Array(2).fill({ root: dir, files: [{ name, repo, revision, size, sha256 }] }))
    assert.deepEqual(p.runtime, { folder, spec: descriptor })
    assert.equal(p.cuda.installed, true)
    const restart = new Preparation(dir, undefined, descriptor, () => assert.fail('automatic install'))
    assert.deepEqual(restart.runtime, p.runtime)
    rmdirSync(site)
    assert.equal(restart.runtime, null)
  },
)
