// Run with Node 24 and tsx. Each turn delivers a complete, freshly decoded snapshot.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Queue, fingerprint } from '../src/queue.ts'

const inputs = {
  projectId: 'p',
  sourceRevisionId: 's',
  selectionId: 'sel',
  generation: 'g',
  strategy: 'CATALOG',
  model: 'benchmark',
  schemaRevisionId: 'r',
}

function run(count: number) {
  const dir = mkdtempSync(join(tmpdir(), 'free-measure-'))
  const file = join(dir, 'archive.sqlite')
  const db = new DatabaseSync(file)
  const sizes = () => ({ db: statSync(file).size, wal: statSync(file + '-wal').size })
  const encode = JSON.stringify
  try {
    const queue = new Queue(db)
    queue.admit('sample', inputs)
    const job = queue.claim()!
    // Measure the exact frames emitted by SQLite, avoiding overwrite on automatic checkpoint.
    db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
    const start = sizes()
    const time: number[] = [],
      samples = new Map()
    const source = {
      snapshot: {
        values: [],
        records: [],
        links: [],
        coverage: {
          completedWindows: [],
          processingComplete: false,
          sourceGeneration: 'g',
        },
      },
      answers: {},
    }
    let incoming = 0,
      last = 0,
      serialized = 0
    const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n)
    const initial = changes()
    for (let seq = 1; seq <= count; seq++) {
      const row = { year: 1800 + seq }
      const path = ['records', seq - 1, 'year']
      const citation = { page: seq, path, text: 'a'.repeat(850) }
      source.snapshot.records.push(row)
      source.snapshot.values.push({
        id: 'value-' + seq,
        recordId: String(seq),
        fieldId: 'year',
        modelValue: row.year,
        selectionId: 'sel',
        path,
        evidence: [{ producer: citation }],
      })
      source.snapshot.links.push(citation)
      source.snapshot.coverage.completedWindows.push(String(seq))
      source.snapshot.coverage.processingComplete = seq === count
      const wire = encode(source),
        packet = JSON.parse(wire)
      incoming += last = Buffer.byteLength(wire)
      if ([1, count / 2, count].includes(seq)) samples.set(seq, JSON.parse(wire))
      JSON.stringify = (...args) => {
        const json = encode(...args)
        if (json !== undefined) serialized += Buffer.byteLength(json)
        return json
      }
      const before = performance.now()
      const result = queue.publish(job, seq, packet, seq === count)
      time.push(performance.now() - before)
      JSON.stringify = encode
      assert.equal(result.version, seq)
      job.version++
    }
    const writes = changes() - initial
    const parts = db.prepare('SELECT count(*) AS n FROM part').get()!.n
    assert.equal(parts, 4 * count)
    assert.equal(db.prepare('SELECT 1 FROM part WHERE until IS NOT NULL').get(), undefined)
    const before = sizes()
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!
    assert.equal(checkpoint.busy, 0)
    const pageSize = Number(db.prepare('PRAGMA page_size').get()!.page_size)
    assert.equal(before.wal, 32 + Number(checkpoint.log) * (24 + pageSize))
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const after = sizes()
    db.close()
    const fresh = new DatabaseSync(file)
    try {
      const restored = new Queue(fresh)
      for (const [seq, packet] of samples) {
        assert.deepEqual(restored.latest(job.id, seq), packet)
        assert.equal(
          fresh.prepare('SELECT digest FROM checkpoint WHERE version=?').get(seq)!.digest,
          fingerprint(packet),
        )
      }
    } finally {
      fresh.close()
    }
    const ms = time.reduce((a, b) => a + b, 0)
    time.sort((a, b) => a - b)
    console.log(
      encode({
        count,
        start,
        before,
        after,
        rowsWritten: writes,
        parts,
        incoming,
        last,
        stringifyBytes: serialized,
        walFrames: checkpoint.log,
        pageSize,
        ms,
        meanMs: ms / count,
        p95Ms: time[Math.ceil(count * 0.95) - 1],
        verified: [...samples.keys()],
      }),
    )
  } finally {
    JSON.stringify = encode
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
for (const count of [100, 1000]) run(count)
