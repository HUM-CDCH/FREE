import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import { activeMethod, REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { batchCompareProjectionsResponseSchema } from '../../studio/shared/batchCompare.contract.ts'
import {
  batchExtractionEstimateResponseSchema,
  batchExtractionOpenResponseSchema,
  projectExtractionsResponseSchema,
} from '../../studio/shared/batchExtraction.contract.ts'
import { sourceIngestionListingSchema } from '../../studio/shared/sourceDocumentIngestion.contract.ts'
import { backup, migrate, restore } from '../src/archive.ts'
import { BatchStore, type ExportBatchMemberPin } from '../src/batch.ts'
import { Connections } from '../src/connections.ts'
import { DefinitionStore } from '../src/definition.ts'
import { directory } from '../src/directory.ts'
import { DurableStore } from '../src/durable.ts'
import { Engine } from '../src/engine.ts'
import { IngestionQueue } from '../src/ingestion.ts'
import { render } from '../src/export.ts'
import { Library, type SourceLayout } from '../src/library.ts'
import { fingerprint, Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { Workspace } from '../src/workspace.ts'
import { definition, fixture, restorePreV11Index } from './archive.mts'

function makeValue(
  id: string,
  selectionId: string,
  schemaRevisionId: string,
  titleValue: string | null,
  processing: 'saved' | 'absent' = 'saved',
) {
  return {
    id,
    recordId: 'r-doc',
    fieldId: 'one',
    selectionId,
    schemaRevisionId,
    node: { id: 'one', name: 'title', type: 'string' as const },
    path: ['records', 0, 'title'],
    modelValue: titleValue,
    processing,
    grounding: 'ungrounded' as const,
    lineage: [],
    evidence: [],
  }
}

async function setupWorkspace(
  t: Parameters<Parameters<typeof test>[1]>[0],
  opts?: {
    runJob?: (
      job: Parameters<ConstructorParameters<typeof Engine>[2]>[0],
      q: ReturnType<typeof fixture>['q'],
    ) => Promise<void> | void
    parseHook?: (
      pdfPath: string,
      runDir: string,
      ocr: boolean,
      ocrModel?: string,
      layout?: SourceLayout,
    ) => Promise<void> | void
  },
) {
  const f = fixture(t)
  const parseCalls: Array<{ ocr: boolean; ocrModel?: string; layout?: SourceLayout }> = []
  const lib = new Library(f.q, f.root, async (pdfPath, runDir, ocr, ocrModel, layout) => {
    parseCalls.push({ ocr, ocrModel, layout })
    await opts?.parseHook?.(pdfPath, runDir, ocr, ocrModel, layout)
    return f.parse(pdfPath, runDir, ocr)
  })
  const conns = new Connections(f.q, f.root, async () => ({
    async getPassword() { return null },
    async setPassword() {},
    async deleteCredential() { return false },
  }))
  const reviews = new Reviews(f.q)
  const engine = new Engine(f.q, lib, async (job) => {
    const finished = Promise.resolve().then(() => opts?.runJob?.(job, f.q))
    return { finished, control() {} }
  })
  const ws = new Workspace(
    f.q,
    lib,
    conns,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  const target = await conns.add({ provider: 'codex-cli', model: 'test-model' })
  conns.assign({ extract: target.id })
  const call = <T = any>(method: string, params: Record<string, unknown> = {}) =>
    ws.call(method, params) as Promise<T>
  return { ...f, lib, conns, reviews, engine, ws, target, call, parseCalls }
}

test('new batches reject text reader requests and ignore saved text defaults even on a fresh run', async t => {
  let dispatched = 0
  const ctx = await setupWorkspace(t, { runJob() { dispatched++ } })
  const { id: projectId } = await ctx.call('createProject', { name: 'Method check' })
  const source = await ctx.lib.importPDF(projectId, ctx.file)
  const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition })
  const input = {
    projectId, schemaRevisionId, strategy: 'ARTICLE', target: ctx.target,
    sourceDocumentIds: [source.documentId], expectedSourceRevisionIds: [source.id], trial: true,
  }
  const stale = { models: null, settings: { article: REFERENCE_ARTICLE } }
  for (const force of [false, true]) {
    const expectedCredentialGenerations = { [ctx.target.id]: ctx.conns.credentialGeneration(ctx.target.id) + 1 }
    await assert.rejects(ctx.call('openBatchExtraction', { ...input, force, expectedCredentialGenerations }), /connection_changed/)
    await assert.rejects(ctx.call('openBatchExtraction', { ...input, force, method: stale }), /selection_invalid/)
  }
  assert.equal(ctx.q.db.prepare('SELECT count(*) n FROM batch_extraction').get()?.n, 0)
  assert.equal(dispatched, 0)
  const current = activeMethod(null, {}, 'ARTICLE')
  const result = await ctx.call('openBatchExtraction', { ...input, method: current, startPage: 1 })
  await ctx.engine.idle()
  assert.equal(result.disposition, 'created')
  assert.equal(dispatched, 1)
  ctx.q.db.prepare("INSERT OR REPLACE INTO preference(key,value) VALUES('extractionSettings',?)")
    .run(JSON.stringify(stale.settings))
  const prior = await ctx.call('openBatchExtraction', { ...input, method: current, startPage: 1 })
  assert.equal(prior.disposition, 'replayed')
  const fresh = await ctx.call('openBatchExtraction', { ...input, method: current, startPage: 1, force: true })
  await ctx.engine.idle()
  assert.equal(fresh.disposition, 'created')
  assert.equal(dispatched, 2)
})

test('Catalog calculations are rejected on save and admission but a historical template can be repaired', async t => {
  let dispatched = 0
  const ctx = await setupWorkspace(t, { runJob() { dispatched++ } })
  const { id: projectId } = await ctx.call('createProject', { name: 'Arithmetic' })
  const source = await ctx.lib.importPDF(projectId, ctx.file)
  const catalog = { ...definition, recordScope: 'records' }
  const calculated = {
    ...catalog,
    schemaNodes: [{
      id: 'group', name: 'amounts', type: 'object',
      children: [{ id: 'net', name: 'net', type: 'number', calculation: 'difference', evidencePolicy: 'derived' }],
    }],
  }
  await assert.rejects(ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition: calculated }), /invalid_extraction_method/)
  const { schemaRevisionId, extractionSchemaId } = await ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition: catalog })
  const append = { projectId, extractionSchemaId, baseRevisionId: schemaRevisionId }
  await assert.rejects(ctx.call('appendSchemaRevision', { ...append, definition: calculated }), /invalid_extraction_method/)
  ctx.q.db.prepare('UPDATE schema_revision SET definition=? WHERE id=?').run(JSON.stringify(calculated), schemaRevisionId)
  assert.deepEqual(ctx.lib.schema(schemaRevisionId).definition, calculated)
  for (const mode of ['single', 'sample', 'batch']) {
    await assert.rejects(ctx.call('admit', {
      request: randomUUID(), mode, projectId, sourceIds: [source.id], schemaId: schemaRevisionId, target: ctx.target,
    }), /invalid_extraction_method/)
  }
  await assert.rejects(ctx.call('openBatchExtraction', {
    projectId, schemaRevisionId, strategy: 'CATALOG', target: ctx.target, trial: true,
    sourceDocumentIds: [source.documentId], expectedSourceRevisionIds: [source.id],
  }), /invalid_extraction_method/)
  assert.equal(dispatched, 0)
  const fixed = await ctx.call('appendSchemaRevision', { ...append, definition: catalog })
  assert.deepEqual(ctx.lib.schema(fixed.schemaRevisionId).definition, catalog)
})

for (const reason of ['stale_schema', 'invalid_extraction_method']) {
  test(`reopening an admitted batch bypasses ${reason} only for an exact replay`, async t => {
    let dispatches = 0
    const ctx = await setupWorkspace(t, { runJob() { dispatches++; throw Error('provider_unavailable') } })
    const { id: projectId } = await ctx.call('createProject', { name: 'Historic template' })
    const source = await ctx.lib.importPDF(projectId, ctx.file)
    const catalog = { ...definition, recordScope: 'records' }
    const { extractionSchemaId, schemaRevisionId } = await ctx.call('initializeSchemaRevision', {
      projectId, name: 'Test', definition: catalog,
    })
    const input = {
      projectId, schemaRevisionId, strategy: 'CATALOG', trial: true, sourceDocumentIds: [source.documentId],
      expectedSourceRevisionIds: [source.id], target: ctx.target,
    }
    const first = await ctx.call('openBatchExtraction', input)
    await ctx.engine.idle()
    if (reason === 'stale_schema') {
      await ctx.call('appendSchemaRevision', {
        projectId, extractionSchemaId, baseRevisionId: schemaRevisionId,
        definition: { ...catalog, recordDescription: 'Revised' },
      })
    } else {
      // Simulate a Catalog calculation admitted by a build predating the reader check.
      const legacy = { ...catalog, schemaNodes: [
        { id: 'net', name: 'net', type: 'number', calculation: 'difference', evidencePolicy: 'derived' },
      ] }
      const job = ctx.q.get(first.batchExtraction.members[0].extractionId)
      const inputs = { ...job.inputs, schema: legacy }
      ctx.db.prepare('UPDATE schema_revision SET definition=? WHERE id=?').run(JSON.stringify(legacy), schemaRevisionId)
      ctx.db.prepare('UPDATE selection SET inputs=? WHERE job=? AND ordinal=1').run(JSON.stringify(inputs), job.id)
      ctx.db.prepare('UPDATE job SET fingerprint=? WHERE id=?').run(fingerprint(inputs), job.id)
    }
    const reopened = await ctx.call('openBatchExtraction', input)
    assert.equal(reopened.disposition, 'replayed')
    assert.equal(reopened.batchExtraction.batchExtractionId, first.batchExtraction.batchExtractionId)
    await assert.rejects(ctx.call('openBatchExtraction', { ...input, force: true }), new RegExp(reason))
    await assert.rejects(ctx.call('openBatchExtraction', { ...input, startPage: 2 }), new RegExp(reason))
    await ctx.engine.idle()
    assert.equal(dispatches, 1)
    assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM job').get()?.n, 1)
  })
}

test('completed pilots reopen in either document order and after reprocessing, until an explicit fresh run', async (t) => {
  const dispatches: string[] = []
  const ctx = await setupWorkspace(t, {
    runJob(job, q) {
      dispatches.push(job.inputs.sourceRevisionId)
      q.publish(job, 1, {
        answers: {},
        snapshot: {
          records: [{ title: 'Read' }],
          values: [makeValue('v-title', job.inputs.selectionId, job.inputs.schemaRevisionId, 'Read')],
          coverage: { processingComplete: true },
        },
      }, true)
    },
  })
  const { id: projectId } = await ctx.call('createProject', { name: 'Pilot reuse' })
  const other = join(dirname(ctx.file), 'Other.pdf')
  writeFileSync(other, '%PDF-1.6\\nother\\n%%EOF')
  const a = await ctx.lib.importPDF(projectId, ctx.file)
  const b = await ctx.lib.importPDF(projectId, other)
  const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition })
  const input = {
    projectId, schemaRevisionId, strategy: 'ARTICLE', target: ctx.target,
    sourceDocumentIds: [a.documentId, b.documentId], expectedSourceRevisionIds: [a.id, b.id], trial: true,
  }
  const first = await ctx.call('openBatchExtraction', input)
  await ctx.engine.idle()
  assert.equal(first.disposition, 'created')
  assert.equal(dispatches.length, 2)
  const reversed = await ctx.call('openBatchExtraction', {
    ...input, sourceDocumentIds: [b.documentId, a.documentId], expectedSourceRevisionIds: [b.id, a.id],
  })
  assert.equal(reversed.disposition, 'replayed')
  assert.equal(reversed.batchExtraction.batchExtractionId, first.batchExtraction.batchExtractionId)
  const next = await ctx.call('reprocess', { id: a.id, ocr: true })
  assert.notEqual(next.id, a.id)
  await assert.rejects(ctx.call('openBatchExtraction', input), /stale_source/)
  const current = { ...input, expectedSourceRevisionIds: [next.id, b.id] }
  const prior = await ctx.call('openBatchExtraction', current)
  assert.equal(prior.disposition, 'replayed')
  assert.equal(prior.batchExtraction.batchExtractionId, first.batchExtraction.batchExtractionId)
  assert.equal(prior.batchExtraction.members[0].sourceRepresentationRevisionId, a.id)
  await ctx.engine.idle()
  assert.equal(dispatches.length, 2)
  const fresh = await ctx.call('openBatchExtraction', { ...current, force: true })
  await ctx.engine.idle()
  assert.equal(fresh.disposition, 'created')
  assert.equal(fresh.batchExtraction.members[0].sourceRepresentationRevisionId, next.id)
  assert.equal(dispatches.length, 4)
  const latest = await ctx.call('openBatchExtraction', current)
  assert.equal(latest.disposition, 'replayed')
  assert.equal(latest.batchExtraction.batchExtractionId, fresh.batchExtraction.batchExtractionId)
  assert.equal((await ctx.call('listProjectExtractions', { projectId })).batchExtractions.length, 2)
})

test('editing one Catalog member preserves the newest admission without redispatching either PDF', async t => {
  const dispatched: string[] = []
  const ctx = await setupWorkspace(t, {
    runJob(job, q) {
      dispatched.push(job.inputs.sourceRevisionId)
      q.publish(job, 1, {
        answers: {},
        snapshot: {
          records: [{ title: 'Saved' }],
          values: [makeValue('v', job.inputs.selectionId, job.inputs.schemaRevisionId, 'Saved')],
          coverage: { processingComplete: true },
        },
      }, true)
    },
  })
  const { id: projectId } = await ctx.call('createProject', { name: 'Catalog changes' })
  const other = join(dirname(ctx.file), 'Other.pdf')
  writeFileSync(other, '%PDF-1.6\nother\n%%EOF')
  const a = await ctx.lib.importPDF(projectId, ctx.file)
  const b = await ctx.lib.importPDF(projectId, other)
  const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', {
    projectId, name: 'Catalog', definition: { ...definition, recordScope: 'records' },
  })
  const open = async (ids: string[], force = false) => batchExtractionOpenResponseSchema.parse(
    await ctx.call('openBatchExtraction', {
      projectId, schemaRevisionId, strategy: 'CATALOG', trial: true, sourceDocumentIds: ids, target: ctx.target, force,
    }),
  )
  const docs = [a.documentId, b.documentId]
  const older = await open(docs)
  await ctx.engine.idle()
  const { batchExtraction: newest } = await open(docs, true)
  await ctx.engine.idle()
  assert.notEqual(newest.batchExtractionId, older.batchExtraction.batchExtractionId)
  assert.equal(dispatched.length, 4)
  const id = newest.members[0]!.extractionId
  const staged = await ctx.call('durableSaveSelection', {
    id, expectedVersion: ctx.q.get(id).controlVersion, schemaRevisionId, startPage: 2,
  })
  const pending = await open(docs)
  assert.equal(pending.batchExtraction.batchExtractionId, newest.batchExtractionId)
  assert.ok(!pending.batchExtraction.members.some(member => member.inputsRevised))
  await ctx.call('durableAdoptSelection', { id, expectedVersion: staged.controlVersion, selectionId: staged.selectionId })
  const reopened = await open([b.documentId, a.documentId])
  await ctx.engine.idle()
  assert.equal(reopened.disposition, 'replayed')
  assert.equal(reopened.batchExtraction.batchExtractionId, newest.batchExtractionId)
  assert.deepEqual(reopened.batchExtraction.members.filter(m => m.inputsRevised).map(m => m.extractionId), [id])
  assert.equal(ctx.q.get(id).inputs.startPage, 2)
  assert.equal(ctx.q.get(id).state, 'paused')
  const state = await ctx.call('state', { projectId })
  assert.deepEqual(state.jobs.find((job: { id: string }) => job.id === id)?.completedSchemaRevisionIds, [schemaRevisionId])
  assert.equal(dispatched.length, 4)

  // Reindexing after a deletion must also use the surviving member's original selection.
  await ctx.call('deleteSourceDocument', { projectId, sourceDocumentId: b.documentId })
  const survivor = await open([a.documentId])
  assert.equal(survivor.disposition, 'replayed')
  assert.equal(survivor.batchExtraction.batchExtractionId, newest.batchExtractionId)
  assert.equal(survivor.batchExtraction.members[0]!.inputsRevised, true)
  await ctx.engine.idle()
  assert.equal(dispatched.length, 4)
  const fresh = await open([a.documentId], true)
  await ctx.engine.idle()
  assert.equal(fresh.disposition, 'created')
  assert.ok(!fresh.batchExtraction.members[0]!.inputsRevised)
  assert.deepEqual(dispatched.slice(4), [a.id])
})

for (const version of [10, 11]) {
  test(`v${version} batches shortened before upgrade reopen after migration and restore without a new dispatch`, async t => {
    let dispatches = 0
    const ctx = await setupWorkspace(t, {
      runJob(job, q) {
        dispatches++
        if (job.inputs.sourceRevisionId === b.id) throw Error('provider_unavailable')
        q.publish(job, 1, {
          answers: {},
          snapshot: {
            records: [{ title: 'Saved' }],
            values: [makeValue('v', job.inputs.selectionId, job.inputs.schemaRevisionId, 'Saved')],
            coverage: { processingComplete: true },
          },
        }, true)
      },
    })
    const { id: projectId } = await ctx.call('createProject', { name: 'Previous archive' })
    const other = join(dirname(ctx.file), 'Other.pdf')
    writeFileSync(other, '%PDF-1.6\nother\n%%EOF')
    const a = await ctx.lib.importPDF(projectId, ctx.file)
    const b = await ctx.lib.importPDF(projectId, other)
    const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition })
    const common = { projectId, schemaRevisionId, strategy: 'ARTICLE' as const, target: ctx.target, trial: true }
    if (version === 10) {
      await ctx.call('openBatchExtraction', { ...common, sourceDocumentIds: [a.documentId, b.documentId] })
    } else {
      await ctx.call('admit', {
        projectId, schemaId: schemaRevisionId, sourceIds: [a.id, b.id],
        mode: 'sample', request: randomUUID(), target: ctx.target,
      })
    }
    await ctx.engine.idle()
    const { id, selectionDigest } = ctx.db.prepare('SELECT id, selectionDigest FROM batch_extraction').get()!
    assert.equal(ctx.db.prepare('SELECT state FROM job WHERE source=?').get(a.id)?.state, 'complete')
    const second = ctx.db.prepare('SELECT id FROM job WHERE source=?').get(b.id)!
    ctx.q.command(String(second.id), 'PAUSE')
    // Old releases cascaded the member but left the original two-document digest.
    // Losing the last member leaves no gap in the ordinals.
    const [removed, kept] = version === 10 ? [a, b] : [b, a]
    ctx.lib.deleteSourceDocument(projectId, removed.documentId)
    ctx.db.prepare('UPDATE batch_extraction SET selectionDigest=? WHERE id=?').run(selectionDigest, id)
    if (version === 10) {
      restorePreV11Index(ctx.db)
      ctx.db.exec('PRAGMA user_version=10')
    }
    const copy = join(dirname(ctx.root), 'copy'), out = join(dirname(ctx.root), 'restored')
    backup(ctx.db, ctx.root, copy)
    migrate(ctx.db)
    const input = { ...common, sourceDocumentIds: [kept.documentId] }
    for (let i = 0; i < 2; i++) {
      const result = await ctx.call('openBatchExtraction', input)
      await ctx.engine.idle()
      assert.equal(result.disposition, 'replayed')
      assert.equal(result.batchExtraction.batchExtractionId, id)
    }
    assert.equal(dispatches, 2)
    if (version === 10) assert.equal(ctx.q.get(String(second.id)).state, 'paused')

    restore(copy, out)
    const db = new DatabaseSync(join(out, 'archive.sqlite'))
    try {
      migrate(db)
      const q = new Queue(db)
      const lib = new Library(q, out, ctx.parse)
      const engine = new Engine(q, lib, async () => assert.fail('Unexpected dispatch'))
      const store = new BatchStore(q, lib, new DefinitionStore(q), new DurableStore(q), engine)
      const open = () => store.openBatchExtraction({
        ...input, currentSettings() { throw Error('Unexpected fresh admission') },
      })
      const before = db.prepare('SELECT inputs FROM selection').get()
      if (version === 11) assert.equal(JSON.parse(String(before!.inputs)).cleanRestartAfterVersion, 1)
      assert.equal(open().batchExtraction.batchExtractionId, id)
      assert.deepEqual(db.prepare('SELECT inputs FROM selection').get(), before)
      assert.equal(db.prepare('SELECT selectionDigest FROM batch_extraction').get()?.selectionDigest, selectionDigest)
      db.exec("UPDATE job SET fingerprint='changed'")
      assert.throws(open, /Unexpected fresh admission/)
    } finally { db.close() }
  })
}

test('overlapping pilots create independent jobs, including on an already paused or failed PDF', async t => {
  const ctx = await setupWorkspace(t, { runJob() { throw Error('provider_unavailable') } })
  const { id: projectId } = await ctx.call('createProject', { name: 'Overlap' })
  const source = await ctx.lib.importPDF(projectId, ctx.file)
  const pdf2 = join(dirname(ctx.file), 'Other.pdf')
  writeFileSync(pdf2, '%PDF-1.6\nother\n%%EOF')
  const other = await ctx.lib.importPDF(projectId, pdf2)
  const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition })
  const start = (ids: string[], force = false) => ctx.call('openBatchExtraction', {
    projectId, schemaRevisionId, strategy: 'ARTICLE', trial: true, sourceDocumentIds: ids, force, target: ctx.target,
  }).then(value => batchExtractionOpenResponseSchema.parse(value).batchExtraction)
  const first = await start([source.documentId])
  await ctx.engine.idle()
  const original = first.members[0]!.extractionId
  assert.equal(ctx.q.get(original).state, 'failed')
  const both = await start([source.documentId, other.documentId])
  await ctx.engine.idle()
  assert.equal(both.members.length, 2)
  const shared = both.members.find(m => m.sourceDocumentId === source.documentId)!.extractionId
  assert.notEqual(shared, original)
  ctx.q.command(shared, 'PAUSE')
  assert.equal((await start([other.documentId, source.documentId])).batchExtractionId, both.batchExtractionId)
  const third = await start([source.documentId], true)
  await ctx.engine.idle()
  const last = third.members[0]!.extractionId
  assert.notEqual(last, original)
  ctx.q.command(last, 'STOP')
  assert.equal(ctx.q.get(shared).state, 'paused')
  assert.equal(ctx.q.get(original).state, 'failed')
  assert.equal(ctx.q.get(last).state, 'stopped')
})

test('batch history and replay follow admission order across ties and backwards clock changes in the owning project', async t => {
  const ctx = await setupWorkspace(t, { runJob() { throw Error('provider_unavailable') } })
  const { id: projectId } = await ctx.call('createProject', { name: 'History' })
  const source = await ctx.lib.importPDF(projectId, ctx.file)
  const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition })
  const input = {
    projectId, schemaRevisionId, strategy: 'ARTICLE', trial: true, sourceDocumentIds: [source.documentId], target: ctx.target,
  }
  const created: string[] = []
  for (let index = 0; index < 52; index++) {
    const { batchExtraction } = await ctx.call('openBatchExtraction', { ...input, force: true })
    await ctx.engine.idle()
    created.unshift(batchExtraction.batchExtractionId)
  }
  ctx.q.db.prepare('UPDATE batch_extraction SET createdAt=? WHERE projectId=?').run('2026-01-01T00:00:00.000Z', projectId)
  const ids = (rows: { batchExtractionId: string }[]) => rows.map(row => row.batchExtractionId)
  const stamp = ctx.q.db.prepare('UPDATE batch_extraction SET createdAt=? WHERE id=?')
  stamp.run('2026-01-01T00:10:00.000Z', created[51])
  stamp.run('2025-12-31T23:50:00.000Z', created[0])
  const replay = await ctx.call('openBatchExtraction', input)
  assert.equal(replay.disposition, 'replayed')
  assert.equal(replay.batchExtraction.batchExtractionId, created[0])
  const first = await ctx.call('listProjectExtractions', { projectId })
  assert.deepEqual(ids(first.batchExtractions), created.slice(0, 50))
  const beforeBatchExtractionId = created[49]
  const batchExtractionId = created[51]
  assert.deepEqual(ids(await ctx.call('listProjectExtractions', { projectId, beforeBatchExtractionId })), created.slice(50))
  assert.deepEqual(ids(await ctx.call('listProjectExtractions', { projectId, batchExtractionId })), [batchExtractionId])
  assert.deepEqual(await ctx.call('listProjectExtractions', { projectId, beforeBatchExtractionId: batchExtractionId }), [])
  const other = await ctx.call('createProject', { name: 'Other' })
  assert.deepEqual(await ctx.call('listProjectExtractions', { projectId: other.id, batchExtractionId }), [])
  assert.deepEqual(await ctx.call('listProjectExtractions', { projectId: other.id, beforeBatchExtractionId }), [])
  await assert.rejects(ctx.call('listProjectExtractions', { projectId, beforeBatchExtractionId: 'invalid' }))
})

test('openBatchExtraction enforces trial/selection/consent and single-run limits, replays existing batches, and listProjectExtractions + estimateBatchExtraction match Studio contracts', async (t) => {
  let releaseWorker: (() => void) | undefined
  let workerRunning = false
  let blockWorker = true
  let nextTitle = 'Atlante'
  let duringSecond: unknown

  const ctx = await setupWorkspace(t, {
    runJob: async (job, q) => {
      workerRunning = true
      if (blockWorker) {
        await new Promise<void>(resolve => {
          releaseWorker = resolve
        })
      }
      const isSecond = job.inputs.sourceName === 'Doc2.pdf'
      if (isSecond && !duringSecond) {
        duringSecond = await ctx.call('listProjectExtractions', { projectId: job.inputs.projectId })
      }
      const vals = isSecond
        ? [
            makeValue('v-absent', job.inputs.selectionId, job.inputs.schemaRevisionId, null, 'absent'),
            { ...makeValue('v-retired', job.inputs.selectionId, job.inputs.schemaRevisionId, null, 'absent'),
              lineage: ['earlier-step', 'native-empty-reconciled'] },
          ]
        : [makeValue('v-title', job.inputs.selectionId, job.inputs.schemaRevisionId, nextTitle, 'saved')]
      q.publish(
        job,
        1,
        {
          answers: {},
          workerMs: isSecond ? 24000 : 12000,
          snapshot: {
            records: [{ title: isSecond ? null : nextTitle }],
            values: vals,
            coverage: { processingComplete: true },
          },
        },
        true,
      )
      workerRunning = false
    },
  })

  const proj = await ctx.call<{ id: string }>('createProject', { name: 'Batch Study' })
  const dir = dirname(ctx.file)
  const pdf1 = join(dir, 'Doc1.pdf')
  const pdf2 = join(dir, 'Doc2.pdf')
  const pdf3 = join(dir, 'Doc3.pdf')
  writeFileSync(pdf1, '%PDF-1.6\ndoc1\n%%EOF')
  writeFileSync(pdf2, '%PDF-1.6\ndoc2\n%%EOF')
  writeFileSync(pdf3, '%PDF-1.6\ndoc3\n%%EOF')
  const s1 = await ctx.call<{ id: string; documentId: string; pageCount: number }>('importPDF', {
    projectId: proj.id,
    path: pdf1,
    ocr: false,
  })
  const s2 = await ctx.call<{ id: string; documentId: string; pageCount: number }>('importPDF', {
    projectId: proj.id,
    path: pdf2,
    ocr: false,
  })
  const s3 = await ctx.call<{ id: string; documentId: string; pageCount: number }>('importPDF', {
    projectId: proj.id,
    path: pdf3,
    ocr: false,
  })
  assert.equal(s1.pageCount, 12)
  assert.equal(s2.pageCount, 12)

  const rev = await ctx.call<{ schemaRevisionId: string }>('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Batch Template',
    definition,
  })

  // Estimate reports honest unavailable fallback with exact documentCount and totalPages.
  const est = batchExtractionEstimateResponseSchema.parse(
    await ctx.call('estimateBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      sourceDocumentIds: [s1.documentId, s2.documentId],
      strategy: 'ARTICLE',
    }),
  )
  assert.equal(est.available, false)
  assert.equal(est.estimatedMs, null)
  assert.equal(est.calibrationSource, 'fallback')
  assert.equal(est.documentCount, 2)
  assert.equal(est.totalPages, 24)

  // Validation: 51 docs -> invalid_batch_selection; duplicate -> invalid_batch_selection; missing doc -> invalid_batch_selection
  await assert.rejects(
    ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: Array.from({ length: 51 }, () => randomUUID()),
      target: ctx.target,
    }),
    /invalid_batch_selection/,
  )
  await assert.rejects(
    ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [s1.documentId, s1.documentId],
      target: ctx.target,
    }),
    /invalid_batch_selection/,
  )
  await assert.rejects(
    ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [randomUUID()],
      target: ctx.target,
    }),
    /invalid_batch_selection/,
  )

  // Validation: unapproved template with >5 docs or trial:false -> schema_unapproved
  const extraDocIds: string[] = [s1.documentId, s2.documentId, s3.documentId]
  for (let i = 4; i <= 6; i++) {
    const p = join(dir, `Doc${i}.pdf`)
    writeFileSync(p, `%PDF-1.6\ndoc${i}\n%%EOF`)
    const s = await ctx.call<{ documentId: string }>('importPDF', { projectId: proj.id, path: p, ocr: false })
    extraDocIds.push(s.documentId)
  }
  await assert.rejects(
    ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: extraDocIds,
      target: ctx.target,
    }),
    /schema_unapproved/,
  )
  await assert.rejects(
    ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [s1.documentId],
      trial: false,
      target: ctx.target,
    }),
    /schema_unapproved/,
  )

  // Validation: wrong extract target -> connection_changed
  await assert.rejects(
    ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [s1.documentId],
      target: { ...ctx.target, model: 'different-model' },
    }),
    /connection_changed/,
  )

  // Open a 2-doc trial batch while worker blocks on doc 1!
  const opened = batchExtractionOpenResponseSchema.parse(
    await ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [s1.documentId, s2.documentId],
      target: ctx.target,
    }),
  )
  assert.equal(opened.disposition, 'created')
  assert.equal(opened.batchExtraction.trial, true)
  assert.equal(opened.batchExtraction.members.length, 2)

  // Wait a microtask so worker starts running doc 1
  await new Promise(r => setTimeout(r, 20))
  assert.equal(workerRunning, true)

  // A repeat of the same selection while running reopens the existing work.
  const replayed = batchExtractionOpenResponseSchema.parse(
    await ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [s2.documentId, s1.documentId], // order-independent digest!
      target: ctx.target,
    }),
  )
  assert.equal(replayed.disposition, 'replayed')
  assert.equal(replayed.batchExtraction.batchExtractionId, opened.batchExtraction.batchExtractionId)

  // A single run still waits for the latest job on the same PDF revision.
  await assert.rejects(ctx.call('admit', {
    request: randomUUID(), mode: 'single', projectId: proj.id,
    sourceIds: [s1.id], schemaId: rev.schemaRevisionId, target: ctx.target,
  }), /document_busy/)

  // Release worker and let both members finish!
  blockWorker = false
  releaseWorker?.()
  await ctx.engine.idle()

  const progress = projectExtractionsResponseSchema.parse(duringSecond).batchExtractions[0]!.estimate!
  assert.equal(progress.basis, 'progress')
  assert.ok(progress.remainingMs! > 0 && progress.remainingMs! <= 12000)
  const estimate = (strategy: 'ARTICLE' | 'CATALOG') => ctx.call('estimateBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: rev.schemaRevisionId,
    sourceDocumentIds: [s3.documentId],
    strategy,
  })
  const calibrated = batchExtractionEstimateResponseSchema.parse(await estimate('ARTICLE'))
  assert.equal(calibrated.available, true)
  assert.equal(calibrated.calibrationSource, 'project')
  assert.equal(calibrated.estimatedMs, 18000)
  assert.equal(calibrated.sampleCount, 2)
  assert.deepEqual(calibrated.perDocumentMs, { [s3.documentId]: 18000 })
  assert.equal(calibrated.estimatedQueueWaitMs, null)
  assert.equal(batchExtractionEstimateResponseSchema.parse(await estimate('CATALOG')).available, false)

  // Finalize member 1 so review counts & currentReview are populated.
  const member1Id = opened.batchExtraction.members[0]!.extractionId
  await ctx.call('durableSaveCorrection', {
    id: member1Id,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'APPROVED',
    included: true,
    evidence: [],
  })
  await ctx.call('durableFinalize', { id: member1Id, snapshotVersion: 1, feedbackVersion: 1 })

  const listed = projectExtractionsResponseSchema.parse(
    await ctx.call('listProjectExtractions', { projectId: proj.id }),
  )
  assert.equal(listed.batchExtractions.length, 1)
  const b = listed.batchExtractions[0]!
  assert.equal(b.executionStatus, 'COMPLETED')
  assert.equal(b.members[0]!.reviewable, true)
  assert.equal(b.members[0]!.missingCount, 0)
  assert.ok(b.members[0]!.currentReview)
  assert.equal(b.members[0]!.currentReview!.snapshotVersion, 1)
  assert.equal(b.members[0]!.currentReview!.feedbackVersion, 1)
  assert.equal(b.members[1]!.reviewable, false)
  assert.equal(b.members[1]!.missingCount, 1, 'a retired native placeholder is never a missing reading')
  assert.equal(b.members[1]!.currentReview, null)
  assert.equal(listed.latestExtractions.length, 2)
  assert.equal(listed.reviewedExtractions.length, 1)
  assert.equal(listed.reviewedExtractions[0]!.extractionId, member1Id)
  assert.equal(listed.newestExtractionIds.length, 2)

  // Stabilise template and open a forced second batch (full non-trial batch) -> creates new batch!
  await ctx.call('stabiliseSchemaRevision', { schemaRevisionId: rev.schemaRevisionId })
  nextTitle = 'Atlante II'
  const second = batchExtractionOpenResponseSchema.parse(
    await ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [s1.documentId, s2.documentId],
      force: true,
      target: ctx.target,
    }),
  )
  assert.equal(second.disposition, 'created')
  assert.equal(second.batchExtraction.trial, false)
  assert.notEqual(second.batchExtraction.batchExtractionId, opened.batchExtraction.batchExtractionId)
  await ctx.engine.idle()
})

test('a finalized empty or mixed-revision batch member never counts as a reviewed template', async t => {
  const ctx = await setupWorkspace(t, {
    runJob(job, q) {
      q.publish(job, 1, {
        answers: {},
        snapshot: { records: [{}], values: [], coverage: { processingComplete: true } },
      }, true)
    },
  })
  const { id: projectId } = await ctx.call('createProject', { name: 'Pilot' })
  const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', {
    projectId, name: 'Pilot revision', definition,
  })
  const sourceDocumentIds: string[] = []
  for (const name of ['Mixed', 'Empty']) {
    const path = join(dirname(ctx.file), name + '.pdf')
    writeFileSync(path, '%PDF-1.6\n' + name + '\n%%EOF')
    sourceDocumentIds.push((await ctx.call('importPDF', { projectId, path, ocr: false })).documentId)
  }
  const { batchExtraction } = batchExtractionOpenResponseSchema.parse(await ctx.call('openBatchExtraction', {
    projectId, schemaRevisionId, strategy: 'ARTICLE', sourceDocumentIds, target: ctx.target,
  }))
  await ctx.engine.idle()
  const [mixed, empty] = batchExtraction.members
  const adopt = (revision: string) => {
    const head = ctx.q.get(mixed!.extractionId)
    const selection = ctx.q.stageSelection(head.id, head.controlVersion, {
      ...head.inputs, schemaRevisionId: revision, selectionId: randomUUID(),
    })
    ctx.q.adoptSelection(head.id, selection.controlVersion, selection.selectionId, [])
    ctx.q.resume(head.id)
    return ctx.q.claim()!
  }
  const { schemaRevisionId: otherRevision, extractionSchemaId: otherTemplate } = await ctx.call('initializeSchemaRevision', {
    projectId, name: 'Other revision', definition,
  })
  const other = adopt(otherRevision)
  const note = { ...makeValue('v-note', other.inputs.selectionId, otherRevision, 'Retained'),
    fieldId: 'note', node: { id: 'note', name: 'note', type: 'string' as const }, path: ['records', 0, 'note'] }
  ctx.q.publish(other, 1, {
    answers: {}, snapshot: { records: [{ note: 'Retained' }], values: [note], coverage: { processingComplete: true } },
  }, true)
  const original = adopt(schemaRevisionId)
  const retained = projectExtractionsResponseSchema.parse(await ctx.call('listProjectExtractions', { projectId }))
  assert.equal(retained.batchExtractions[0]!.members[0]!.resultSchemaRevisionId, otherRevision,
    'adoption alone does not change the producer of the latest publication')
  ctx.q.publish(original, 1, {
    answers: {},
    snapshot: {
      records: [{ title: 'Current', note: 'Retained' }],
      values: [makeValue('v-title', original.inputs.selectionId, schemaRevisionId, 'Current'), note],
      coverage: { processingComplete: true },
    },
  }, true)
  for (const valueId of ['v-title', 'v-note']) {
    await ctx.call('durableSaveCorrection', {
      id: mixed!.extractionId, valueId, snapshotVersion: 3, expectedRevision: 0, action: 'APPROVED', evidence: [],
    })
  }
  await ctx.call('durableFinalize', { id: mixed!.extractionId, snapshotVersion: 3, feedbackVersion: 2 })
  await ctx.call('durableFinalize', { id: empty!.extractionId, snapshotVersion: 1, feedbackVersion: 2 })
  const listing = projectExtractionsResponseSchema.parse(await ctx.call('listProjectExtractions', { projectId }))
  assert.deepEqual(listing.batchExtractions[0]!.members.map(member => member.currentReview), [null, null])
  assert.equal(listing.batchExtractions[0]!.members[0]!.resultSchemaRevisionId, schemaRevisionId)
  assert.equal(listing.batchExtractions[0]!.members[0]!.resultReviewed, true)
  assert.equal(listing.reviewedExtractions.length, 2, 'both finalized reviews remain available in project history')

  const partial = adopt(otherRevision)
  ctx.q.publish(partial, 1, {
    answers: {}, snapshot: { records: [{}], values: [], coverage: { processingComplete: false } },
  })
  assert.deepEqual(new Set(directory(ctx.q.db, projectId).completedJobs.get(partial.id)), new Set([schemaRevisionId, otherRevision]))
  const after = projectExtractionsResponseSchema.parse(await ctx.call('listProjectExtractions', { projectId }))
  assert.equal(after.batchExtractions[0]!.members[0]!.resultSchemaRevisionId, otherRevision)
  assert.equal(after.batchExtractions[0]!.members[0]!.resultReviewed, false)
  const covered = after.coveredSourceRevisions!.filter(pair => pair.sourceDocumentId === mixed!.sourceDocumentId)
  assert.deepEqual(new Set(covered.map(pair => pair.schemaRevisionId)), new Set([schemaRevisionId, otherRevision]))
  // The result moved to another template. Membership and Stop still belong to the initial one.
  await ctx.call('selectProjectTemplate', { projectId, extractionSchemaId: otherTemplate })
  const switched = await ctx.call('state', { projectId })
  assert.equal(switched.projects[0].summary.runningBatch, null)
  const member = switched.jobs.find((job: { id: string }) => job.id === partial.id)
  assert.equal(member.extractionSchemaId, otherTemplate)
  assert.deepEqual(member.batchTemplate, { extractionSchemaId: batchExtraction.extractionSchemaId, schemaRevisionId })
  await ctx.call('selectProjectTemplate', { projectId, extractionSchemaId: batchExtraction.extractionSchemaId })
  assert.deepEqual((await ctx.call('state', { projectId })).projects[0].summary.runningBatch,
    { batchId: batchExtraction.batchExtractionId, completedMemberCount: 1, memberCount: 2 })
  ctx.q.finish(partial)
})

test('incomplete Article batches export each cut, including version zero and an empty publication, without invented rows', async t => {
  const ctx = await setupWorkspace(t, {
    runJob(job, q) {
      if (job.inputs.sourceName === 'NoSnapshot.pdf') throw Error('reader_failed')
      const empty = job.inputs.sourceName === 'Empty.pdf'
      const complete = job.inputs.sourceName === 'Complete.pdf'
      const title = complete ? 'Complete' : 'Partial'
      q.publish(job, 1, {
        answers: {},
        snapshot: {
          records: empty ? [] : [{ title }],
          values: empty ? [] : [makeValue('v-title', job.inputs.selectionId, job.inputs.schemaRevisionId, title)],
          coverage: { processingComplete: complete },
        },
      }, complete)
      if (!complete) throw Error('reader_failed')
    },
  })
  const { id: projectId } = await ctx.call<{ id: string }>('createProject', { name: 'Incomplete batch' })
  const { schemaRevisionId } = await ctx.call<{ schemaRevisionId: string }>('initializeSchemaRevision', {
    projectId, name: 'Article template', definition,
  })
  const sourceDocumentIds: string[] = []
  for (const name of ['Complete', 'NoSnapshot', 'Empty', 'Partial']) {
    const path = join(dirname(ctx.file), name + '.pdf')
    writeFileSync(path, '%PDF-1.6\n' + name + '\n%%EOF')
    const source = await ctx.call<{ documentId: string }>('importPDF', { projectId, path, ocr: false })
    sourceDocumentIds.push(source.documentId)
  }
  const { batchExtraction } = batchExtractionOpenResponseSchema.parse(await ctx.call('openBatchExtraction', {
    projectId, schemaRevisionId, strategy: 'ARTICLE', sourceDocumentIds, target: ctx.target,
  }))
  await ctx.engine.idle()
  const { batchExtractionId } = batchExtraction
  const members = batchExtraction.members.map(({ extractionId }) => ({ extractionId }))
  const first = members[0]!
  await ctx.call('durableSaveCorrection', {
    id: first.extractionId, valueId: 'v-title', snapshotVersion: 1, expectedRevision: 0,
    action: 'EDITED', value: 'Corrected', included: true, evidence: [],
  })
  const pinned = [{ ...first, snapshotVersion: 1, feedbackVersion: 0 }, ...members.slice(1)]
  const download = async (format: string, requested: ExportBatchMemberPin[] = members) => Buffer.from(
    await ctx.call<string>('exportBatch', { projectId, batchExtractionId, format, members: requested }), 'base64',
  )
  const parsed = JSON.parse((await download('json', pinned)).toString())
  assert.deepEqual(parsed.documents.map((doc: { sourceDocumentId: string }) => doc.sourceDocumentId), sourceDocumentIds)
  assert.deepEqual(parsed.documents.map((doc: { resultsVersion: number }) => doc.resultsVersion), [1, 0, 1, 1])
  assert.deepEqual(parsed.documents.map((doc: { decisionsVersion: number }) => doc.decisionsVersion), [0, 1, 1, 1])
  assert.deepEqual(parsed.documents.map((doc: { records: unknown[] }) => doc.records), [
    [{ title: 'Complete' }], [], [], [{ title: 'Partial' }],
  ])
  assert.equal(JSON.parse((await download('json')).toString()).documents[0].records[0].title, 'Corrected')
  const rows = (await download('csv', pinned)).toString().split('\r\n')
  assert.equal(rows.length, 3)
  assert.match(rows[1]!, /^Complete\.pdf,.*?,Complete$/)
  assert.match(rows[2]!, /^Partial\.pdf,.*?,Partial$/)
  const book = unzipSync(await download('xlsx', pinned))
  assert.match(strFromU8(book['xl/workbook.xml']!), /Results.+Members.+Evidence/s)
  assert.equal(strFromU8(book['xl/worksheets/sheet1.xml']!).match(/<row\b/g)?.length, 3)
  const memberSheet = strFromU8(book['xl/worksheets/sheet2.xml']!)
  assert.equal(memberSheet.match(/<row\b/g)?.length, 5)
  for (const [address, value] of [['E3', 0], ['H3', 0], ['E4', 1], ['H4', 0], ['H5', 1]] as const) {
    assert.match(memberSheet, new RegExp(`<c [^>]*r="${address}"[^>]*><v>${value}</v>`))
  }
  // An unrelated, duplicate or nonexistent cut must never silently shrink the export.
  await assert.rejects(download('json', [first, { extractionId: randomUUID() }]), /invalid_batch_selection/)
  await assert.rejects(download('csv', [first, first]), /invalid_batch_selection/)
  await assert.rejects(download('xlsx', [{ ...first, snapshotVersion: 2 }]), /invalid_request/)
})

test('compareBatchExtractions produces model + reviewed projections and exportBatch renders CSV, JSON, and XLSX', async (t) => {
  let modelTitle = 'Atlante Originale'
  const ctx = await setupWorkspace(t, {
    runJob: (job, q) => {
      q.publish(
        job,
        1,
        {
          answers: {},
          snapshot: {
            records: [{ title: modelTitle }],
            values: [makeValue('v-title', job.inputs.selectionId, job.inputs.schemaRevisionId, modelTitle, 'saved')],
            coverage: { processingComplete: true },
          },
        },
        true,
      )
    },
  })

  const proj = await ctx.call<{ id: string }>('createProject', { name: 'Compare Project' })
  const s1 = await ctx.call<{ id: string; documentId: string }>('importPDF', {
    projectId: proj.id,
    path: ctx.file,
    ocr: false,
  })
  const rev = await ctx.call<{ schemaRevisionId: string }>('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Compare Template',
    definition,
  })

  const b1 = await ctx.call<any>('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: rev.schemaRevisionId,
    strategy: 'ARTICLE',
    sourceDocumentIds: [s1.documentId],
    target: ctx.target,
  })
  await ctx.engine.idle()

  modelTitle = 'Atlante Nuovo'
  const b2 = await ctx.call<any>('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: rev.schemaRevisionId,
    strategy: 'ARTICLE',
    sourceDocumentIds: [s1.documentId],
    force: true,
    target: ctx.target,
  })
  await ctx.engine.idle()

  // Researcher edits batch 2's value so `model` vs `reviewed` projections visibly diverge!
  const b2JobId = b2.batchExtraction.members[0].extractionId
  await ctx.call('durableSaveCorrection', {
    id: b2JobId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Atlante Corretto',
    included: true,
    evidence: [],
  })

  const compared = batchCompareProjectionsResponseSchema.parse(
    await ctx.call('compareBatchExtractions', {
      projectId: proj.id,
      baselineBatchId: b1.batchExtraction.batchExtractionId,
      targetBatchId: b2.batchExtraction.batchExtractionId,
    }),
  )
  assert.equal(compared.model.stats.sharedDocs, 1)
  assert.equal(compared.model.stats.changedValues, 1)
  assert.equal(compared.model.rows[0]!.cells.one!.baselineSummary, 'Atlante Originale')
  assert.equal(compared.model.rows[0]!.cells.one!.targetSummary, 'Atlante Nuovo')
  assert.equal(compared.reviewed.rows[0]!.cells.one!.targetSummary, 'Atlante Corretto')

  // Aliases leftBatchId / rightBatchId also work identically.
  const aliased = batchCompareProjectionsResponseSchema.parse(
    await ctx.call('compareBatchExtractions', {
      projectId: proj.id,
      leftBatchId: b1.batchExtraction.batchExtractionId,
      rightBatchId: b2.batchExtraction.batchExtractionId,
    }),
  )
  assert.equal(aliased.reviewed.rows[0]!.cells.one!.targetSummary, 'Atlante Corretto')

  // exportBatch renders CSV, JSON, and XLSX (valid ZIP signature).
  const csvBase64 = await ctx.call<string>('exportBatch', {
    projectId: proj.id,
    batchExtractionId: b2.batchExtraction.batchExtractionId,
    format: 'csv',
  })
  const csvText = Buffer.from(csvBase64, 'base64').toString('utf8')
  assert.ok(csvText.includes('Atlante Corretto'))

  const jsonBase64 = await ctx.call<string>('exportBatch', {
    projectId: proj.id,
    batchExtractionId: b2.batchExtraction.batchExtractionId,
    format: 'json',
  })
  const jsonDoc = JSON.parse(Buffer.from(jsonBase64, 'base64').toString('utf8'))
  assert.equal(jsonDoc.documents.length, 1)
  assert.equal(jsonDoc.documents[0].records[0].title, 'Atlante Corretto')

  const xlsxBase64 = await ctx.call<string>('exportBatch', {
    projectId: proj.id,
    batchExtractionId: b2.batchExtraction.batchExtractionId,
    format: 'xlsx',
  })
  const xlsxBytes = Buffer.from(xlsxBase64, 'base64')
  assert.equal(xlsxBytes[0], 0x50) // 'P'
  assert.equal(xlsxBytes[1], 0x4b) // 'K'
})

test('confirmed deletion stops only this PDF across batches and waits for its worker to exit', async t => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let runs = 0
  const ctx = await setupWorkspace(t, { async runJob() {
    runs++
    if (runs === 1) {
      started.resolve()
      await first.promise
    } else await second.promise
  } })
  t.after(() => { first.resolve(); second.resolve() })
  const { id: projectId } = await ctx.call('createProject', { name: 'Deletion' })
  const source = await ctx.lib.importPDF(projectId, ctx.file)
  const pdf2 = join(dirname(ctx.file), 'Other.pdf')
  writeFileSync(pdf2, '%PDF-1.6\nother\n%%EOF')
  const other = await ctx.lib.importPDF(projectId, pdf2)
  const { schemaRevisionId } = await ctx.call('initializeSchemaRevision', { projectId, name: 'Test', definition })
  const start = (sourceDocumentIds: string[]) => ctx.call('openBatchExtraction', {
    projectId, schemaRevisionId, strategy: 'ARTICLE', trial: true, sourceDocumentIds, target: ctx.target,
  }).then(value => batchExtractionOpenResponseSchema.parse(value).batchExtraction)
  const pilot = await start([source.documentId])
  await started.promise
  const batch = await start([source.documentId, other.documentId])
  const active = pilot.members[0]!.extractionId
  const scope = { projectId, sourceDocumentId: source.documentId, stopExtractions: true }
  await assert.rejects(ctx.call('deleteSourceDocument', { ...scope, projectId: randomUUID() }))
  assert.equal(ctx.q.get(active).intent, 'RUN')
  const pending = ctx.call('deleteSourceDocument', scope)
  assert.equal(ctx.q.get(active).intent, 'STOP')
  assert.equal(ctx.q.get(batch.members.find(m => m.sourceDocumentId === source.documentId)!.extractionId).state, 'stopped')
  assert.ok(ctx.lib.source(source.id))
  await assert.rejects(ctx.call('deleteSourceDocument', scope), /document_busy/)
  await assert.rejects(ctx.call('openBatchExtraction', {
    projectId, schemaRevisionId, strategy: 'ARTICLE', trial: true, sourceDocumentIds: [other.documentId, source.documentId],
    target: ctx.target, force: true,
  }), /document_busy/)
  assert.throws(() => ctx.q.resume(active), /document_busy/)
  assert.throws(() => ctx.q.durableCommand(active, {
    id: randomUUID(), expectedVersion: ctx.q.get(active).controlVersion, action: 'resume',
  }), /document_busy|terminal_extraction/)
  first.resolve()
  await pending
  assert.throws(() => ctx.q.get(active), /Unknown extraction/)
  assert.equal(ctx.lib.source(other.id).documentId, other.documentId)
  assert.equal(ctx.q.get(batch.members.find(m => m.sourceDocumentId === other.documentId)!.extractionId).intent, 'RUN')
  // Reopening the remaining selection while its worker is busy must not bill it twice.
  assert.equal((await start([other.documentId])).batchExtractionId, batch.batchExtractionId)
  second.resolve()
  await ctx.engine.idle()
  assert.equal(runs, 2)
  assert.equal((await start([other.documentId])).batchExtractionId, batch.batchExtractionId)
  const remaining = await ctx.call('listProjectExtractions', { projectId })
  assert.equal(remaining.batchExtractions.length, 1)
  assert.deepEqual(remaining.batchExtractions[0].members.map(m => m.sourceDocumentId), [other.documentId])
})

test('project pins persist in SQLite and directory, sourcePdfInfo verifies archive path, and deleteSourceDocument respects busy guards and shared PDF GC', async (t) => {
  let releaseWorker: (() => void) | undefined
  let blockWorker = true
  const ctx = await setupWorkspace(t, {
    runJob: async (job, q) => {
      if (blockWorker) {
        await new Promise<void>(resolve => {
          releaseWorker = resolve
        })
      }
      q.publish(
        job,
        1,
        {
          answers: {},
          snapshot: { records: [{ title: 'Done' }], values: [], coverage: { processingComplete: true } },
        },
        true,
      )
    },
  })

  const p1 = await ctx.call<{ id: string; createdAt: string }>('createProject', { name: 'Alpha' })
  const p2 = await ctx.call<{ id: string; createdAt: string }>('createProject', { name: 'Beta' })
  assert.match(p1.createdAt, /^\d{4}-\d{2}-\d{2}T.*Z$/)

  // Project pins
  assert.deepEqual((await ctx.call<any>('listProjectPins')).projectIds, [])
  const pinned1 = await ctx.call<any>('toggleProjectPin', { projectId: p2.id })
  assert.equal(pinned1.pinned, true)
  assert.deepEqual(pinned1.projectIds, [p2.id])
  const stPinned = await ctx.call<any>('state')
  const stP2 = stPinned.projects.find((p: any) => p.id === p2.id)
  const stP1 = stPinned.projects.find((p: any) => p.id === p1.id)
  assert.equal(stP2.pinned, true)
  assert.ok(stP2.pinnedAt)
  assert.equal(stP1.pinned, false)
  assert.equal(stP1.pinnedAt, null)
  const unpinned = await ctx.call<any>('toggleProjectPin', { projectId: p2.id, pinned: false })
  assert.equal(unpinned.pinned, false)
  assert.deepEqual(unpinned.projectIds, [])

  // Import same PDF into both projects -> shared content-addressed blob!
  const s1 = await ctx.call<any>('importPDF', { projectId: p1.id, path: ctx.file, ocr: false })
  const s2 = await ctx.call<any>('importPDF', { projectId: p2.id, path: ctx.file, ocr: false })
  const sharedPdfPath = join(ctx.root, 'pdfs', s1.sha256 + '.pdf')
  assert.equal(existsSync(sharedPdfPath), true)

  // sourcePdfInfo verifies archive path and rejects cross-project lookup
  const pdfInfo = await ctx.call<{ path: string; name: string }>('sourcePdfInfo', {
    projectId: p1.id,
    sourceDocumentId: s1.documentId,
  })
  assert.equal(pdfInfo.path, sharedPdfPath)
  assert.equal(pdfInfo.name, s1.name)
  await assert.rejects(
    ctx.call('sourcePdfInfo', { projectId: p2.id, sourceDocumentId: s1.documentId }),
    /invalid_source/,
  )

  // Start a batch on p1's doc -> deleteSourceDocument MUST refuse document_busy while running!
  const rev = await ctx.call<{ schemaRevisionId: string }>('initializeSchemaRevision', {
    projectId: p1.id,
    definition,
  })
  await ctx.call('openBatchExtraction', {
    projectId: p1.id,
    schemaRevisionId: rev.schemaRevisionId,
    strategy: 'ARTICLE',
    sourceDocumentIds: [s1.documentId],
    target: ctx.target,
  })
  await new Promise(r => setTimeout(r, 20))
  await assert.rejects(
    ctx.call('deleteSourceDocument', { projectId: p1.id, sourceDocumentId: s1.documentId }),
    /document_busy/,
  )

  // Finish extraction -> deleteSourceDocument removes job, document, orphan batch, and runDir,
  // while keeping sharedPdfPath because p2 still references it!
  blockWorker = false
  releaseWorker?.()
  await ctx.engine.idle()
  await ctx.call('deleteSourceDocument', { projectId: p1.id, sourceDocumentId: s1.documentId })
  assert.equal((await ctx.call<any>('state', { projectId: p1.id })).sources.length, 0)
  assert.equal((await ctx.call<any>('listProjectExtractions', { projectId: p1.id })).batchExtractions.length, 0)
  assert.equal(existsSync(join(ctx.root, 'runs', s1.id)), false)
  assert.equal(existsSync(sharedPdfPath), true, 'PDF blob referenced by p2 MUST survive deleting p1 doc')

  // Deleting p2's doc collects the now-unreferenced PDF blob too!
  await ctx.call('deleteSourceDocument', { projectId: p2.id, sourceDocumentId: s2.documentId })
  assert.equal(existsSync(sharedPdfPath), false, 'unreferenced PDF blob MUST be garbage-collected')
})

test('successful upload reconciles failed copies by content and project, including after an archive restart', async t => {
  const { root, file, q, parse } = fixture(t)
  const lib = new Library(q, root, async (path, run, ocr, model) => {
    if (model === 'surya') throw Error('ocr_missing')
    return parse(path, run, ocr)
  })
  const queue = new IngestionQueue(q, lib)
  const first = lib.create('First').id, second = lib.create('Second').id
  const upload = async (projectId: string, path: string, model: 'surya' | 'granite_docling_v2_2b' = 'surya') => {
    const { workflowIds } = await queue.queue(projectId, [{ path, layout: 'spread' }], true, model)
    await queue.idle()
    return workflowIds[0]!
  }
  const failed = await upload(first, file)
  const another = await upload(first, file)
  const otherProject = await upload(second, file)
  const renamed = join(dirname(file), 'renamed.pdf')
  writeFileSync(renamed, '%PDF-1.6\nchanged\n%%EOF')
  const different = await upload(first, renamed)
  // Reuse a name for different bytes, then change the name of the original upload.
  copyFileSync(file, renamed)
  const success = await upload(first, renamed, 'granite_docling_v2_2b')
  const listing = queue.list(first, [failed, another])
  assert.deepEqual(listing.absent, [failed, another])
  assert.equal(listing.ingestions.find(row => row.workflowId === success)?.status, 'succeeded')
  for (const id of [failed, another]) {
    assert.equal(existsSync(lib.stagedIngestionPath(id)), false)
    await assert.rejects(queue.retry(first, id), /unknown_ingestion/)
  }
  assert.equal(existsSync(lib.stagedIngestionPath(different)), true)
  assert.equal(existsSync(lib.stagedIngestionPath(otherProject)), true)
  // Recreate a pre-upgrade orphan. A more recent failure must remain actionable.
  const legacyFailure = (updatedAt: string) => {
    const id = randomUUID()
    const { sha256 } = lib.stageIngestionPdf(first, id, file)
    lib.finishStagingIngestion(id)
    q.db.prepare(`INSERT INTO source_ingestion(id,projectId,name,sourcePath,sha256,status,createdAt,updatedAt)
      VALUES(?,?,'legacy.pdf','',?,'failed',?,?)`).run(id, first, sha256, updatedAt, updatedAt)
    return id
  }
  const old = legacyFailure('2000-01-01T00:00:00.000Z')
  const recent = legacyFailure('2099-01-01T00:00:00.000Z')
  assert.equal(queue.recover(), 0)
  assert.equal(existsSync(lib.stagedIngestionPath(old)), false)
  assert.equal(existsSync(lib.stagedIngestionPath(recent)), true)
  assert.deepEqual(queue.list(first, [old]).absent, [old])
  queue.dismiss(first, recent)
  const document = lib.sources(first)[0]!
  lib.deleteSourceDocument(first, document.documentId)
  assert.deepEqual(queue.list(first).ingestions.map(row => row.workflowId), [different])
  assert.deepEqual(queue.list(second).ingestions.map(row => row.workflowId), [otherProject])
  assert.equal(existsSync(lib.stagedIngestionPath(otherProject)), true)
  // The retained failure remains reachable, even after 200 newer admissions.
  const insert = q.db.prepare(`INSERT INTO source_ingestion(id,projectId,name,sourcePath,status,createdAt,updatedAt)
    VALUES(?,?,'done.pdf','','succeeded','2099-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z')`)
  q.write(() => { for (let i = 0; i < 201; i++) insert.run(randomUUID(), first) })
  assert.ok(queue.list(first).ingestions.some(row => row.workflowId === different))
  queue.dismiss(first, different)
  assert.equal(existsSync(lib.stagedIngestionPath(different)), false)
})

test('upload retry keeps the original bytes with saved or explicitly selected OCR and layout, never overriding a reread', async t => {
  const ctx = await setupWorkspace(t, {
    parseHook(_pdf, _run, _ocr, model) {
      if (model === 'surya') throw Error('ocr_missing')
    },
  })
  const projectId = ctx.lib.create('Settings').id
  const wait = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!(await ctx.call('state', { projectId })).active) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('upload did not settle')
  }
  const { workflowIds: [id] } = await ctx.call('queueSourceIngestions', {
    projectId, files: [{ path: ctx.file, layout: 'spread' }], ocr: true, ocrModel: 'surya',
  })
  await wait()
  const sha = ctx.db.prepare('SELECT sha256 FROM source_ingestion WHERE id=?').get(id)!.sha256
  const [failed] = (await ctx.call('listSourceIngestions', { projectId })).ingestions
  assert.equal(failed.retryWithSettings, true)
  writeFileSync(ctx.file, '%PDF-1.6\nreplaced externally\n%%EOF')
  await ctx.call('retrySourceIngestion', { projectId, id })
  await wait()
  const settings = { ocr: false, ocrModel: 'granite_docling_v2_2b', layout: 'single' }
  await assert.rejects(ctx.call('retrySourceIngestion', { projectId: ctx.lib.create('Other').id, id, settings }), /unknown_ingestion/)
  await ctx.call('retrySourceIngestion', { projectId, id, settings })
  await wait()
  const original = { ocr: true, ocrModel: 'surya', layout: 'spread' }
  assert.deepEqual(ctx.parseCalls, [original, original, settings])
  const [source] = ctx.lib.sources(projectId)
  assert.equal(source!.sha256, sha)
  assert.equal(existsSync(ctx.lib.stagedIngestionPath(id)), false)
  const reprocess = {
    projectId, sourceDocumentId: source!.documentId, expectedRepresentationId: source!.id,
    requestKey: randomUUID(), ...original,
  }
  await assert.rejects(ctx.call('reprocess', reprocess), /ocr_missing/)
  const reread = (await ctx.call('listSourceIngestions', { projectId })).ingestions.find(row => row.status === 'failed')
  assert.equal(reread.retryable, true)
  assert.equal(reread.retryWithSettings, undefined)
  await assert.rejects(ctx.call('retrySourceIngestion', { projectId, id: reread.workflowId, settings }), /invalid_request/)
  await ctx.call('queueSourceIngestions', { projectId, files: [{ path: source!.pdf }], ocr: false })
  await wait()
  const listing = await ctx.call('listSourceIngestions', { projectId })
  assert.ok(listing.ingestions.some(row => row.workflowId === reread.workflowId && row.retryable))
  assert.equal(ctx.lib.sourceByDocument(projectId, source!.documentId).id, source!.id)
})

test('only new PDF names are limited to 180 Unicode characters, including the extension', async t => {
  const ctx = await setupWorkspace(t)
  const projectId = ctx.lib.create('Names').id
  const path = (size: number) => join(dirname(ctx.file), '📄' + 'x'.repeat(size - 5) + '.pdf')
  writeFileSync(path(180), '%PDF-1.6\nallowed\n%%EOF')
  const submit = (size: number) => ctx.call('importPDF', { projectId, path: path(size), ocr: false })
  await submit(180)
  await assert.rejects(submit(181), /filename_too_long/)
  assert.equal(ctx.lib.sources(projectId).length, 1)
})

test('IngestionQueue processes multi-file PDFs sequentially with layout threading, retries failures, dismisses settled rows, rejects secrets, and recovers after crash', async (t) => {
  let failOnce = false
  const ctx = await setupWorkspace(t, {
    parseHook: async () => {
      if (failOnce) {
        failOnce = false
        throw Error('conversion_failed')
      }
    },
  })

  // Register a session API key to verify secret screening in filenames/paths
  await ctx.conns.add({
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: 'sk-ingestion-secret-9876543210',
  })

  const proj = await ctx.call<{ id: string }>('createProject', { name: 'Ingestion Project' })
  const dir = dirname(ctx.file)
  const pdfA = join(dir, 'SpreadBook.pdf')
  const pdfB = join(dir, 'SinglePaper.pdf')
  const secretPdf = join(dir, 'leak-sk-ingestion-secret-9876543210.pdf')
  writeFileSync(pdfA, '%PDF-1.6\nspread book bytes\n%%EOF')
  writeFileSync(pdfB, '%PDF-1.6\nsingle paper bytes\n%%EOF')
  writeFileSync(secretPdf, '%PDF-1.6\nsecret\n%%EOF')

  // Secret in filename MUST be rejected BEFORE SQLite insert!
  await assert.rejects(
    ctx.call('queueSourceIngestions', {
      projectId: proj.id,
      ocr: false,
      files: [{ path: secretPdf, layout: 'single' }],
    }),
    /secret_in_message/,
  )
  assert.equal(Number(ctx.db.prepare('SELECT count(*) AS n FROM source_ingestion').get()?.n), 0)

  // Queue two files: first fails once, second succeeds; thread layout='spread' and layout='pages'->'single'
  failOnce = true
  const queued = await ctx.call<{ ingestions: any[]; workflowIds: string[] }>('queueSourceIngestions', {
    projectId: proj.id,
    ocr: true,
    ocrModel: 'surya',
    files: [
      { path: pdfA, layout: 'spreads' },
      { path: pdfB, layout: 'pages' },
    ],
  })
  assert.equal(queued.workflowIds.length, 2)

  // Poll until queue finishes processing both items
  for (let i = 0; i < 60; i++) {
    const st = await ctx.call<any>('state', { projectId: proj.id })
    if (!st.active) break
    await new Promise(r => setTimeout(r, 25))
  }

  assert.deepEqual(ctx.parseCalls, [
    { ocr: true, ocrModel: 'surya', layout: 'spread' },
    { ocr: true, ocrModel: 'surya', layout: 'single' },
  ])

  const missingId = randomUUID()
  const listed = sourceIngestionListingSchema.parse(
    await ctx.call('listSourceIngestions', {
      projectId: proj.id,
      workflowIds: [...queued.workflowIds, missingId],
    }),
  )
  assert.deepEqual(listed.absent, [missingId])
  const failedItem = listed.ingestions.find(i => i.workflowId === queued.workflowIds[0])!
  const okItem = listed.ingestions.find(i => i.workflowId === queued.workflowIds[1])!
  assert.equal(failedItem.status, 'failed')
  assert.equal(failedItem.retryable, true)
  assert.equal(okItem.status, 'succeeded')
  // Succeeded row cleared sourcePath from SQLite immediately!
  const okRow = ctx.db.prepare('SELECT sourcePath FROM source_ingestion WHERE id=?').get(okItem.workflowId) as {
    sourcePath: string
  }
  assert.equal(okRow.sourcePath, '')

  // Retry failed item -> succeeds!
  const retried = await ctx.call<{ kind: string; workflowId: string }>('retrySourceIngestion', {
    projectId: proj.id,
    workflowId: failedItem.workflowId,
  })
  assert.deepEqual(retried, { kind: 'admitted', workflowId: failedItem.workflowId })
  for (let i = 0; i < 60; i++) {
    const st = await ctx.call<any>('state', { projectId: proj.id })
    if (!st.active) break
    await new Promise(r => setTimeout(r, 25))
  }
  const listedAfterRetry = sourceIngestionListingSchema.parse(
    await ctx.call('listSourceIngestions', { projectId: proj.id }),
  )
  const recoveredItem = listedAfterRetry.ingestions.find(i => i.workflowId === failedItem.workflowId)!
  assert.equal(recoveredItem.status, 'succeeded')

  // Dismiss settled item
  await ctx.call('dismissSourceIngestion', { projectId: proj.id, id: recoveredItem.workflowId })
  const listedAfterDismiss = sourceIngestionListingSchema.parse(
    await ctx.call('listSourceIngestions', { projectId: proj.id, workflowIds: [recoveredItem.workflowId] }),
  )
  assert.deepEqual(listedAfterDismiss.absent, [recoveredItem.workflowId])

  // Crash recovery: simulate lingering 'parsing' row with staged PDF across Workspace restart
  const crashedId = randomUUID()
  const stagedCrash = ctx.lib.stageIngestionPdf(proj.id, crashedId, pdfA)
  const now = new Date().toISOString()
  ctx.db
    .prepare(
      `INSERT INTO source_ingestion(id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt)
       VALUES(?,?,?,'',?,'single',0,NULL,'parsing',NULL,NULL,NULL,?,?)`,
    )
    .run(crashedId, proj.id, 'SpreadBook.pdf', stagedCrash.sha256, now, now)
  ctx.lib.finishStagingIngestion(crashedId)

  const restarted = new Workspace(
    ctx.q,
    ctx.lib,
    ctx.conns,
    ctx.engine,
    ctx.reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  const recoveredListing = sourceIngestionListingSchema.parse(
    await restarted.call('listSourceIngestions', { projectId: proj.id }),
  )
  const crashedItem = recoveredListing.ingestions.find(i => i.workflowId === crashedId)!
  assert.equal(crashedItem.status, 'failed')
  assert.equal(crashedItem.failure.code, 'interrupted')
  assert.equal(crashedItem.retryable, true)
})

test('P3 R1 #4: deleting PDF B after finalizing PDF A at project revision 2 preserves A review read, export, and monotonic next revision', async (t) => {
  const ctx = await setupWorkspace(t, {
    runJob: (job, q) => {
      const label = job.inputs.sourceName === 'DocA.pdf' ? 'Title A' : 'Title B'
      q.publish(
        job,
        1,
        {
          answers: {},
          snapshot: {
            records: [{ title: label }],
            values: [makeValue('v-title', job.inputs.selectionId, job.inputs.schemaRevisionId, label, 'saved')],
            coverage: { processingComplete: true },
          },
        },
        true,
      )
    },
  })

  const proj = await ctx.call<{ id: string }>('createProject', { name: 'Delete Monotonicity' })
  const dir = dirname(ctx.file)
  const pdfA = join(dir, 'DocA.pdf')
  const pdfB = join(dir, 'DocB.pdf')
  writeFileSync(pdfA, '%PDF-1.6\ndocA\n%%EOF')
  writeFileSync(pdfB, '%PDF-1.6\ndocB\n%%EOF')
  const sA = await ctx.call<any>('importPDF', { projectId: proj.id, path: pdfA, ocr: false })
  const sB = await ctx.call<any>('importPDF', { projectId: proj.id, path: pdfB, ocr: false })
  const rev = await ctx.call<any>('initializeSchemaRevision', { projectId: proj.id, definition })

  const opened = await ctx.call<any>('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: rev.schemaRevisionId,
    strategy: 'ARTICLE',
    sourceDocumentIds: [sA.documentId, sB.documentId],
    target: ctx.target,
  })
  await ctx.engine.idle()
  const [mA, mB] = opened.batchExtraction.members

  // 1. Correct A at project decision version 1
  await ctx.call('durableSaveCorrection', {
    id: mA.extractionId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Title A Edited',
    included: true,
    evidence: [],
  })
  // 2. Correct B at project decision version 2
  await ctx.call('durableSaveCorrection', {
    id: mB.extractionId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'APPROVED',
    included: true,
    evidence: [],
  })
  // 3. Finalize A at project decision version 2
  await ctx.call('durableFinalize', { id: mA.extractionId, snapshotVersion: 1, feedbackVersion: 2 })
  // 4. Delete B -> B's correction (revision 2) cascades, leaving max(correction.revision) = 1!
  await ctx.call('deleteSourceDocument', { projectId: proj.id, sourceDocumentId: sB.documentId })

  // A's finalized v2 MUST remain readable via BOTH durablePage and legacy review, AND exportable!
  const pageA = await ctx.call<any>('durablePage', {
    id: mA.extractionId,
    snapshotVersion: 1,
    feedbackVersion: 2,
  })
  assert.equal(pageA.feedbackVersion, 2)
  assert.equal(pageA.finalization?.feedbackVersion, 2)
  const legacyA = await ctx.call<any>('review', { id: mA.extractionId, version: 1, revision: 2 })
  assert.equal(legacyA.revision, 2)
  assert.equal(legacyA.finalized, true)
  const exported = await ctx.call<string>('export', {
    id: mA.extractionId,
    snapshotVersion: 1,
    feedbackVersion: 2,
    format: 'json',
  })
  assert.ok(Buffer.from(exported, 'base64').toString('utf8').includes('Title A Edited'))

  // Next correction on A MUST receive monotonic project revision 3 (never colliding with 2)!
  const afterEdit = await ctx.call<any>('durableSaveCorrection', {
    id: mA.extractionId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 1,
    action: 'EDITED',
    value: 'Title A V3',
    included: true,
    evidence: [],
  })
  assert.equal(afterEdit.feedbackVersion, 3)
})

test('P3 R1 #7 & #14: IngestionQueue stages immutable PDF bytes (immune to external file mutation) and survives background SQLite errors without unhandledRejection', async (t) => {
  const holdFirst = Promise.withResolvers<void>()
  let firstStarted = false
  let parseCount = 0
  const ctx = await setupWorkspace(t, {
    parseHook: async () => {
      parseCount++
      if (parseCount === 1) {
        firstStarted = true
        await holdFirst.promise
      }
    },
  })

  const proj = await ctx.call<{ id: string }>('createProject', { name: 'Immutable Staging' })
  const dir = dirname(ctx.file)
  const slowPdf = join(dir, 'Slow1.pdf')
  const secondPdf = join(dir, 'Second2.pdf')
  const badPdf = join(dir, 'Corrupt3.pdf')
  const originalBytes = '%PDF-1.6\nORIGINAL-IMMUTABLE-CONTENT\n%%EOF'
  const mutatedBytes = '%PDF-1.6\nMUTATED-EXTERNAL-CONTENT\n%%EOF'
  writeFileSync(slowPdf, '%PDF-1.6\nslow1\n%%EOF')
  writeFileSync(secondPdf, originalBytes)
  writeFileSync(badPdf, 'not-a-pdf-header')

  const queued = await ctx.call<{ ingestions: any[]; workflowIds: string[] }>('queueSourceIngestions', {
    projectId: proj.id,
    ocr: false,
    files: [
      { path: slowPdf, layout: 'single' },
      { path: secondPdf, layout: 'single' },
      { path: badPdf, layout: 'single' },
    ],
  })
  const badRow = queued.ingestions.find((i: any) => i.name === 'Corrupt3.pdf')
  assert.equal(badRow?.status, 'failed')
  assert.equal(Boolean(badRow?.retryable), false)
  assert.equal(badRow?.failure?.code, 'invalid_pdf')
  for (let i = 0; i < 40 && !firstStarted; i++) await new Promise(r => setTimeout(r, 10))

  // Verify external host path is NEVER written into SQLite, and staged copy exists inside profile/ingestions/
  const row2 = ctx.db
    .prepare('SELECT sourcePath, sha256 FROM source_ingestion WHERE id=?')
    .get(queued.workflowIds[1]!) as { sourcePath: string; sha256: string }
  assert.equal(row2.sourcePath, '', 'external host path MUST NEVER be stored in SQLite (#7)')
  assert.match(row2.sha256, /^[a-f0-9]{64}$/)
  const stagedPath2 = ctx.lib.stagedIngestionPath(queued.workflowIds[1]!)
  assert.equal(existsSync(stagedPath2), true)

  // Replace external file on disk BEFORE the background worker reaches file #2!
  writeFileSync(secondPdf, mutatedBytes)
  holdFirst.resolve()
  for (let i = 0; i < 80; i++) {
    const st = await ctx.call<any>('state', { projectId: proj.id })
    if (!st.active) break
    await new Promise(r => setTimeout(r, 25))
  }

  // Imported document #2 MUST have the original SHA-256 (not mutatedBytes!), and staged file MUST be cleaned up!
  const sources = (await ctx.call<any>('state', { projectId: proj.id })).sources
  const doc2 = sources.find((s: any) => s.name === 'Second2.pdf')
  assert.ok(doc2)
  assert.equal(doc2.sha256, row2.sha256, 'worker MUST ingest originally staged PDF bytes, ignoring external replacement (#7)')
  assert.equal(existsSync(stagedPath2), false, 'staged ingestion file MUST be removed once import succeeds (#7)')

  // #14: Background SQLite error during pump claim MUST NOT emit an unhandledRejection!
  let unhandled: unknown = null
  const onUnhandled = (reason: unknown) => { unhandled = reason }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const failPdf = join(dir, 'DiskFull.pdf')
  writeFileSync(failPdf, '%PDF-1.6\ndiskfull\n%%EOF')
  const failId = randomUUID()
  const stagedFail = ctx.lib.stageIngestionPdf(proj.id, failId, failPdf)
  const now = new Date().toISOString()
  // Insert a failed row, lock DB pages to simulate disk full, then trigger retry -> pump claim fails gracefully!
  ctx.db
    .prepare(
      `INSERT INTO source_ingestion(id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt)
       VALUES(?,?,?,'',?,'single',0,NULL,'failed',NULL,'conversion_failed','err',?,?)`,
    )
    .run(failId, proj.id, 'DiskFull.pdf', stagedFail.sha256, now, now)
  ctx.lib.finishStagingIngestion(failId)
  // Trigger a queued row and make SQLite read-only / trigger write error right before the async pump ticks!
  const retried = await ctx.call<any>('retrySourceIngestion', { projectId: proj.id, id: failId })
  assert.equal(retried.kind, 'admitted')
  ctx.db.exec('PRAGMA query_only=ON')
  await new Promise(r => setTimeout(r, 50))
  ctx.db.exec('PRAGMA query_only=OFF')
  assert.equal(unhandled, null, 'background IngestionQueue SQLite error MUST NOT cause unhandledRejection (#14)')
})

test('P3 R1 #10 & #15: listProjectExtractions retains per-template reviewedExtractions and exportBatch JSON preserves valid empty Catalog results', async (t) => {
  const catalogDefA = {
    recordScope: 'records' as const,
    recordDescription: 'Catalog A',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' as const }],
  }
  const catalogDefB = {
    recordScope: 'records' as const,
    recordDescription: 'Catalog B',
    schemaNodes: [{ id: 'f-name', name: 'name', type: 'string' as const }],
  }
  const ctx = await setupWorkspace(t, {
    runJob: (job, q) => {
      const isEmpty = job.inputs.sourceName === 'EmptyCat.pdf'
      const fieldNode = (job.inputs.schema as any).schemaNodes[0]
      const values = isEmpty
        ? []
        : [
            {
              id: `v-${fieldNode.id}`,
              recordId: 'r-0',
              fieldId: fieldNode.id,
              selectionId: job.inputs.selectionId,
              schemaRevisionId: job.inputs.schemaRevisionId,
              node: fieldNode,
              path: ['records', 0, fieldNode.name],
              modelValue: `Val-${fieldNode.name}`,
              processing: 'saved' as const,
              grounding: 'ungrounded' as const,
              lineage: [],
              evidence: [],
            },
          ]
      q.publish(
        job,
        1,
        {
          answers: {},
          snapshot: {
            records: isEmpty ? [] : [{ [fieldNode.name]: `Val-${fieldNode.name}` }],
            values,
            coverage: { processingComplete: true },
          },
        },
        true,
      )
    },
  })

  const proj = await ctx.call<{ id: string }>('createProject', { name: 'Multi-Template Catalog' })
  const dir = dirname(ctx.file)
  const pdfX = join(dir, 'DocX.pdf')
  const pdfEmpty = join(dir, 'EmptyCat.pdf')
  writeFileSync(pdfX, '%PDF-1.6\ndocX\n%%EOF')
  writeFileSync(pdfEmpty, '%PDF-1.6\nemptyCat\n%%EOF')
  const sX = await ctx.call<any>('importPDF', { projectId: proj.id, path: pdfX, ocr: false })
  const sEmpty = await ctx.call<any>('importPDF', { projectId: proj.id, path: pdfEmpty, ocr: false })

  const revA = await ctx.call<any>('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Template A',
    definition: catalogDefA,
  })
  const revB = await ctx.call<any>('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Template B',
    definition: catalogDefB,
  })

  // Run Catalog batch under template A on [DocX, EmptyCat]
  const batchA = await ctx.call<any>('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: revA.schemaRevisionId,
    strategy: 'CATALOG',
    sourceDocumentIds: [sX.documentId, sEmpty.documentId],
    target: ctx.target,
  })
  await ctx.engine.idle()

  // #15: Batch JSON export MUST include BOTH DocX (1 record) AND EmptyCat (0 records, valid empty Catalog)!
  const jsonBase64 = await ctx.call<string>('exportBatch', {
    projectId: proj.id,
    batchExtractionId: batchA.batchExtraction.batchExtractionId,
    format: 'json',
  })
  const jsonDoc = JSON.parse(Buffer.from(jsonBase64, 'base64').toString('utf8'))
  assert.equal(jsonDoc.documents.length, 2, 'empty completed Catalog member MUST be preserved in JSON batch export (#15)')
  const emptyExport = jsonDoc.documents.find((d: any) => d.sourceDocumentId === sEmpty.documentId)
  assert.ok(emptyExport)
  assert.deepEqual(emptyExport.records, [])

  // Finalize DocX under template A
  const jobXA = batchA.batchExtraction.members[0].extractionId
  await ctx.call('durableSaveCorrection', {
    id: jobXA,
    valueId: 'v-f-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'APPROVED',
    included: true,
    evidence: [],
  })
  await ctx.call('durableFinalize', { id: jobXA, snapshotVersion: 1, feedbackVersion: 1 })

  // Run & finalize DocX under template B
  const batchB = await ctx.call<any>('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: revB.schemaRevisionId,
    strategy: 'CATALOG',
    sourceDocumentIds: [sX.documentId],
    target: ctx.target,
  })
  await ctx.engine.idle()
  const jobXB = batchB.batchExtraction.members[0].extractionId
  await ctx.call('durableSaveCorrection', {
    id: jobXB,
    valueId: 'v-f-name',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'APPROVED',
    included: true,
    evidence: [],
  })
  await ctx.call('durableFinalize', { id: jobXB, snapshotVersion: 1, feedbackVersion: 2 })

  // #10: reviewedExtractions MUST retain DocX's finalized review under BOTH template A AND template B!
  const listing = projectExtractionsResponseSchema.parse(
    await ctx.call('listProjectExtractions', { projectId: proj.id }),
  )
  const live = listing.latestExtractions.filter(r => r.sourceDocumentId === sX.documentId)
  assert.deepEqual(live.map(r => r.extractionId).sort(), [jobXA, jobXB].sort())
  assert.ok(listing.newestExtractionIds.includes(jobXA))
  assert.ok(listing.newestExtractionIds.includes(jobXB))
  const docXReviews = listing.reviewedExtractions.filter(r => r.sourceDocumentId === sX.documentId)
  assert.equal(docXReviews.length, 2, 'finalizing DocX under template B MUST NOT hide DocX review under template A (#10)')
  assert.ok(docXReviews.some(r => r.schemaRevisionId === revA.schemaRevisionId && r.extractionId === jobXA))
  assert.ok(docXReviews.some(r => r.schemaRevisionId === revB.schemaRevisionId && r.extractionId === jobXB))
})

test('H3 & M10: immutable Finalized Reviews survive edits, newer snapshots, and out-of-order finalization; completed-once survives reopening', async t => {
  let seq = 0
  const ctx = await setupWorkspace(t, {
    runJob(job, q) {
      seq += 1
      q.publish(
        job,
        1,
        {
          answers: {},
          snapshot: {
            records: [{ title: `Run ${seq}` }],
            values: [makeValue('v-title', job.inputs.selectionId, job.inputs.schemaRevisionId, `Run ${seq}`)],
            coverage: { processingComplete: true },
          },
        },
        true,
      )
    },
  })
  const proj = await ctx.call<{ id: string }>('createProject', { name: 'H3 and M10' })
  const src = await ctx.lib.importPDF(proj.id, ctx.file)
  const rev = await ctx.call<{ schemaRevisionId: string }>('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Template H3',
    definition,
  })

  // Open batch 1 (older job) and complete it.
  const b1 = await ctx.call<any>('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: rev.schemaRevisionId,
    strategy: 'ARTICLE',
    sourceDocumentIds: [src.documentId],
    target: ctx.target,
  })
  await ctx.engine.idle()
  const job1 = b1.batchExtraction.members[0].extractionId as string

  // Finalize job1 at (v1, r1), then edit v-title (r2) WITHOUT re-finalizing.
  await ctx.call('durableSaveCorrection', {
    id: job1,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'APPROVED',
    included: false,
    evidence: [],
  })
  await ctx.call('durableFinalize', { id: job1, snapshotVersion: 1, feedbackVersion: 1 })
  await ctx.call('durableSaveCorrection', {
    id: job1,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 1,
    action: 'EDITED',
    value: 'Edited after finalization',
    included: false,
    evidence: [],
  })

  // The named pair stays exportable, while the live result needs another review.
  const listAfterEdit = projectExtractionsResponseSchema.parse(
    await ctx.call('listProjectExtractions', { projectId: proj.id }),
  )
  assert.equal(listAfterEdit.reviewedExtractions.length, 1)
  assert.equal(listAfterEdit.reviewedExtractions[0]!.extractionId, job1)
  assert.deepEqual(listAfterEdit.reviewedExtractions[0]!.review, { snapshotVersion: 1, feedbackVersion: 1 })
  assert.equal(
    directory(ctx.q.db).projects.find(p => p.id === proj.id)?.summary.reviewedSourceDocumentCount,
    0,
    'directory summary must reflect the change after review',
  )
  assert.equal(listAfterEdit.latestExtractions[0]!.review, null)
  assert.equal(directory(ctx.q.db).projects.find(p => p.id === proj.id)?.summary.exportableSourceDocumentCount, 1)

  // M10 + H3 scenario 2: Reopen job1 via Change inputs (adoptSelection -> state='paused'), then publish v2.
  const head1 = ctx.q.get(job1)
  const staged = ctx.q.stageSelection(job1, head1.controlVersion, {
    ...head1.inputs,
    selectionId: randomUUID(),
  })
  ctx.q.adoptSelection(job1, staged.controlVersion, staged.selectionId, ['v-title'])

  // While job1 is PAUSED after Change inputs, M10 requires completed === true while executionStatus === 'PAUSED'!
  const listWhilePaused = projectExtractionsResponseSchema.parse(
    await ctx.call('listProjectExtractions', { projectId: proj.id }),
  )
  const memberPaused = listWhilePaused.batchExtractions[0]!.members[0]!
  assert.equal(memberPaused.executionStatus, 'PAUSED')
  assert.equal(memberPaused.completed, true, 'completed-once member must retain completed=true while reopened (M10)')
  assert.equal(listWhilePaused.reviewedExtractions[0]!.extractionId, job1)
  assert.deepEqual(listWhilePaused.reviewedExtractions[0]!.review, { snapshotVersion: 1, feedbackVersion: 1 })

  // Resume and publish snapshot 2 on job1 -> snapshot 1's Finalized Review (v1, r1) MUST remain intact!
  ctx.q.resume(job1)
  const attempt2 = ctx.q.claim()!
  ctx.q.publish(
    attempt2,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ title: 'Snapshot 2' }],
        values: [makeValue('v-title', attempt2.inputs.selectionId, rev.schemaRevisionId, 'Snapshot 2')],
        coverage: { processingComplete: true },
      },
    },
    true,
  )
  const listAfterSnap2 = projectExtractionsResponseSchema.parse(
    await ctx.call('listProjectExtractions', { projectId: proj.id }),
  )
  assert.equal(listAfterSnap2.reviewedExtractions.length, 1)
  assert.equal(listAfterSnap2.reviewedExtractions[0]!.extractionId, job1)
  assert.deepEqual(listAfterSnap2.reviewedExtractions[0]!.review, { snapshotVersion: 1, feedbackVersion: 1 })
  // Current-review indicator on the batch member stays separate (null because snapshot 2 is unfinalized).
  assert.equal(listAfterSnap2.batchExtractions[0]!.members[0]!.currentReview, null)

  // H3 scenario 3: Create a NEWER job2 on the same document and schema revision, finalize job2 FIRST,
  // then finalize older job1's snapshot 2 LATER -> reviewedExtractions MUST choose job1 (most recently finalized)!
  const b2 = await ctx.call<any>('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: rev.schemaRevisionId,
    strategy: 'ARTICLE',
    sourceDocumentIds: [src.documentId],
    force: true,
    target: ctx.target,
  })
  await ctx.engine.idle()
  const job2 = b2.batchExtraction.members[0].extractionId as string
  await ctx.call('durableSaveCorrection', {
    id: job2,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'APPROVED',
    included: false,
    evidence: [],
  })
  const fbBeforeFin2 = (await ctx.call<any>('durablePage', { id: job2, snapshotVersion: 1 })).feedbackVersion
  await ctx.call('durableFinalize', { id: job2, snapshotVersion: 1, feedbackVersion: fbBeforeFin2 })
  // Finalize older job1 snapshot 2 after job2, even though its wall time is earlier.
  const fbBeforeFin1v2 = (await ctx.call<any>('durablePage', { id: job1, snapshotVersion: 2 })).feedbackVersion
  await ctx.call('durableSaveCorrection', {
    id: job1,
    valueId: 'v-title',
    snapshotVersion: 2,
    expectedRevision: 2,
    action: 'APPROVED',
    included: false,
    evidence: [],
  })
  const fin1v2 = await ctx.call<any>('durableFinalize', {
    id: job1,
    snapshotVersion: 2,
    feedbackVersion: fbBeforeFin1v2 + 1,
  })
  ctx.q.db.prepare('UPDATE finalization SET createdAt=? WHERE job=?').run('2026-03-01T11:10:00.000Z', job2)
  ctx.q.db.prepare('UPDATE finalization SET createdAt=? WHERE job=?').run('2026-03-01T11:00:00.000Z', job1)
  const listOutOfOrder = projectExtractionsResponseSchema.parse(
    await ctx.call('listProjectExtractions', { projectId: proj.id }),
  )
  assert.equal(listOutOfOrder.reviewedExtractions.length, 1)
  assert.equal(
    listOutOfOrder.reviewedExtractions[0]!.extractionId,
    job1,
    'most recently finalized review (older job1) must beat earlier-finalized newer job2 (H3)',
  )
  assert.deepEqual(listOutOfOrder.reviewedExtractions[0]!.review, {
    snapshotVersion: 2,
    feedbackVersion: fin1v2.feedbackVersion,
  })
})

test('M2 & L5: importPDF routes through IngestionQueue sensitive-filename checks and replay keeps pinned revision 1 after reprocess', async t => {
  const ctx = await setupWorkspace(t)
  const proj = await ctx.call<{ id: string }>('createProject', { name: 'M2 and L5' })

  // M2: importPDF must enforce the same sensitive-filename admission check as queueSourceIngestion.
  const secretKey = 'sk-m2-sensitive-filename-test-key-987654321'
  await ctx.call('addConnection', {
    provider: 'openai',
    model: 'gpt-4.1-mini',
    apiKey: secretKey,
    remember: false,
  })
  const taintedPdf = join(dirname(ctx.file), `invoice-${secretKey}.pdf`)
  writeFileSync(taintedPdf, '%PDF-1.6\ntainted\n%%EOF')
  await assert.rejects(
    () => ctx.call('importPDF', { projectId: proj.id, path: taintedPdf, ocr: false }),
    /secret_in_message/,
  )

  // L5: Queue an original import, wait for it to succeed (revision 1), then reprocess to revision 2.
  // Retrying the original succeeded import workflow MUST replay revision 1's sourceRepresentationId!
  const cleanPdf = join(dirname(ctx.file), 'clean-replay.pdf')
  writeFileSync(cleanPdf, '%PDF-1.6\nclean\n%%EOF')
  const queued = await ctx.call<{ ingestions: Array<{ workflowId: string }>; workflowIds: string[] }>(
    'queueSourceIngestions',
    { projectId: proj.id, files: [{ path: cleanPdf }], ocr: false },
  )
  // Wait for ingestion pump via listing poll.
  let sourceDocId = ''
  for (let i = 0; i < 40; i++) {
    const listing = sourceIngestionListingSchema.parse(
      await ctx.call('listSourceIngestions', { projectId: proj.id, workflowIds: queued.workflowIds }),
    )
    if (listing.ingestions[0]?.status === 'succeeded') {
      sourceDocId = listing.ingestions[0].sourceDocumentId!
      break
    }
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(sourceDocId)
  const rev1 = ctx.lib.firstSourceByDocument(proj.id, sourceDocId, false)
  const rev2 = await ctx.call<{ id: string; revisionNumber: number }>('reprocess', { id: rev1.id, ocr: true })
  assert.equal(rev2.revisionNumber, 2)
  assert.notEqual(rev2.id, rev1.id)

  const replayed = await ctx.call<any>('retrySourceIngestion', {
    projectId: proj.id,
    workflowId: queued.workflowIds[0]!,
  })
  assert.equal(replayed.kind, 'replayed')
  assert.equal(replayed.document.revisionNumber, 1)
  assert.equal(
    replayed.document.sourceRepresentationId,
    rev1.id,
    'replay of original import must return pinned revision 1 representation, not revision 2 (L5)',
  )
})
