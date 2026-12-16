import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Queue, fingerprint } from '../src/queue.ts'
const inputs = {
  projectId: 'p1',
  sourceRevisionId: 's1',
  schemaRevisionId: 'r1',
  selectionId: 'm1',
  strategy: 'CATALOG',
  generation: 'g1',
  model: 'initial',
  parameters: { maxTokens: 2048 },
}
const changed = { ...inputs, selectionId: 'm2', model: 'explicit' }
const a = {
  id: 'a',
  recordId: 'A01',
  modelValue: 1870,
  fieldId: 'year',
  selectionId: 'm1',
  path: ['records', 0, 'year'],
  evidence: [{ producer: { page: 1, raw: '1870' } }],
}
const b = {
  ...a,
  id: 'b',
  modelValue: 1891,
  recordId: 'A02',
  path: ['records', 1, 'year'],
  evidence: [{ producer: { page: 2, raw: '1891' } }],
}
function packet(values = [a], complete = false, coverage = {}) {
  return {
    snapshot: {
      values,
      records: values.map((v) => ({ year: v.modelValue })),
      coverage: { processingComplete: complete, completedWindows: ['w1'], openWriteErrors: [], ...coverage },
      links: values.flatMap((v) => v.evidence.map((e) => e.producer)),
      snapshotIdentity: 'identity',
      recordScopes: {},
      issues: [],
    },
    answers: {},
  }
}
function start(q) {
  const j = q.admit('req1', inputs)
  const active = q.claim()
  assert.equal(j.id, active.id)
  return active
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'free-queue-'))
  const file = join(dir, 'archive.db')
  const db = new DatabaseSync(file)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, file, q: new Queue(db) }
}
const [point, file] = process.argv.slice(2)
if (point) {
  const db = new DatabaseSync(file)
  const q = new Queue(db, (site) => {
    if (site === point || (point === 'final' && site === 'commit' && q.get(j.id).version === 2)) process.exit(41)
  })
  const j = start(q)
  if (point === 'claim') process.exit(41)
  q.publish(j, 1, packet())
  if (point === 'ack') process.exit(41)
  if (point === 'pause' || point === 'stop') {
    q.command(j.id, point.toUpperCase())
    process.exit(41)
  }
  q.publish(q.get(j.id), 2, packet([a, b], true), true)
  process.exit(41)
}
test('pragmas and atomic admission, unique open job, replay and priority', (t) => {
  const { db, q } = fixture(t)
  for (const [name, value] of Object.entries({ journal_mode: 'wal', synchronous: 2, foreign_keys: 1 }))
    assert.equal(db.prepare('pragma ' + name).get()[name], value)
  assert.ok(db.prepare('pragma busy_timeout').get().timeout > 0)
  const j = q.admit('req1', inputs, 10)
  assert.equal(q.admit('req1', inputs, 10).id, j.id)
  assert.throws(() => q.admit('req1', changed, 10))
  assert.throws(() => q.admit('reqX', changed, 1))
  const high = q.admit('req2', { ...inputs, selectionId: 'new', sourceRevisionId: 's2' }, 1)
  const last = q.admit('req3', { ...inputs, selectionId: 'new2', sourceRevisionId: 's3' }, 10)
  assert.equal(q.claim().id, high.id)
  assert.equal(q.claim().id, j.id)
  assert.equal(q.claim().id, last.id)
  assert.equal(q.claim(), undefined)
})
test('replay same packet, progress-only publication, reject stale version/epoch/selection, finish terminal', (t) => {
  const { q } = fixture(t)
  const j = start(q)
  assert.throws(() => q.publish(j, 2, packet()))
  assert.throws(() => q.publish({ ...j, epoch: 4 }, 1, packet()))
  assert.throws(() => q.publish({ ...j, inputs: changed }, 1, packet()))
  assert.throws(() => q.publish(j, 1, packet([{ ...a, selectionId: 'foreign' }])))
  assert.deepEqual(q.publish(j, 1, packet()), { version: 1, duplicate: false, intent: 'RUN' })
  assert.deepEqual(q.publish(j, 1, packet()), { version: 1, duplicate: true, intent: 'RUN' })
  const next = packet([a], false, { completedWindows: ['w1', 'w2'] })
  assert.throws(() => q.publish(j, 2, next))
  assert.equal(q.publish(q.get(j.id), 2, next).version, 2)
  assert.deepEqual(q.latest(j.id, 1), packet())
  assert.deepEqual(q.latest(j.id, 2), next)
  const cur = q.get(j.id)
  assert.throws(() => q.publish(cur, 3, packet(), true))
  assert.throws(() => q.publish(cur, 3, packet([a], true, { openWriteErrors: [{ key: 'x' }] }), true))
  const done = packet([a, b], true)
  assert.equal(q.publish(cur, 3, done, true).version, 3)
  assert.equal(q.publish(cur, 3, done, true).duplicate, true)
  assert.equal(q.get(j.id).state, 'complete')
  assert.throws(() => q.resume(j.id))
  assert.throws(() => q.command(j.id, 'STOP'))
  assert.equal(q.get(j.id).state, 'complete')
})
test('same sequence with another body fences attempt', (t) => {
  const { q } = fixture(t)
  const j = start(q)
  q.publish(j, 1, packet())
  assert.throws(() => q.publish(j, 1, packet([a, b])))
  assert.equal(q.get(j.id).state, 'failed')
  assert.deepEqual(q.latest(j.id), packet())
})
test('call receipt before send, pause drain, change selection, historical snapshot, retirement', (t) => {
  const { q, db } = fixture(t)
  const j = start(q)
  q.calling(j, 'one')
  q.calling(j, 'two')
  q.answered(j, 'one')
  assert.deepEqual(q.unknown(j.id), ['two'])
  q.command(j.id, 'PAUSE')
  assert.throws(() => q.calling(j, 'three'))
  assert.equal(q.publish(j, 1, packet()).intent, 'PAUSE')
  q.finish(j)
  assert.equal(q.get(j.id).state, 'paused')
  q.resume(j.id, changed)
  const cur = q.claim()
  assert.equal(cur.epoch, 2)
  assert.notEqual(cur.attempt, j.attempt)
  assert.equal(cur.version, 1)
  assert.throws(() => q.publish(j, 1, packet()))
  assert.throws(() => q.publish(cur, 1, packet([{ ...a, modelValue: 1899 }])))
  const reordered = packet([
    { ...b, selectionId: 'm2', path: ['records', 0, 'year'] },
    { ...a, path: ['records', 1, 'year'] },
  ])
  assert.equal(q.publish(cur, 1, reordered).version, 2)
  assert.deepEqual(q.latest(j.id), reordered)
  const retired = packet([reordered.snapshot.values[0]], false, { retiredRecordIds: ['A01'] })
  q.publish(q.get(j.id), 2, retired)
  assert.deepEqual(q.latest(j.id), retired)
  assert.deepEqual(q.latest(j.id, 1), packet())
  assert.deepEqual(q.latest(j.id, 2), reordered)
  assert.deepEqual(q.unknown(j.id), ['two'])
  assert.deepEqual(db.prepare('pragma foreign_key_check').all(), [])
})
test('failed compute must not succeed, retry, STOP rejects new data', (t) => {
  const { q } = fixture(t)
  const j = start(q)
  q.finish(j, 'interrupted worker')
  assert.equal(q.get(j.id).state, 'failed')
  q.resume(j.id)
  const other = q.claim()
  q.command(j.id, 'STOP')
  assert.throws(() => q.publish(other, 1, packet()))
  q.recover()
  assert.equal(q.get(j.id).state, 'stopped')
  assert.throws(() => q.resume(j.id))
})
test('rollback on disk error leaves previous visible revision', (t) => {
  const { db } = fixture(t)
  let fail = false
  const q = new Queue(db, (stage) => {
    if (fail && stage === 'commit') throw Error('disk full')
  })
  const j = start(q)
  q.publish(j, 1, packet())
  fail = true
  assert.throws(() => q.publish(q.get(j.id), 2, packet([a, b], true), true))
  assert.equal(db.isTransaction, false)
  assert.deepEqual(q.latest(j.id), packet())
  assert.equal(q.get(j.id).state, 'running')
})
for (const [site, version, state] of [
  ['admit', 0, 'absent'],
  ['claim', 0, 'interrupted'],
  ['snapshot', 0, 'interrupted'],
  ['commit', 0, 'interrupted'],
  ['ack', 1, 'interrupted'],
  ['pause', 1, 'paused'],
  ['stop', 1, 'stopped'],
  ['final', 1, 'interrupted'],
  ['done', 2, 'complete'],
])
  test('hard exit at ' + site, (t) => {
    const { db, file, q } = fixture(t)
    const crash = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), site, file], {
      encoding: 'utf8',
    })
    assert.equal(crash.status, 41, crash.stderr)
    q.recover()
    q.recover()
    const job = q.admit('req1', inputs)
    assert.equal(job.version, version)
    assert.equal(job.state, state === 'absent' ? 'queued' : state)
    if (version) assert.deepEqual(q.latest(job.id), version === 1 ? packet() : packet([a, b], true))
    if (state === 'interrupted' || state === 'paused') {
      q.resume(job.id)
      const next = q.claim()
      assert.equal(next.epoch, 2)
      assert.deepEqual(next.inputs, inputs)
      q.publish(next, 1, packet([a, b], true), true)
      assert.equal(q.get(job.id).state, 'complete')
    }
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  })
test('no automatic service after reopen, resume queued', (t) => {
  const { q } = fixture(t)
  const j = q.admit('r', inputs)
  q.recover()
  assert.equal(q.get(j.id).state, 'paused')
  assert.equal(q.claim(), undefined)
  q.resume(j.id)
  assert.equal(q.claim().id, j.id)
})
test('100 cumulative publications retain all versions', (t) => {
  const { db, file, q } = fixture(t)
  let job = start(q),
    values = []
  for (let i = 1; i <= 100; i++) {
    values.push({
      ...a,
      id: String(i),
      recordId: 'R' + i,
      path: ['records', i - 1, 'year'],
      evidence: [{ producer: { page: i, raw: 'x'.repeat(850) } }],
    })
    q.publish(job, i, packet([...values]))
    job = q.get(job.id)
  }
  for (const i of [1, 50, 100]) assert.deepEqual(q.latest(job.id, i), packet(values.slice(0, i)))
  db.exec('pragma wal_checkpoint(TRUNCATE)')
  t.diagnostic('archive bytes ' + statSync(file).size)
})
test('reused objects, external publications and rollbacks keep canonical checkpoint history', (t) => {
  const { db, q } = fixture(t)
  const { id } = start(q)
  const second = new Queue(db)
  const p = packet(structuredClone([a, b]))
  const saved = []
  for (let n = 1; n <= 6; n++) {
    p.snapshot.values.reverse()
    p.snapshot.values[0].evidence[0].producer.raw += ' ' + n
    const writer = n === 3 ? second : q
    if (n === 4) {
      assert.throws(
        () =>
          writer.write(() => {
            writer.publish(writer.get(id), n, packet([a]))
            throw Error('rollback')
          }),
        /rollback/,
      )
    }
    writer.publish(writer.get(id), n, p)
    assert.equal(db.prepare('SELECT digest FROM checkpoint WHERE version=?').get(n).digest, fingerprint(p))
    assert.equal(writer.publish(writer.get(id), n, structuredClone(p)).duplicate, true)
    saved.push(structuredClone(p))
  }
  for (const [index, expected] of saved.entries()) assert.deepEqual(q.latest(id, index + 1), expected)
  const count = () => db.prepare('SELECT count(*) n FROM part').get().n
  const n = count()
  q.publish(q.get(id), 7, p)
  assert.equal(count(), n)
  db.prepare("UPDATE part SET body='null' WHERE job=? AND until IS NULL AND path=?").run(
    id,
    JSON.stringify(['snapshot', 'values', '0']),
  )
  assert.throws(() => q.latest(id), /digest/i)
  q.publish(q.get(id), 8, p)
  assert.equal(count(), n + 1)
  assert.deepEqual(q.latest(id), p)
})
