import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { blankPdf } from '../../studio/test/support/pdf.ts'
import { IngestionQueue } from '../src/ingestion.ts'
import { IngestionEstimates } from '../src/ingestion-estimate.ts'
import { Library } from '../src/library.ts'
import { createPageCounter } from '../src/pdf-page-count.ts'
import { fixture } from './archive.mts'

const timestamp = (ms: number) => new Date(ms).toISOString()

test('Live estimates follow the single Desktop queue across projects and never leak other projects’ rows', async t => {
  const { root, file, q, parse } = fixture(t)
  const hold = Promise.withResolvers<void>()
  const counter = async (paths: readonly string[]) => {
    assert.ok(paths.every(path => dirname(path) === join(root, 'ingestions')))
    return paths.length === 1 ? [10] : [null, 4]
  }
  const lib = new Library(q, root, async (...args) => { await hold.promise; return parse(...args) }, counter)
  const queue = new IngestionQueue(q, lib)
  const first = lib.create('First').id, second = lib.create('Second').id
  const files = [10, 3, 4].map(pages => {
    const path = join(dirname(file), pages + '.pdf')
    writeFileSync(path, blankPdf(pages))
    return { path }
  })
  try {
    const [queued] = (await queue.queue(first, files.slice(0, 1), false)).ingestions
    assert.ok(queued?.status === 'queued')
    assert.equal(queued.pageCount, 10)
    assert.equal(queued.estimatedCompletionAt, timestamp(Date.parse(queued.createdAt) + 83_000))
    const [unknown, next] = (await queue.queue(second, files.slice(1), false)).ingestions
    const [active] = queue.list(first).ingestions
    assert.ok(active?.status === 'parsing')
    assert.equal(active.pageCount, 10)
    assert.equal(unknown?.status, 'queued')
    assert.ok(!('pageCount' in unknown) && !('estimatedCompletionAt' in unknown))
    assert.ok(next?.status === 'queued')
    // Without a calibration, an uncounted conversion ahead occupies 30 pages. It has no ETA of its own.
    assert.equal(Date.parse(next.estimatedCompletionAt!) - Date.parse(active.estimatedCompletionAt!), 209_000 + 45_200)
    const listed = queue.list(second, [queued.workflowId])
    assert.deepEqual(listed.absent, [queued.workflowId])
    assert.deepEqual(listed.ingestions, [next, unknown])
  } finally {
    hold.resolve()
    await queue.idle()
  }
  for (const row of queue.list(second).ingestions) {
    assert.equal(row.status, 'succeeded')
    assert.ok(!('pageCount' in row) && !('estimatedCompletionAt' in row))
  }
})

test('The conversion queue, estimates and history agree after a backwards clock correction', async t => {
  const { root, file, q, parse } = fixture(t)
  const hold = Promise.withResolvers<void>()
  const started: string[] = []
  const lib = new Library(q, root, async (...args) => {
    started.push(String(q.db.prepare("SELECT id FROM source_ingestion WHERE status='parsing'").get()?.id))
    await hold.promise
    return parse(...args)
  }, async paths => paths.map(() => 4))
  const queue = new IngestionQueue(q, lib)
  const id = lib.create('Clock change').id
  const files = [2, 3, 4].map(pages => {
    const path = join(dirname(file), pages + '.pdf')
    writeFileSync(path, blankPdf(pages))
    return { path }
  })
  const { ingestions } = await queue.queue(id, files, false)
  const expected = ingestions.map(item => item.workflowId)
  let listed
  try {
    q.db.prepare('UPDATE source_ingestion SET createdAt=? WHERE id=?').run('2020-01-01T10:00:00Z', expected[2]!)
    listed = queue.list(id).ingestions
  } finally {
    hold.resolve()
    await queue.idle()
  }
  assert.deepEqual(started, expected)
  assert.deepEqual(listed.map(item => item.workflowId), expected.toReversed())
  assert.ok(Date.parse(listed[0]!.estimatedCompletionAt!) > Date.parse(listed[1]!.estimatedCompletionAt!))
})

test('Conversion history uses processing time and a median, and an overdue conversion delays queued work until now', t => {
  const { db, lib } = fixture(t)
  const projectId = lib.create('Timings').id
  const now = Date.parse('2026-01-03T08:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const insert = db.prepare(`INSERT INTO source_ingestion
    (id, projectId, name, sourcePath, sha256, layout, ocr, status, createdAt, updatedAt)
    VALUES(?, ?, 'a.pdf', '', '', 'single', 0, ?, ?, ?)`)
  insert.run('waiting', projectId, 'queued', timestamp(now - 600_000), timestamp(now))
  insert.run('busy', projectId, 'parsing', timestamp(now - 500_000), timestamp(now - 120_000))
  const estimates = new IngestionEstimates()
  estimates.admit(new Map([['busy', 2], ['waiting', 10]]))
  estimates.record(timestamp(now - 120_000), 10)
  estimates.record(timestamp(now - 70_000), 5)
  assert.equal(estimates.snapshot(db).get('waiting')?.estimatedCompletionAt, timestamp(now + 83_000))
  estimates.record(timestamp(now - 1_000), 30)
  const live = estimates.snapshot(db)
  assert.equal(live.get('busy')?.estimatedCompletionAt, timestamp(now - 80_000))
  assert.equal(live.get('waiting')?.estimatedCompletionAt, timestamp(now + 120_000))
})

test('An unavailable counter cannot prevent conversion, and retry recounts the staged copy after reopening', async t => {
  const { root, file, q, parse } = fixture(t)
  const lib = new Library(q, root, async () => { throw Error('layout_missing') }, async () => { throw Error('offline') })
  const queue = new IngestionQueue(q, lib)
  const projectId = lib.create('Retried').id
  const [initial] = (await queue.queue(projectId, [{ path: file }], false)).ingestions
  assert.ok(initial?.status === 'queued' && !('pageCount' in initial))
  await queue.idle()
  assert.equal(queue.list(projectId).ingestions[0]?.status, 'failed')
  const hold = Promise.withResolvers<void>()
  let probes = 0
  const reopened = new IngestionQueue(q, new Library(q, root, async (...args) => {
    await hold.promise
    return parse(...args)
  }, async paths => {
    probes++
    assert.deepEqual(paths, [lib.stagedIngestionPath(initial.workflowId)])
    return [12]
  }))
  try {
    const first = reopened.retry(projectId, initial.workflowId)
    assert.throws(() => reopened.dismiss(projectId, initial.workflowId), /document_busy/)
    const second = reopened.retry(projectId, initial.workflowId)
    assert.deepEqual(await first, await second)
    assert.equal(probes, 1)
    const [row] = reopened.list(projectId).ingestions
    assert.ok(row?.status === 'parsing' && row.pageCount === 12 && row.estimatedCompletionAt)
  } finally {
    hold.resolve()
    await reopened.idle()
  }
  assert.equal(reopened.list(projectId).ingestions[0]?.status, 'succeeded')
})

test('Reprocessing estimates use stored document pages without another probe', async t => {
  const { root, file, q, parse } = fixture(t)
  let probes = 0
  const lib = new Library(q, root, parse, async () => { probes++; return [] })
  const queue = new IngestionQueue(q, lib)
  const projectId = lib.create('Reread').id
  const original = await lib.importPDF(projectId, file)
  const request = {
    projectId, requestKey: randomUUID(), sourceDocumentId: original.documentId, expectedRepresentationId: original.id,
    layout: 'single', ocr: false, ocrModel: 'surya',
  } as const
  const queued = queue.queueReprocess(request)
  await queue.idle()
  assert.ok(queued.status === 'queued' && queued.pageCount === 12 && queued.estimatedCompletionAt)
  const settled = queue.queueReprocess(request)
  assert.ok(settled.status === 'succeeded' && !('estimatedCompletionAt' in settled))
  assert.equal(probes, 0)
})

test('Desktop counts staged PDFs in isolated Python without weights, ignores unreadable PDFs and respects the deadline', async t => {
  const python = process.env.FREE_PYTHON?.trim() || resolve(import.meta.dirname, '../../parsing_service/.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  if (process.env.FREE_SKIP_PYTHON === '1' || !existsSync(python)) return t.skip('Python venv unavailable or disabled')
  const { root, q, file, parse } = fixture(t)
  const runtime = {
    cwd: resolve(import.meta.dirname, '../python'),
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
  }
  const signal = new AbortController().signal
  const counter = createPageCounter(python, runtime, signal)
  const path = join(dirname(file), 'Readable.pdf')
  writeFileSync(path, blankPdf(12))
  assert.deepEqual(await createPageCounter(python, runtime, signal, 0)([path]), [])
  const lib = new Library(q, root, parse, counter)
  const queue = new IngestionQueue(q, lib)
  const projectId = lib.create('Local counts').id
  const response = await queue.queue(projectId, [{ path }, { path: file }], false)
  await queue.idle()
  const [known, malformed] = response.ingestions
  assert.ok(known?.status === 'queued' && known.pageCount === 12)
  assert.equal(known.estimatedCompletionAt, timestamp(Date.parse(known.createdAt) + 95_600))
  assert.ok(malformed?.status === 'queued' && !('pageCount' in malformed))
})
