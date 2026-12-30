import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { sourceDocumentReprocessResponseSchema } from '../../studio/shared/sourceDocumentReprocess.contract.ts'
import { backup, CURRENT_VERSION, migrate, restore, validate } from '../src/archive.ts'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Library, type Parse } from '../src/library.ts'
import { Preparation } from '../src/preparation.ts'
import { Queue } from '../src/queue.ts'
import { admitReprocess, type ReprocessInput } from '../src/reprocess.ts'
import { Reviews } from '../src/reviews.ts'
import { Workspace } from '../src/workspace.ts'
import { createDesktopProjectApi } from '../ui/desktopProjectApi.ts'
import { fixture, makeParse, restorePreV11Index } from './archive.mts'

function writer(q: Queue, lib: Library, root: string) {
  const unexpected = () => assert.fail('No model provider, keychain or network access during PDF reprocessing')
  const workspace = new Workspace(q, lib, new Connections(q, 'profile', unexpected), new Engine(q, lib, unexpected),
    new Reviews(q), unexpected, render, unexpected, undefined, new Preparation(join(root, 'models')))
  return (method: string, params = {}) => workspace.call(method, params)
}

async function setup(t: TestContext, before?: () => Promise<void>) {
  const { db, q, lib, root, file, parse } = fixture(t)
  const { id: projectId } = lib.create('Source collection')
  const initial = await lib.importPDF(projectId, file)
  const records = []
  const convert: Parse = async (pdf, run, ocr, model, layout) => {
    records.push({ ocr, model, layout })
    await before?.()
    return parse(pdf, run, ocr, model, layout)
  }
  const call = writer(q, new Library(q, root, convert), root)
  const scope = { projectId, sourceDocumentId: initial.documentId }
  const input: ReprocessInput = {
    ...scope, expectedRepresentationId: initial.id, requestKey: randomUUID(),
    layout: 'spread', ocr: true, ocrModel: 'surya',
  }
  const listing = async () => (await call('listSourceIngestions', { projectId })).ingestions
  const head = () => lib.sourceByDocument(projectId, initial.documentId)
  return { db, q, lib, root, file, convert, initial, call, scope, projectId, input, records, listing, head }
}

test('queued reread returns before parsing, protects the current revision, and replays exactly once', async t => {
  const hold = Promise.withResolvers<void>()
  const { call, scope, input, projectId, records, initial, listing, head, lib, db } = await setup(t, () => hold.promise)
  const same = () => call('queueSourceReprocess', input)
  const admitted = await same()
  assert.equal(admitted.status, 'queued')
  assert.equal(records.length, 0)
  assert.equal(admitted.pageCount, 12)
  assert.ok(Number.isFinite(Date.parse(admitted.estimatedCompletionAt)))
  const [active] = await listing()
  assert.equal(active.workflowId, admitted.workflowId)
  assert.equal(active.status, 'parsing')
  assert.match(active.name, /^Reprocess/)
  assert.equal((await same()).workflowId, active.workflowId)
  assert.equal(head().id, initial.id)
  const state = await call('state', { projectId })
  assert.equal(state.sources[0].reprocessing, true)
  assert.equal(state.active, true)
  const awaiting = call('reprocess', input)
  await assert.rejects(call('queueSourceReprocess', { ...input, requestKey: randomUUID() }), /document_busy/)
  await assert.rejects(call('queueSourceReprocess', { ...input, layout: 'single' }), /request_conflict/)
  await assert.rejects(call('queueSourceReprocess', { ...input, ocr: false }), /request_conflict/)
  await assert.rejects(call('deleteSourceDocument', scope), /document_busy/)
  await assert.rejects(call('deleteProject', { id: projectId }), /project[ _]busy/i)
  await assert.rejects(call('deleteWeights', { kind: 'surya' }), /download_busy/)
  await assert.rejects(call('dismissSourceIngestion', { projectId, id: active.workflowId }), /document_busy/)
  hold.resolve()
  const second = await awaiting
  assert.deepEqual(records, [{ ocr: true, model: 'surya', layout: 'spread' }])
  assert.equal(second.revisionNumber, 2)
  assert.notEqual(second.id, initial.id)
  assert.equal(second.documentId, initial.documentId)
  assert.equal(head().id, second.id)
  assert.equal(lib.source(initial.id).digest, initial.digest)
  assert.equal((await same()).status, 'succeeded')
  assert.equal((await listing())[0].sourceDocumentId, initial.documentId)
  await assert.rejects(call('queueSourceReprocess', { ...input, requestKey: randomUUID() }), /stale_source/)
  const api = createDesktopProjectApi(call, { getReprocessDefaults: () => ({ ocr: true, ocrModel: 'surya' }) })
  const third = await api.reprocessSourceDocument(projectId, initial.documentId,
    { expectedRepresentationId: second.id, requestKey: randomUUID(), layout: 'pages' })
  assert.equal(sourceDocumentReprocessResponseSchema.parse(third).revisionNumber, 3)
  assert.equal(third.sourceRepresentationId, head().id)
  await assert.rejects(call('dismissSourceIngestion', { projectId, id: admitted.workflowId }), /invalid_request/)
  assert.deepEqual(await call('reprocess', input), second)
  assert.equal(records.length, 2)
  assert.equal((await call('state', { projectId })).sources[0].reprocessing, undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM source_revision').get().n, 3)
  const other = lib.create('Other')
  await assert.rejects(call('queueSourceReprocess', { ...input, projectId: other.id, requestKey: randomUUID() }), /invalid_source/)
  await assert.rejects(call('queueSourceReprocess', { ...input, path: 'unexpected.pdf' }))
  await assert.rejects(call('queueSourceReprocess', { id: second.id, ocr: true }))
  await call('deleteSourceDocument', scope)
  assert.equal(db.prepare('SELECT count(*) n FROM source_reprocessing').get().n, 0)
  assert.deepEqual(await listing(), [])
})

test('failed conversion retains the old PDF and stable failure, and explicit retry uses pinned settings', async t => {
  let failing = true
  const { call, input, projectId, records, initial, listing, head } = await setup(t, async () => {
    if (failing) throw Error('private parser details and file contents')
  })
  await assert.rejects(call('reprocess', input), /conversion_failed/)
  const [failed] = await listing()
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryable, true)
  assert.doesNotMatch(JSON.stringify(failed), /private parser/)
  assert.equal(head().id, initial.id)
  await assert.rejects(call('reprocess', input), /conversion_failed/)
  assert.equal(records.length, 1)
  await call('setPreferences', { ocrModel: 'granite_docling_v2_2b' })
  failing = false
  await call('retrySourceIngestion', { projectId, id: failed.workflowId })
  const saved = await call('reprocess', input)
  assert.equal(saved.revisionNumber, 2)
  assert.equal(head().id, saved.id)
  assert.deepEqual(records[1], records[0])
})

test('missing weights fail in the background and a changed preference never changes the admitted model', async t => {
  let installed = false
  const { call, input, records, head, listing, initial, projectId } = await setup(t, async () => {
    if (!installed) throw Error('ocr_missing')
  })
  const defaults = { ...input, ocrModel: undefined }
  const admitted = await call('queueSourceReprocess', defaults)
  assert.equal(admitted.status, 'queued')
  await assert.rejects(call('reprocess', defaults), /ocr_missing/)
  assert.equal((await listing())[0].failure.code, 'ocr_missing')
  assert.equal(head().id, initial.id)
  await call('setPreferences', { ocrModel: 'granite_docling_v2_2b' })
  await assert.rejects(call('reprocess', { ...input, ocrModel: 'granite_docling_v2_2b' }), /request_conflict/)
  installed = true
  await call('retrySourceIngestion', { projectId, id: admitted.workflowId })
  assert.equal((await call('reprocess', defaults)).revisionNumber, 2)
  assert.deepEqual(records.map(record => record.model), ['surya', 'surya'])
})

test('a reread is still discoverable by project after 200 newer uploads, including a failed conversion', async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const { db, call, input, projectId, listing } = await setup(t, () => { started.resolve(); return finish.promise })
  const { workflowId } = await call('queueSourceReprocess', input)
  await started.promise
  const awaiting = assert.rejects(call('reprocess', input), /conversion_failed/)
  const insert = db.prepare(`INSERT INTO source_ingestion(id,projectId,name,sourcePath,status,createdAt,updatedAt)
    VALUES(?,?,'paper.pdf','','failed',?,?)`)
  const later = new Date(Date.now() + 60_000).toISOString()
  for (let i = 0; i < 201; i++) insert.run(randomUUID(), projectId, later, later)
  const status = async () => (await listing()).find(row => row.workflowId === workflowId)
  assert.equal((await status()).status, 'parsing')
  finish.reject(Error('conversion_failed'))
  await awaiting
  assert.equal((await status()).retryable, true)
})

test('a failed publication rolls back the revision, and a later success makes earlier retries stale', async t => {
  const { db, call, input, projectId, initial, listing, head } = await setup(t)
  db.exec(`CREATE TRIGGER reject_result BEFORE UPDATE ON source_reprocessing
    BEGIN SELECT RAISE(ABORT, 'fixture'); END`)
  await assert.rejects(call('reprocess', input), /conversion_failed/)
  assert.equal(head().id, initial.id)
  assert.equal(db.prepare('SELECT count(*) n FROM source_revision').get().n, 1)
  db.exec('DROP TRIGGER reject_result')
  const [failed] = await listing()
  const newer = await call('reprocess', { ...input, requestKey: randomUUID() })
  const previous = (await listing()).find(row => row.workflowId === failed.workflowId)
  assert.equal(previous.retryable, undefined)
  await assert.rejects(call('retrySourceIngestion', { projectId, id: failed.workflowId }), /invalid_source|stale_source/)
  await call('dismissSourceIngestion', { projectId, id: failed.workflowId })
  assert.equal((await listing()).length, 1)
  assert.equal(head().id, newer.id)
})

test('v8 migration and restart retain queued or parsing rereads as explicit retries, including after backup', async t => {
  // Close the reopened archives before the fixture removes its Windows temp directory.
  const handles: DatabaseSync[] = []
  t.after(() => { for (const handle of handles) handle.close() })
  const { db, q, root, input, initial, records, convert, projectId } = await setup(t)
  restorePreV11Index(db)
  db.exec('DROP TRIGGER retire_schema_operations; DROP TABLE schema_operation; DROP TABLE source_reprocessing; PRAGMA user_version=8')
  migrate(db)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_VERSION)
  const workflowId = admitReprocess(q, input)
  db.prepare("UPDATE source_ingestion SET status='parsing' WHERE id=?").run(workflowId)
  db.close()
  const restarted = new DatabaseSync(join(root, 'archive.sqlite'))
  handles.push(restarted)
  migrate(restarted)
  const queue = new Queue(restarted)
  const call = writer(queue, new Library(queue, root, convert), root)
  const { ingestions: [failed] } = await call('listSourceIngestions', { projectId })
  assert.equal(failed.failure.code, 'interrupted')
  assert.equal(failed.retryable, true)
  assert.equal(records.length, 0)
  const copy = join(dirname(root), 'backup'), out = join(dirname(root), 'restored')
  backup(restarted, root, copy)
  restore(copy, out)
  const restored = new DatabaseSync(join(out, 'archive.sqlite'))
  handles.push(restored)
  migrate(restored)
  validate(restored, out)
  const restoredQueue = new Queue(restored)
  let restoredConversions = 0
  const restoredLib = new Library(restoredQueue, out, makeParse(restored, () => { restoredConversions++ }))
  const replay = writer(restoredQueue, restoredLib, out)
  assert.equal(restoredLib.sourceByDocument(projectId, initial.documentId).id, initial.id)
  assert.equal(records.length, 0)
  await replay('retrySourceIngestion', { id: workflowId, projectId })
  const result = await replay('reprocess', input)
  assert.equal(result.revisionNumber, 2)
  assert.equal(restoredConversions, 1)
  validate(restored, out)
  restored.prepare('UPDATE source_reprocessing SET publishedRevisionId=? WHERE workflowId=?').run(initial.id, workflowId)
  assert.throws(() => validate(restored, out), /invalid_archive/)
})

test('drain finishes only the active conversion, releases waiting RPCs and keeps the queued revision pinned', async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const { call, lib, input, records, file } = await setup(t, () => { started.resolve(); return finish.promise })
  const other = lib.create('Other')
  const document = await lib.importPDF(other.id, file)
  const next = {
    ...input, requestKey: randomUUID(), projectId: other.id,
    sourceDocumentId: document.documentId, expectedRepresentationId: document.id,
  }
  const first = call('reprocess', input)
  await started.promise
  const waiting = assert.rejects(call('reprocess', next), /draining/)
  assert.equal(await call('prepareExit'), true)
  const drain = call('drain')
  await assert.rejects(call('queueSourceReprocess', input), /draining/)
  finish.resolve()
  await Promise.all([drain, waiting])
  assert.equal((await first).revisionNumber, 2)
  assert.equal(records.length, 1)
  assert.equal(lib.sourceByDocument(other.id, document.documentId).id, document.id)
  await call('cancelExit')
  assert.equal((await call('reprocess', next)).revisionNumber, 2)
  assert.equal(records.length, 2)
})


test('an incomplete reread never replaces the published revision and can be retried', async t => {
  const { db, q, lib, root, file } = fixture(t)
  const projectId = lib.create('Recovery').id
  const initial = await lib.importPDF(projectId, file)
  const unread = [2]
  const call = writer(q, new Library(q, root, makeParse(db, undefined, unread)), root)
  const input = {
    projectId, sourceDocumentId: initial.documentId, expectedRepresentationId: initial.id,
    requestKey: randomUUID(), layout: 'single', ocr: true, ocrModel: 'surya',
  }
  await assert.rejects(call('reprocess', input), /source_incomplete/)
  const [failed] = (await call('listSourceIngestions', { projectId })).ingestions
  assert.equal(failed.status, 'failed')
  assert.equal(failed.failure.code, 'source_incomplete')
  assert.match(failed.failure.message, /previous revision/i)
  assert.equal(failed.retryable, true)
  assert.equal(lib.sourceByDocument(projectId, initial.documentId).id, initial.id)
  assert.equal(db.prepare('SELECT count(*) n FROM source_revision').get().n, 1)
  assert.equal(db.prepare('SELECT publishedRevisionId FROM source_reprocessing').get().publishedRevisionId, null)
  unread.pop()
  await call('retrySourceIngestion', { projectId, id: failed.workflowId })
  const recovered = await call('reprocess', input)
  assert.equal(recovered.revisionNumber, 2)
  assert.equal(lib.sourceByDocument(projectId, initial.documentId).id, recovered.id)
})
