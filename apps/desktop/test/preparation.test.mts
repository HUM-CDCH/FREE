import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { resolve } from 'node:path'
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
