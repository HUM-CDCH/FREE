import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync, readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Library } from '../src/library.ts'
import { definition, fixture, hash } from './archive.mts'
test('projects, independent schema approvals and deletion', (t) => {
  const { lib } = fixture(t)
  assert.throws(() => lib.create('  '))
  const a = lib.create('One'),
    b = lib.create('Two')
  lib.rename(a.id, 'Renamed')
  assert.equal(lib.projects().find((p) => p.id === a.id).name, 'Renamed')
  const schema = lib.saveSchema(a.id, definition)
  assert.equal(schema.approved, false)
  lib.approve(schema.id)
  assert.equal(lib.schema(schema.id).approved, true)
  const next = lib.saveSchema(a.id, { ...definition, recordDescription: 'Book' })
  assert.notEqual(next.id, schema.id)
  assert.equal(next.approved, false)
  assert.deepEqual(lib.schema(schema.id).definition, definition)
  assert.deepEqual(lib.schemas(b.id), [])
  lib.delete(a.id)
  assert.throws(() => lib.schema(schema.id))
  assert.equal(lib.projects().length, 1)
})
test('content-addressed copy, reprocess, reopen without original, cross-project lifetime', async (t) => {
  const { q, lib, db, root, parse, file, pdf } = fixture(t)
  const a = lib.create('A'),
    b = lib.create('B')
  const first = await lib.importPDF(a.id, file)
  const other = await lib.importPDF(b.id, file)
  assert.notEqual(first.id, other.id)
  assert.equal(other.sha256, first.sha256)
  assert.equal(first.name, 'Catalog à.pdf')
  assert.equal(first.projectId, a.id)
  assert.equal(first.sha256, hash(pdf))
  rmSync(file)
  const newSource = await lib.reprocess(first.id, true)
  assert.notEqual(newSource.id, first.id)
  assert.equal(newSource.documentId, first.documentId)
  assert.notEqual(newSource.generation, first.generation)
  assert.deepEqual(
    lib.sources(a.id).map((x) => x.id),
    [newSource.id],
  )
  const reopened = new Library(q, root, parse)
  reopened.reconcile()
  assert.equal(reopened.source(first.id).generation, first.generation)
  assert.deepEqual(readFileSync(reopened.source(first.id).pdf), pdf)
  reopened.delete(a.id)
  assert.throws(() => reopened.source(first.id))
  assert.deepEqual(readFileSync(reopened.source(other.id).pdf), pdf)
  reopened.delete(b.id)
  reopened.reconcile()
  assert.equal(existsSync(other.pdf), false)
  assert.equal(existsSync(first.pdf), false)
  assert.equal(existsSync(first.runDir), false)
  assert.deepEqual(db.prepare('pragma foreign_key_check').all(), [])
})
test('reject invalid PDF before starting parser', async (t) => {
  let called = false
  const { lib, file } = fixture(t, () => {
    called = true
  })
  writeFileSync(file, 'not a PDF')
  const p = lib.create('First')
  await assert.rejects(async () => lib.importPDF(p.id, file))
  assert.equal(called, false)
  assert.deepEqual(lib.sources(p.id), [])
})
for (const mode of ['manifest', 'page', 'digest', 'generation', 'parse'])
  test('never publish corrupt ' + mode, async (t) => {
    const { lib, file } = fixture(t, (manifest, result) => {
      if (mode === 'manifest') manifest.recipe.source_sha256 = '0'.repeat(64)
      if (mode === 'page') appendFileSync(join(result, 'pages', '1.json'), ' ')
      if (mode === 'digest') manifest.digest = 'c'.repeat(64)
      if (mode === 'generation') manifest.generation = 'invalid'
      if (mode === 'parse') throw Error('interrupted')
    })
    const p = lib.create('One')
    await assert.rejects(async () => lib.importPDF(p.id, file))
    assert.deepEqual(lib.sources(p.id), [])
    lib.reconcile()
  })
for (const mode of ['page', 'pdf', 'manifest'])
  test('detect post-publication ' + mode + ' tampering', async (t) => {
    const { lib, file } = fixture(t)
    const p = lib.create('One')
    const src = await lib.importPDF(p.id, file)
    if (mode === 'pdf') appendFileSync(src.pdf, ' extra')
    if (mode === 'page') appendFileSync(join(src.runDir, 'result', 'pages', '1.json'), ' ')
    if (mode === 'manifest') writeFileSync(join(src.runDir, 'result', 'result.json'), '{}')
    assert.throws(() => lib.source(src.id))
  })
test('delete fenced by running extraction, queue graph removed once drained', async (t) => {
  const { lib, q, file, db } = fixture(t)
  const p = lib.create('One'),
    src = await lib.importPDF(p.id, file),
    schema = lib.saveSchema(p.id, definition)
  const job = q.admit('req', {
    projectId: p.id,
    sourceRevisionId: src.id,
    schemaRevisionId: schema.id,
    selectionId: randomUUID(),
    strategy: 'ARTICLE',
    generation: src.generation,
    model: 'model',
  })
  const active = q.claim()
  assert.throws(() => lib.delete(p.id))
  q.command(job.id, 'STOP')
  q.finish(active)
  lib.delete(p.id)
  assert.throws(() => q.get(job.id))
  assert.deepEqual(db.prepare('pragma foreign_key_check').all(), [])
})
test('no deletion with parse active, no SQL transactions span parse', async (t) => {
  const entered = Promise.withResolvers(),
    result = Promise.withResolvers()
  const { lib, file, db } = fixture(t, async () => {
    entered.resolve()
    await result.promise
  })
  const project = lib.create('One')
  const running = lib.importPDF(project.id, file)
  await entered.promise
  assert.equal(db.isTransaction, false)
  try {
    assert.throws(() => lib.delete(project.id))
  } finally {
    result.resolve()
    await running
  }
  lib.delete(project.id)
})
test('parse failure followed by GC keeps unowned file at root', async (t) => {
  const { lib, file, root } = fixture(t, () => {
    throw Error('drop')
  })
  writeFileSync(join(root, 'keep.pdf'), 'not managed')
  const project = lib.create('Old')
  await assert.rejects(async () => lib.importPDF(project.id, file))
  lib.reconcile()
  assert.ok(readdirSync(root).includes('keep.pdf'))
})

test('review opens only the cited pages and verifies them against the pinned source', async (t) => {
  const { lib, file } = fixture(t)
  const source = await lib.importPDF(lib.create('Table').id, file)
  const inputs = {
    projectId: source.projectId,
    sourceRevisionId: source.id,
    generation: source.generation,
    sourceSha256: source.sha256,
    sourceDigest: source.digest,
  }
  const result = join(source.runDir, 'result')
  for (const field of Object.keys(inputs)) assert.throws(() => lib.reviewSource({ ...inputs, [field]: randomUUID() }))
  appendFileSync(join(result, 'pages', '1.json'), ' ')
  const saved = lib.reviewSource(inputs)
  assert.equal(JSON.parse(saved.readPage(2)).page, 2)
  assert.throws(() => saved.readPage(1))
  assert.throws(() => saved.readPage(13))
  appendFileSync(join(result, 'result.json'), ' ')
  assert.throws(() => lib.reviewSource(inputs))
})
