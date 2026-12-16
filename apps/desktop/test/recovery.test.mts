import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { serializeCsv, buildDurableExportTable } from 'extraction-result-export'
import { Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'

const inputs = {
  projectId: 'p',
  sourceRevisionId: 's',
  selectionId: '11111111-1111-4111-8111-111111111111',
  schemaRevisionId: '22222222-2222-4222-8222-222222222222',
  generation: 'g',
  strategy: 'CATALOG',
  model: 'pinned',
}

function packet(both = false, final = false) {
  const values = (both ? [1870, 1891] : [1891]).map((year, i) => ({
    id: 'value-' + year,
    recordId: String(year),
    fieldId: 'year',
    path: ['records', i, 'year'],
    modelValue: year,
    selectionId: inputs.selectionId,
    schemaRevisionId: inputs.schemaRevisionId,
    processing: 'saved',
    grounding: 'ungrounded',
    node: { id: 'year', type: 'integer', name: 'year' },
    evidence: [],
    lineage: [],
  }))
  return {
    answers: {},
    snapshot: {
      values,
      records: values.map((v) => ({ year: v.modelValue })),
      coverage: { processingComplete: final, sourceGeneration: inputs.generation },
    },
  }
}

const [stage, file] = process.argv.slice(2)
if (stage) {
  const db = new DatabaseSync(file)
  const q = new Queue(db, (step) => {
    if (stage === 'before' && step === 'commit' && q.get(job.id).version === 2) process.kill(process.pid, 'SIGKILL')
  })
  const r = new Reviews(q)
  q.admit('req', inputs)
  const job = q.claim()!
  q.publish(job, 1, packet())
  job.version++
  r.decide(job.id, 1, 0, 'value-1891', { action: 'EDITED', value: 1892 })
  q.calling(job, 'pending')
  writeFileSync(file + '.claim', JSON.stringify(job))
  q.publish(job, 2, packet(true), false, ['pending'])
  if (stage === 'after') process.kill(process.pid, 'SIGKILL')
  throw Error('Crash injection missed')
}

for (const stage of ['before', 'after'])
  test('T11 kill ' + stage + ' commit before turn_ack preserves corrections', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'free-recovery-'))
    const file = join(dir, 'archive.sqlite')
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), stage, file], {
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.ok(child.status !== 0 && !child.error && !child.stderr.includes('Error:'), child.stderr)
    const stale = JSON.parse(readFileSync(file + '.claim', 'utf8'))
    const db = new DatabaseSync(file)
    try {
      const q = new Queue(db),
        r = new Reviews(q)
      q.recover()
      const { id } = q.admit('req', inputs)
      assert.equal(id, stale.id)
      assert.equal(q.get(id).state, 'interrupted')
      assert.equal(r.read(id).revision, 1)
      assert.equal(r.read(id).version, stage === 'before' ? 1 : 2)
      assert.deepEqual(q.unknown(id), stage === 'before' ? ['pending'] : [])
      assert.throws(() => q.publish(stale, 2, packet(true)))
      q.resume(id)
      const next = q.claim()!
      assert.equal(next.epoch, 2)
      assert.throws(() => q.publish(stale, 2, packet(true)))
      q.publish(next, 1, packet(true, true), true)
      const page = r.read(id)
      assert.equal(page.values[1].modelValue, 1891)
      assert.equal(
        serializeCsv(buildDurableExportTable(page.values, { rowsRepresent: '$', otherRepeatedFields: 'preserve' })),
        'year\r\n1870\r\n1892',
      )
      assert.equal(db.prepare('pragma integrity_check').get()!.integrity_check, 'ok')
    } finally {
      db.close()
    }
  })
