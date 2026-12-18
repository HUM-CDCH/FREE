import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { strFromU8, unzipSync } from 'fflate'
import { batchCompareProjectionsResponseSchema } from '../../studio/shared/batchCompare.contract.ts'
import {
  batchExtractionEstimateResponseSchema,
  batchExtractionOpenResponseSchema,
  projectExtractionsResponseSchema,
} from '../../studio/shared/batchExtraction.contract.ts'
import { sourceIngestionListingSchema } from '../../studio/shared/sourceDocumentIngestion.contract.ts'
import type { ExportBatchMemberPin } from '../src/batch.ts'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Library, type SourceLayout } from '../src/library.ts'
import { Reviews } from '../src/reviews.ts'
import { Workspace } from '../src/workspace.ts'
import { definition, fixture } from './archive.mts'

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

test('openBatchExtraction enforces trial/selection/consent/busy limits, replays before busy check, and listProjectExtractions + estimateBatchExtraction match Studio contracts', async (t) => {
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

  // Replay BEFORE busy check: repeating the exact same selection while running MUST replay cleanly!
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

  // All-or-nothing busy check: overlapping batch with busy doc 1 + idle doc 3 MUST throw document_busy with ZERO partial rows!
  const jobsBefore = Number(ctx.db.prepare('SELECT count(*) AS n FROM job').get()?.n)
  const batchesBefore = Number(ctx.db.prepare('SELECT count(*) AS n FROM batch_extraction').get()?.n)
  await assert.rejects(
    ctx.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: rev.schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [s3.documentId, s1.documentId],
      force: true,
      target: ctx.target,
    }),
    /document_busy/,
  )
  assert.equal(Number(ctx.db.prepare('SELECT count(*) AS n FROM job').get()?.n), jobsBefore)
  assert.equal(Number(ctx.db.prepare('SELECT count(*) AS n FROM batch_extraction').get()?.n), batchesBefore)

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
  const { schemaRevisionId: otherRevision } = await ctx.call('initializeSchemaRevision', {
    projectId, name: 'Other revision', definition,
  })
  const other = adopt(otherRevision)
  const note = { ...makeValue('v-note', other.inputs.selectionId, otherRevision, 'Retained'),
    fieldId: 'note', node: { id: 'note', name: 'note', type: 'string' as const }, path: ['records', 0, 'note'] }
  ctx.q.publish(other, 1, {
    answers: {}, snapshot: { records: [{ note: 'Retained' }], values: [note], coverage: { processingComplete: true } },
  }, true)
  const original = adopt(schemaRevisionId)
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
  assert.equal(listing.reviewedExtractions.length, 2, 'both finalized reviews remain available in project history')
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
  const docXReviews = listing.reviewedExtractions.filter(r => r.sourceDocumentId === sX.documentId)
  assert.equal(docXReviews.length, 2, 'finalizing DocX under template B MUST NOT hide DocX review under template A (#10)')
  assert.ok(docXReviews.some(r => r.schemaRevisionId === revA.schemaRevisionId && r.extractionId === jobXA))
  assert.ok(docXReviews.some(r => r.schemaRevisionId === revB.schemaRevisionId && r.extractionId === jobXB))
})
