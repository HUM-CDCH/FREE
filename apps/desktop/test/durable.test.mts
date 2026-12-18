import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ROOT_ROWS } from 'extraction-result-export'
import { documentHistoryResponseSchema, valueHistoryResponseSchema } from '../../studio/shared/documentHistory.contract.ts'
import { backup, migrate } from '../src/archive.ts'
import { Connections } from '../src/connections.ts'
import { Engine, supportedOptions } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Library } from '../src/library.ts'
import { Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { access } from '../src/vault.ts'
import { Workspace } from '../src/workspace.ts'
import { fixture } from './archive.mts'

const titleField = { id: 'f-title', name: 'title', type: 'string' as const }
const yearField = { id: 'f-year', name: 'year', type: 'integer' as const }
const tableField = {
  id: 'f-items',
  name: 'items',
  type: 'array' as const,
  children: [
    { id: 'c-name', name: 'name', type: 'string' as const },
    { id: 'c-qty', name: 'qty', type: 'integer' as const },
  ],
}
const articleDef = {
  recordScope: 'document' as const,
  recordDescription: 'One article record',
  schemaNodes: [titleField, yearField, tableField],
}
const articleDefV2 = {
  recordScope: 'document' as const,
  recordDescription: 'Updated article record',
  schemaNodes: [{ ...titleField, name: 'headline' }, yearField, tableField],
}
const catalogDef = {
  recordScope: 'records' as const,
  recordDescription: 'Catalog entries',
  schemaNodes: [titleField],
}

async function setupWorkspace(t: Parameters<Parameters<typeof test>[1]>[0], opts?: { projectParsedDocument?: (s: any) => any }) {
  const { db, q, lib, root, file } = fixture(t)
  const connections = new Connections(q, root)
  const reviews = new Reviews(q)
  const engine = new Engine(
    q,
    lib,
    async () => ({
      finished: new Promise<void>(() => {}),
      control() {},
    }),
    () => connections.getCodexAuthEpoch(),
    (target) => connections.snapshotConfig(target),
  )
  const ws = new Workspace(
    q,
    lib,
    connections,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    opts?.projectParsedDocument,
  )
  const project = lib.create('Durable Parity')
  const source = await lib.importPDF(project.id, file)
  const target = await connections.add({
    provider: 'openai',
    model: 'gpt-4.1-mini',
    apiKey: 'sk-durable-secret-9999',
    remember: false,
  })
  connections.assign({ extract: target.id, chat: target.id, schema: target.id })
  const schemaInit = (await ws.call('initializeSchemaRevision', {
    projectId: project.id,
    name: 'Article Template',
    definition: articleDef,
  })) as { id: string; extractionSchemaId: string }
  const schemaRev2 = (await ws.call('appendSchemaRevision', {
    projectId: project.id,
    extractionSchemaId: schemaInit.extractionSchemaId,
    baseRevisionId: schemaInit.id,
    definition: articleDefV2,
  })) as { id: string; extractionSchemaId: string }
  const catalogInit = (await ws.call('initializeSchemaRevision', {
    projectId: project.id,
    name: 'Catalog Template',
    definition: catalogDef,
  })) as { id: string; extractionSchemaId: string }

  function admitAndPublish(params: {
    schemaRevisionId: string
    def: typeof articleDef
    sourceRev?: typeof source
    values: any[]
    final?: boolean
    endState?: 'paused' | 'failed' | 'stopped' | 'complete'
    error?: string
    startPage?: number
    recordScopes?: Record<string, unknown>
  }) {
    const src = params.sourceRev ?? source
    const selId = randomUUID()
    const strategy = params.def.recordScope === 'document' ? 'ARTICLE' : 'CATALOG'
    const job = q.admit(randomUUID(), {
      projectId: project.id,
      sourceRevisionId: src.id,
      documentId: src.documentId,
      sourceName: src.name,
      sourceSha256: src.sha256,
      sourceDigest: src.digest,
      generation: src.generation,
      incompletePages: [],
      schemaRevisionId: params.schemaRevisionId,
      schema: params.def,
      selectionId: selId,
      target,
      model: target.model,
      options: { strategy: strategy.toLowerCase(), ...(params.startPage ? { start_page: params.startPage } : {}) },
      strategy,
      mode: 'single',
      ...(params.startPage ? { startPage: params.startPage } : {}),
    })
    const claimed = q.claim()!
    const final = params.final ?? params.endState === 'complete'
    const values = params.values.map((v) => ({
      selectionId: selId,
      schemaRevisionId: params.schemaRevisionId,
      ...v,
    }))
    q.publish(
      claimed,
      1,
      {
        answers: {},
        snapshot: {
          records: [{}],
          ...(params.recordScopes ? { recordScopes: params.recordScopes } : {}),
          values,
          coverage: { processingComplete: final, sourceGeneration: src.generation },
        },
      },
      final,
    )
    if (!final) {
      if (params.endState === 'paused') {
        q.command(job.id, 'PAUSE')
        q.finish(claimed)
      } else if (params.endState === 'stopped') {
        q.command(job.id, 'STOP')
        q.finish(claimed)
      } else if (params.endState === 'failed') {
        q.finish(claimed, params.error ?? 'provider_unavailable')
      }
    }
    return { jobId: job.id, selectionId: selId, claimed }
  }

  return {
    db,
    q,
    lib,
    root,
    file,
    connections,
    engine,
    reviews,
    ws,
    project,
    source,
    target,
    schemaInit,
    schemaRev2,
    catalogInit,
    admitAndPublish,
  }
}

test('durableRead, durablePage (full evidence links + pagination), durableSaveCorrection, durableSaveCellApproval, secret screening, and durableFinalize on paused/failed jobs', async (t) => {
  const { ws, q, engine, project, schemaInit, admitAndPublish } = await setupWorkspace(t)

  const sampleValues = [
    {
      id: 'v-title',
      recordId: 'rec-0',
      fieldId: 'f-title',
      path: ['records', 0, 'title'],
      node: titleField,
      modelValue: 'Alpine Flora',
      processing: 'saved',
      grounding: 'grounded',
      lineage: [],
      evidence: [
        {
          anchorId: 'a_p1_s0',
          occurrenceIds: ['o_p1_s0'],
          producer: {
            path: ['records', 0, 'title'],
            segment: 'p1_s0',
            page: 1,
            bbox_pt: [10, 20, 110, 40],
            verbatim: true,
            linked_by: 'lexical',
            value_boxes_pt: [[12, 22, 90, 38]],
            location: {
              spans: [{ segment: 'p1_s0', start: 0, end: 12 }],
              raw: 'Alpine Flora',
            },
          },
        },
      ],
    },
    {
      id: 'v-year',
      recordId: 'rec-0',
      fieldId: 'f-year',
      path: ['records', 0, 'year'],
      node: yearField,
      modelValue: null,
      processing: 'absent',
      grounding: 'ungrounded',
      lineage: [],
      evidence: [],
    },
    {
      id: 'v-items',
      recordId: 'rec-0',
      fieldId: 'f-items',
      path: ['records', 0, 'items'],
      node: tableField,
      modelValue: [
        { name: 'Edelweiss', qty: 3 },
        { name: 'Gentian', qty: 7 },
      ],
      processing: 'saved',
      grounding: 'ungrounded',
      lineage: [],
      evidence: [],
    },
  ]

  // Paused extraction with 2 saved values + 1 absent value.
  const { jobId } = admitAndPublish({
    schemaRevisionId: schemaInit.id,
    def: articleDef,
    values: sampleValues,
    endState: 'paused',
    startPage: 4,
  })

  // Live progress surfaces on durableRead.
  engine.setLiveProgress(jobId, {
    discovery: { found: [{ segment: 'p1_s0', label: 'Record 1' }] },
    reading: [0, 1],
  })
  const head = (await ws.call('durableRead', { id: jobId })) as any
  assert.equal(head.protocol, 1)
  assert.equal(head.status, 'PAUSED')
  assert.equal(head.snapshotVersion, 1)
  assert.equal(head.feedbackVersion, 0)
  assert.equal(head.selection.resolved.startPage, 4)
  assert.deepEqual(head.reading, [0, 1])
  assert.equal(head.discovery.found[0].segment, 'p1_s0')
  assert.equal(head.schemaRevisions.length, 1)
  assert.equal(head.schemaRevisions[0].name, 'Article Template')
  engine.setLiveProgress(jobId, undefined)

  // durablePage projects full EvidenceLink including valueBoxes & location + pagination!
  const firstPage = (await ws.call('durablePage', { id: jobId, offset: 0, limit: 2 })) as any
  assert.equal(firstPage.total, 3)
  assert.equal(firstPage.values.length, 2)
  assert.deepEqual(firstPage.next, { snapshotVersion: 1, assessmentVersion: 0, feedbackVersion: 0, offset: 2, limit: 2 })
  assert.equal(firstPage.reviewCounts.required, 2)
  assert.equal(firstPage.reviewCounts.toCheck, 2)
  assert.deepEqual(firstPage.values[0].links[0].valueBoxes, [{ x0: 12, y0: 22, x1: 90, y1: 38 }])
  assert.equal(firstPage.values[0].links[0].location.raw, 'Alpine Flora')

  // Secret screening rejects API key in durableSaveCorrection and durableSaveCellApproval!
  await assert.rejects(
    () =>
      ws.call('durableSaveCorrection', {
        id: jobId,
        valueId: 'v-title',
        snapshotVersion: 1,
        expectedRevision: 0,
        action: 'EDITED',
        value: 'Leaked sk-durable-secret-9999',
        included: true,
        evidence: [],
      }),
    /secret_in_message/,
  )
  await assert.rejects(
    () =>
      ws.call('durableSaveCellApproval', {
        id: jobId,
        valueId: 'v-items',
        snapshotVersion: 1,
        expectedRevision: 0,
        path: ['records', 0, 'items', 0, 'name'],
        value: 'sk-durable-secret-9999',
      }),
    /secret_in_message/,
  )

  // Save whole-value edit on v-title and verify optimistic concurrency!
  const corrReceipt = (await ws.call('durableSaveCorrection', {
    id: jobId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Alpine Flora (1891)',
    included: true,
    evidence: [],
  })) as any
  assert.equal(corrReceipt.revision, 1)
  assert.equal(corrReceipt.feedbackVersion, 1)
  assert.equal(corrReceipt.included, true)

  await assert.rejects(
    () =>
      ws.call('durableSaveCorrection', {
        id: jobId,
        valueId: 'v-title',
        snapshotVersion: 1,
        expectedRevision: 0,
        action: 'APPROVED',
        included: false,
        evidence: [],
      }),
    /revision_conflict/,
  )

  // Atomic multi-path cell approval + single cell edit on v-items completes whole value!
  const cellEdit = (await ws.call('durableSaveCellApproval', {
    id: jobId,
    valueId: 'v-items',
    snapshotVersion: 1,
    expectedRevision: 0,
    path: ['records', 0, 'items', 0, 'qty'],
    value: 5,
  })) as any
  assert.equal(cellEdit.revision, 1)
  assert.equal(cellEdit.feedbackVersion, 2)
  assert.equal(cellEdit.action, 'PENDING')
  assert.deepEqual(cellEdit.tableCounts, { eligible: 4, approved: 0, edited: 1 })

  const bulkApprove = (await ws.call('durableSaveCellApproval', {
    id: jobId,
    valueId: 'v-items',
    snapshotVersion: 1,
    expectedRevision: 1,
    paths: [
      ['records', 0, 'items', 0, 'name'],
      ['records', 0, 'items', 1, 'name'],
      ['records', 0, 'items', 1, 'qty'],
    ],
    approved: true,
  })) as any
  assert.equal(bulkApprove.revision, 2)
  assert.equal(bulkApprove.feedbackVersion, 3)
  assert.equal(bulkApprove.action, 'APPROVED')
  assert.deepEqual(bulkApprove.tableCounts, { eligible: 4, approved: 3, edited: 1 })

  // Finalize on PAUSED job succeeds (matching Web durable-repository.ts:795-807)!
  const fin = (await ws.call('durableFinalize', {
    id: jobId,
    snapshotVersion: 1,
    feedbackVersion: 3,
  })) as any
  assert.equal(fin.snapshotVersion, 1)
  assert.equal(fin.feedbackVersion, 3)
  assert.equal(fin.decisionDigest.length, 64)
  // Idempotent repeat returns identical finalization ID.
  const fin2 = (await ws.call('durableFinalize', {
    id: jobId,
    snapshotVersion: 1,
    feedbackVersion: 3,
  })) as any
  assert.equal(fin2.id, fin.id)

  // Workspace.state reflects reviewed=true for finalized paused job!
  const st = (await ws.call('state', { projectId: project.id })) as any
  assert.equal(st.jobs.find((j: any) => j.id === jobId)?.reviewed, true)

  // Subsequent cell undo marks prior finalization review.changed = true!
  const undoCell = (await ws.call('durableSaveCellApproval', {
    id: jobId,
    valueId: 'v-items',
    snapshotVersion: 1,
    expectedRevision: 2,
    paths: [['records', 0, 'items', 1, 'qty']],
    approved: false,
  })) as any
  assert.equal(undoCell.review?.changed, true)

  const afterUndo = (await ws.call('durablePage', { id: jobId })) as any
  assert.equal(afterUndo.review?.changed, true)
  assert.equal(afterUndo.reviewCounts.toCheck, 1)

  // Finalize on unreviewed fails with unreviewed_values.
  await assert.rejects(
    () => ws.call('durableFinalize', { id: jobId, snapshotVersion: 1, feedbackVersion: 4 }),
    /unreviewed_values/,
  )

  // Stop paused job so we can admit a FAILED job on the same source and verify durableFinalize works on FAILED too!
  await ws.call('durableCommand', {
    id: jobId,
    commandId: randomUUID(),
    expectedVersion: head.controlVersion,
    action: 'stop',
  })
  const failedRun = admitAndPublish({
    schemaRevisionId: schemaInit.id,
    def: articleDef,
    values: [sampleValues[0]],
    endState: 'failed',
    error: 'provider_unavailable',
  })
  await ws.call('durableSaveCorrection', {
    id: failedRun.jobId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'APPROVED',
    included: false,
    evidence: [],
  })
  const failedFin = (await ws.call('durableFinalize', {
    id: failedRun.jobId,
    snapshotVersion: 1,
    feedbackVersion: 5,
  })) as any
  assert.equal(failedFin.snapshotVersion, 1)
  assert.equal(q.get(failedRun.jobId).state, 'failed')
})

test('durableCommand idempotency & safety gates, durableSaveSelection, durableAdoptSelection, and supportedOptions start_page', async (t) => {
  const { ws, q, schemaInit, schemaRev2, catalogInit, admitAndPublish } = await setupWorkspace(t)

  const baseArticleOpts = {
    strategy: 'article',
    article: {
      context: 'full',
      context_tokens: 12288,
      overlap_passages: 0,
      grounding: 'semantic',
      grounding_overflow: 'windows',
      reading: 'source_spans',
      document_overflow: 'batches',
      batches_version: 2,
    },
  }
  assert.equal(supportedOptions('ARTICLE', { ...baseArticleOpts, start_page: 3 }), true)
  assert.equal(supportedOptions('ARTICLE', { ...baseArticleOpts, start_page: 0 }), false)
  assert.equal(supportedOptions('ARTICLE', { ...baseArticleOpts, start_page: '3' }), false)

  const { jobId } = admitAndPublish({
    schemaRevisionId: schemaInit.id,
    def: articleDef,
    values: [
      {
        id: 'v-title',
        recordId: 'rec-0',
        fieldId: 'f-title',
        path: ['records', 0, 'title'],
        node: titleField,
        modelValue: 'Old Title',
        processing: 'saved',
        grounding: 'ungrounded',
        lineage: [],
        evidence: [],
      },
    ],
    endState: 'paused',
  })

  const head0 = (await ws.call('durableRead', { id: jobId })) as any
  const cmdId = randomUUID()
  const editResp = (await ws.call('durableCommand', {
    id: jobId,
    commandId: cmdId,
    expectedVersion: head0.controlVersion,
    action: 'editing',
  })) as any
  assert.equal(editResp.controlVersion, head0.controlVersion + 1)
  assert.equal(editResp.status, 'PAUSED')

  // Idempotent replay with same commandId returns exact stored receipt.
  const replayResp = (await ws.call('durableCommand', {
    id: jobId,
    commandId: cmdId,
    expectedVersion: head0.controlVersion,
    action: 'editing',
  })) as any
  assert.deepEqual(replayResp, editResp)

  // Reusing commandId with different payload throws control_conflict.
  await assert.rejects(
    () =>
      ws.call('durableCommand', {
        id: jobId,
        commandId: cmdId,
        expectedVersion: head0.controlVersion,
        action: 'discard',
      }),
    /control_conflict/,
  )

  // Cross-strategy selection refused with selection_invalid.
  await assert.rejects(
    () =>
      ws.call('durableSaveSelection', {
        id: jobId,
        expectedVersion: editResp.controlVersion,
        schemaRevisionId: catalogInit.id,
      }),
    /selection_invalid/,
  )

  // Stage v2 article schema with startPage = 5.
  const staged = (await ws.call('durableSaveSelection', {
    id: jobId,
    expectedVersion: editResp.controlVersion,
    schemaRevisionId: schemaRev2.id,
    startPage: 5,
  })) as any
  assert.equal(staged.controlVersion, editResp.controlVersion + 1)

  // Resuming while pendingSelection is staged is refused with control_conflict!
  await assert.rejects(
    () =>
      ws.call('durableCommand', {
        id: jobId,
        commandId: randomUUID(),
        expectedVersion: staged.controlVersion,
        action: 'resume',
      }),
    /control_conflict/,
  )

  // Unknown reprocessValueId refused with selection_invalid!
  await assert.rejects(
    () =>
      ws.call('durableAdoptSelection', {
        id: jobId,
        expectedVersion: staged.controlVersion,
        selectionId: staged.selectionId,
        reprocessValueIds: ['does-not-exist'],
      }),
    /selection_invalid/,
  )

  // Adopt valid selection cleanly.
  const adopted = (await ws.call('durableAdoptSelection', {
    id: jobId,
    expectedVersion: staged.controlVersion,
    selectionId: staged.selectionId,
    reprocessValueIds: ['v-title'],
  })) as any
  assert.equal(adopted.selectionId, staged.selectionId)
  assert.equal(adopted.controlVersion, staged.controlVersion + 1)

  const headAfterAdopt = (await ws.call('durableRead', { id: jobId })) as any
  assert.equal(headAfterAdopt.selection.id, staged.selectionId)
  assert.equal(headAfterAdopt.selection.historicalSnapshot, 1)
  assert.deepEqual(headAfterAdopt.selection.reprocessValueIds, ['v-title'])
  assert.equal(headAfterAdopt.pendingSelection, null)
  assert.equal(headAfterAdopt.selection.resolved.startPage, 5)

  // Unknown unanswered call gate still protects durableCommand resume!
  q.db.prepare('INSERT INTO call(job,id,attempt,answered) VALUES(?,?,?,0)').run(jobId, 'unbilled-call-1', 'att-1')
  await assert.rejects(
    () =>
      ws.call('durableCommand', {
        id: jobId,
        commandId: randomUUID(),
        expectedVersion: adopted.controlVersion,
        action: 'resume',
      }),
    /unknown_call/,
  )
  // Stop command terminates cleanly; subsequent commands throw terminal_extraction.
  const stopped = (await ws.call('durableCommand', {
    id: jobId,
    commandId: randomUUID(),
    expectedVersion: adopted.controlVersion,
    action: 'stop',
  })) as any
  assert.equal(stopped.status, 'STOPPED')
  await assert.rejects(
    () =>
      ws.call('durableCommand', {
        id: jobId,
        commandId: randomUUID(),
        expectedVersion: stopped.controlVersion,
        action: 'resume',
      }),
    /terminal_extraction/,
  )
})

test('durableHistory, documentHistory, valueHistory (ADR 0049), durableFeedback, durableSetFeedbackIncluded, comparePages, and parsedDocument vault guard', async (t) => {
  const stubParsed = { document: { schema_version: 'parsed_document.v2' }, markdown: '# Stub' }
  const { ws, lib, project, source, schemaInit, schemaRev2, admitAndPublish } = await setupWorkspace(t, {
    projectParsedDocument: () => stubParsed,
  })

  // First completed extraction on source rev 1.
  const run1 = admitAndPublish({
    schemaRevisionId: schemaInit.id,
    def: articleDef,
    values: [
      {
        id: 'v-title',
        recordId: 'rec-0',
        fieldId: 'f-title',
        path: ['records', 0, 'title'],
        node: titleField,
        modelValue: 'First Reading',
        processing: 'saved',
        grounding: 'ungrounded',
        lineage: [],
        evidence: [],
      },
      {
        id: 'v-items',
        recordId: 'rec-0',
        fieldId: 'f-items',
        path: ['records', 0, 'items'],
        node: tableField,
        modelValue: [{ name: 'A', qty: 1 }],
        processing: 'saved',
        grounding: 'ungrounded',
        lineage: [],
        evidence: [],
      },
    ],
    endState: 'complete',
  })
  const editReceipt = (await ws.call('durableSaveCorrection', {
    id: run1.jobId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Verified Reading',
    included: true,
    evidence: [],
  })) as any
  // Cell approval completing v-items must NOT show as a whole-value decision in valueHistory (ADR 0049)!
  await ws.call('durableSaveCellApproval', {
    id: run1.jobId,
    valueId: 'v-items',
    snapshotVersion: 1,
    expectedRevision: 0,
    paths: [
      ['records', 0, 'items', 0, 'name'],
      ['records', 0, 'items', 0, 'qty'],
    ],
    approved: true,
  })
  await ws.call('durableFinalize', { id: run1.jobId, snapshotVersion: 1, feedbackVersion: 2 })

  // Second completed extraction on same source rev 1 with schemaRev2.
  const run2 = admitAndPublish({
    schemaRevisionId: schemaRev2.id,
    def: articleDefV2,
    values: [
      {
        id: 'v-title',
        recordId: 'rec-0',
        fieldId: 'f-title',
        path: ['records', 0, 'headline'],
        node: articleDefV2.schemaNodes[0],
        modelValue: 'Second Reading',
        processing: 'saved',
        grounding: 'ungrounded',
        lineage: [],
        evidence: [],
      },
    ],
    endState: 'complete',
  })

  // Reprocess source to revision 2 and run a third extraction to test untraceableRevisions!
  const sourceRev2 = await lib.reprocess(source.id, true)
  const run3 = admitAndPublish({
    schemaRevisionId: schemaRev2.id,
    def: articleDefV2,
    sourceRev: sourceRev2,
    values: [],
    endState: 'complete',
  })

  // durableHistory summary vs full.
  const summary = (await ws.call('durableHistory', { id: run1.jobId, summary: true })) as any
  assert.equal(summary.snapshots.length, 1)
  assert.equal(summary.snapshots[0].valueCount, 2)
  assert.equal('values' in summary.snapshots[0], false)
  assert.equal(summary.finalizations.length, 1)

  const fullHistory = (await ws.call('durableHistory', { id: run1.jobId })) as any
  assert.equal(fullHistory.snapshots[0].values.length, 2)
  assert.equal(fullHistory.corrections.length, 2)

  // documentHistory validates strictly against Studio's shared contract!
  const docHist = documentHistoryResponseSchema.parse(
    await ws.call('documentHistory', { projectId: project.id, sourceDocumentId: source.documentId }),
  )
  assert.equal(docHist.truncated, false)
  assert.equal(docHist.extractions.length, 3)
  assert.equal(docHist.extractions[0].extractionId, run3.jobId)
  assert.equal(docHist.extractions[0].sourceRevisionNumber, 2)
  assert.equal(docHist.extractions[0].currentSource, true)
  assert.equal(docHist.extractions[2].extractionId, run1.jobId)
  assert.equal(docHist.extractions[2].currentSource, false)
  assert.equal(docHist.extractions[2].finalizations.length, 1)

  // valueHistory validates strictly against Studio's shared contract & ADR 0049!
  const titleHist = valueHistoryResponseSchema.parse(
    await ws.call('valueHistory', {
      projectId: project.id,
      sourceDocumentId: source.documentId,
      extractionId: run1.jobId,
      valueId: 'v-title',
    }),
  )
  assert.equal(titleHist.untraceableRevisions, 1)
  assert.equal(titleHist.unmatched, 0)
  assert.equal(titleHist.readings.length, 2)
  assert.equal(titleHist.readings.find((r) => r.extractionId === run1.jobId)?.decision?.action, 'EDITED')
  assert.equal(titleHist.readings.find((r) => r.extractionId === run1.jobId)?.decision?.value, 'Verified Reading')

  // Table completed ONLY by cell approvals has decision === null in valueHistory (ADR 0049)!
  const itemsHist = valueHistoryResponseSchema.parse(
    await ws.call('valueHistory', {
      projectId: project.id,
      sourceDocumentId: source.documentId,
      extractionId: run1.jobId,
      valueId: 'v-items',
    }),
  )
  assert.equal(itemsHist.unmatched, 1)
  assert.equal(itemsHist.readings.length, 1)
  assert.equal(itemsHist.readings[0].decision, null)

  // durableFeedback & durableSetFeedbackIncluded!
  const fb = (await ws.call('durableFeedback', { projectId: project.id, targetId: run2.jobId })) as any[]
  assert.equal(fb.length, 1, 'cell approvals excluded from feedback list')
  assert.equal(fb[0].id, editReceipt.id)
  assert.equal(fb[0].active, true)
  assert.equal(fb[0].included, true)
  assert.equal(fb[0].targetCompatibility, 'compatible')

  const toggled = (await ws.call('durableSetFeedbackIncluded', {
    projectId: project.id,
    id: editReceipt.id,
    expectedRevision: 1,
    included: false,
  })) as any
  assert.equal(toggled.revision, 2)
  assert.equal(toggled.included, false)

  // comparePages bulk read returns both runs in one call!
  const compared = (await ws.call('comparePages', { extractionIds: [run1.jobId, run2.jobId] })) as Record<string, any>
  assert.deepEqual(Object.keys(compared).sort(), [run1.jobId, run2.jobId].sort())
  assert.equal(compared[run1.jobId].values.length, 2)
  assert.equal(compared[run2.jobId].values.length, 1)

  // parsedDocument IPC returns injected projection & rejects unknown source!
  assert.deepEqual(await ws.call('parsedDocument', { id: source.id }), stubParsed)
  await assert.rejects(() => ws.call('parsedDocument', { id: randomUUID() }), /invalid_source/)
})

test('vault rejects parsedDocument after selector changes', async (t) => {
  const { db, lib, root, file, parse } = fixture(t)
  const project = lib.create('Vault Parsed Guard')
  const source = await lib.importPDF(project.id, file)
  const copyDir = join(dirname(root), 'vault-copy-' + randomUUID())
  backup(db, root, copyDir)
  db.close()

  const vault = access(root, (openedDb, profile) => {
    const q = new Queue(openedDb)
    const l = new Library(q, profile, parse)
    const c = new Connections(q, profile)
    const e = new Engine(q, l, async () => { throw Error('unused') })
    const r = new Reviews(q)
    const ws = new Workspace(q, l, c, e, r, async () => {}, render, async () => ({ ready: true }), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ document: {}, markdown: '' }))
    return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  })
  t.after(() => vault.close())

  assert.deepEqual(await vault.call('parsedDocument', { id: source.id }), { document: {}, markdown: '' })
  await vault.call('restore', { source: copyDir })
  await assert.rejects(() => vault.call('parsedDocument', { id: source.id }), /restart_required|invalid_archive/)
  vault.close()
})

test('real parsedDocument IPC (by sourceRevisionId & extractionId), allowIncomplete, correctionSourceContext, dual export IPC, and live Catalog plannedUnits', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-p2-parsed-'))
  const root = join(dir, 'private')
  mkdirSync(root, { recursive: true })
  const db = new DatabaseSync(join(root, 'archive.sqlite'))
  migrate(db)
  const q = new Queue(db)
  const pdfFile = join(dir, 'Real Parsed.pdf')
  const pdfBytes = Buffer.from('%PDF-1.6\nreal parsed bytes\n%%EOF')
  writeFileSync(pdfFile, pdfBytes)
  const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')

  const richParse = async (input: string, run: string) => {
    const bytes = readFileSync(input)
    const result = join(run, 'result')
    const generation = randomUUID()
    mkdirSync(join(result, 'pages'), { recursive: true })
    const p1Body = JSON.stringify({
      generation,
      page: 1,
      complete: true,
      warnings: [],
      markdown: 'Alpine Flora\n\n| Name |\n| --- |\n| Edelweiss |',
      size_pt: [612, 792],
      units: [],
      segments: [
        {
          text: 'Alpine Flora',
          html: null,
          label: 'SectionHeader',
          status: 'ok',
          crop: null,
          bbox_pt: [10, 20, 150, 40],
          extent: 'block',
        },
        {
          text: '| Name |\n| --- |\n| Edelweiss |',
          html: null,
          label: 'Table',
          status: 'ok',
          crop: null,
          bbox_pt: [10, 60, 250, 140],
          extent: 'block',
          table: {
            rows: 2,
            columns: 1,
            producer: 'native',
            cells: [
              {
                cell_id: 'r0_c0',
                row: 0,
                column: 0,
                rowspan: 1,
                colspan: 1,
                role: 'column_header',
                text: 'Name',
                start: 2,
                end: 6,
                bbox_pt: [10, 60, 250, 100],
              },
              {
                cell_id: 'r1_c0',
                row: 1,
                column: 0,
                rowspan: 1,
                colspan: 1,
                role: null,
                text: 'Edelweiss',
                start: 19,
                end: 28,
                bbox_pt: [10, 100, 250, 140],
              },
            ],
          },
        },
      ],
    })
    const p2Body = JSON.stringify({
      generation,
      page: 2,
      complete: false,
      warnings: ['low contrast'],
      markdown: '',
      size_pt: [612, 792],
      units: [],
      segments: [],
    })
    writeFileSync(join(result, 'pages', '1.json'), p1Body)
    writeFileSync(join(result, 'pages', '2.json'), p2Body)
    const hashes: Record<string, string> = { 1: sha(p1Body), 2: sha(p2Body) }
    const digest = sha(
      '{"pages":{' +
        Object.keys(hashes)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + JSON.stringify(hashes[k]))
          .join(',') +
        '}}',
    )
    const manifest = {
      result_version: 5,
      generation,
      digest,
      source_name: 'Real Parsed.pdf',
      status: 'incomplete',
      incomplete: 'page 2 needs OCR',
      started: '2026-01-01T00:00:00.000Z',
      seconds: 1.5,
      page_count: 2,
      pages: {
        1: { sha256: hashes[1], complete: true },
        2: { sha256: hashes[2], complete: false },
      },
      recipe: { source_sha256: sha(bytes), transcriber: 'native' },
    }
    writeFileSync(join(result, 'result.json'), JSON.stringify(manifest))
    return {
      generation,
      digest,
      incompletePages: [2],
      layout: { model: 'layout', device: 'cpu' },
      ocr: null,
    }
  }

  const lib = new Library(q, root, richParse)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const connections = new Connections(q, root)
  const reviews = new Reviews(q)
  const engine = new Engine(
    q,
    lib,
    async () => ({ finished: new Promise<void>(() => {}), control() {} }),
    () => connections.getCodexAuthEpoch(),
    (target) => connections.snapshotConfig(target),
  )
  const ws = new Workspace(q, lib, connections, engine, reviews, async () => {}, render, async () => ({ ready: true }))
  const project = lib.create('Real Parsed Project')
  const source = await lib.importPDF(project.id, pdfFile)
  const target = await connections.add({
    provider: 'openai',
    model: 'gpt-4.1-mini',
    apiKey: 'sk-real-parsed-key',
    remember: false,
  })
  connections.assign({ extract: target.id, chat: target.id, schema: target.id })

  const schemaInit = (await ws.call('initializeSchemaRevision', {
    projectId: project.id,
    name: 'Real Article',
    definition: { recordScope: 'document', recordDescription: 'Article', schemaNodes: [titleField] },
  })) as { id: string }

  const selId = randomUUID()
  const job = q.admit(randomUUID(), {
    projectId: project.id,
    sourceRevisionId: source.id,
    documentId: source.documentId,
    sourceName: source.name,
    sourceSha256: source.sha256,
    sourceDigest: source.digest,
    generation: source.generation,
    incompletePages: [2],
    schemaRevisionId: schemaInit.id,
    schema: { recordScope: 'document', recordDescription: 'Article', schemaNodes: [titleField] },
    selectionId: selId,
    target,
    model: target.model,
    options: { strategy: 'article' },
    strategy: 'ARTICLE',
    mode: 'single',
    replayKeyVersion: 2,
  })
  const claimed = q.claim()!
  q.publish(
    claimed,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ title: 'Alpine Flora' }],
        values: [
          {
            id: 'v-title',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: selId,
            schemaRevisionId: schemaInit.id,
            node: titleField,
            modelValue: 'Alpine Flora',
            processing: 'saved',
            grounding: 'grounded',
            lineage: [],
            evidence: [
              {
                anchorId: 'a_p1_s0',
                occurrenceIds: ['o_p1_s0'],
                producer: {
                  path: ['records', 0, 'title'],
                  segment: 'p1_s0',
                  page: 1,
                  bbox_pt: [10, 20, 150, 40],
                  verbatim: true,
                  linked_by: 'lexical',
                  value_boxes_pt: [[12, 22, 140, 38]],
                  location: { spans: [{ segment: 'p1_s0', start: 0, end: 12 }], raw: 'Alpine Flora' },
                },
              },
            ],
          },
        ],
        coverage: { processingComplete: true, sourceGeneration: source.generation },
      },
    },
    true,
  )

  // Real parsedDocument IPC works via BOTH sourceRevisionId and extractionId with allowIncomplete: true!
  const bySource = (await ws.call('parsedDocument', { id: source.id })) as any
  const byExtraction = (await ws.call('parsedDocument', { id: job.id })) as any
  assert.deepEqual(byExtraction, bySource)
  assert.equal(bySource.document.schema_version, 'parsed_document.v2')
  assert.equal(typeof bySource.markdown, 'string')
  assert.ok(bySource.markdown.includes('Alpine Flora'))
  assert.equal(bySource.document.preprocessing.status, 'completed_with_warnings')
  assert.ok(bySource.document.diagnostics.some((d: any) => d.code === 'page_incomplete' && d.page_number === 2))
  assert.ok(bySource.document.evidence_index.anchors.some((a: any) => a.anchor_id === 'a_p1_s0'))
  assert.ok(bySource.document.evidence_index.anchors.some((a: any) => a.anchor_id === 'a_p1_s1_r0_c0'))

  // Anchor ID matches durablePage link 1:1!
  const page = (await ws.call('durablePage', { id: job.id })) as any
  assert.equal(page.values[0].links[0].evidenceAnchorId, 'a_p1_s0')

  // durableSaveCorrection populates real correctionSourceContext from ParsedDocument & strips display boxes!
  await ws.call('durableSaveCorrection', {
    id: job.id,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Alpine Flora (1891)',
    included: true,
    evidence: [],
  })
  const fb = (await ws.call('durableFeedback', { projectId: project.id })) as any[]
  assert.equal(fb.length, 1)
  const ctx = JSON.parse(fb[0].candidate.sourceContext)
  assert.equal(ctx.source.scope, 'model-anchors')
  assert.equal(ctx.source.excerpts[0].anchorId, 'a_p1_s0')
  assert.ok(ctx.source.excerpts[0].text.includes('Alpine Flora'))
  assert.equal('value_boxes_pt' in ctx.modelEvidence[0].producer, false)
  assert.equal('location' in ctx.modelEvidence[0].producer, false)

  // Export IPC accepts BOTH durable { snapshotVersion, feedbackVersion, choices, filename } AND legacy { version, revision }!
  const durableJsonB64 = (await ws.call('export', {
    id: job.id,
    snapshotVersion: 1,
    feedbackVersion: 1,
    format: 'json',
    filename: 'alpine.json',
  })) as string
  const durableJson = JSON.parse(Buffer.from(durableJsonB64, 'base64').toString('utf8'))
  assert.equal(durableJson.resultsVersion, 1)
  assert.equal(durableJson.decisionsVersion, 1)
  assert.deepEqual(durableJson.records, [{ title: 'Alpine Flora (1891)' }])

  const legacyCsvB64 = (await ws.call('export', {
    id: job.id,
    version: 1,
    revision: 1,
    format: 'csv',
    choices: { rowsRepresent: ROOT_ROWS, otherRepeatedFields: 'preserve' },
  })) as string
  assert.equal(Buffer.from(legacyCsvB64, 'base64').toString('utf8'), 'title\r\nAlpine Flora (1891)')
  await assert.rejects(
    () => ws.call('export', { id: job.id, format: 'csv' }),
    (err: unknown) => err instanceof Error && (err.name === 'ZodError' || err.message === 'invalid_request'),
  )

  // Engine.admit sets replayKeyVersion: 2 and durableRead surfaces live Catalog plannedUnits at version 0!
  const catalogSchema = (await ws.call('initializeSchemaRevision', {
    projectId: project.id,
    name: 'Live Catalog',
    definition: catalogDef,
  })) as { id: string }
  const admittedIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: project.id,
    sourceIds: [source.id],
    schemaId: catalogSchema.id,
    mode: 'single',
    target,
    startPage: 2,
  })) as string[]
  const catJobId = admittedIds[0]!
  assert.equal(q.get(catJobId).inputs.replayKeyVersion, 2)
  assert.equal(q.get(catJobId).inputs.startPage, 2)
  // Wait for Engine pump to claim catJobId into 'running' state.
  for (let i = 0; i < 40 && q.get(catJobId).state !== 'running'; i++) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(q.get(catJobId).state, 'running')
  engine.setLiveProgress(catJobId, {
    discovery: { found: [{ segment: 'p1_s0', label: 'Alpine Flora' }] },
    reading: [0],
    recordsFinal: false,
    plannedUnits: [{ ordinal: 0, scope: [{ segment: 'p1_s0', start: 0, end: 12 }], entryOrdinal: 0 }],
  })
  const liveHead = (await ws.call('durableRead', { id: catJobId })) as any
  assert.equal(liveHead.status, 'RUNNING')
  assert.equal(liveHead.recordsFinal, false)
  assert.deepEqual(liveHead.reading, [0])
  assert.equal(liveHead.records.length, 1)
  assert.equal(liveHead.records[0].segment, 'p1_s0')
  assert.equal(liveHead.records[0].entryOrdinal, 0)
  engine.setLiveProgress(catJobId, undefined)
})
