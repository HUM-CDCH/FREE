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
import { latestReviewedMenuItems } from '../../studio/src/durableReviewLinks.ts'
import { createDesktopDurableApi } from '../ui/desktopDurableApi.ts'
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
    async () => {
      let release!: () => void
      const finished = new Promise<void>((resolve) => {
        release = resolve
      })
      return {
        finished,
        control(intent: 'PAUSE' | 'STOP') {
          if (intent === 'STOP') release()
        },
      }
    },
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
    reviewChecks?: Record<string, unknown>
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
      options: {
        strategy: strategy.toLowerCase(),
        ...(strategy === 'ARTICLE'
          ? { article: { reading: 'source_spans', document_overflow: 'batches', batches_version: 2 } }
          : { unified: { defaults: 12, entry_version: 13, document_links: 'lexical' } }),
        ...(params.startPage ? { start_page: params.startPage } : {}),
      },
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
          ...(params.reviewChecks ? { reviewChecks: params.reviewChecks } : {}),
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

test('a later cell edit on an intermediate snapshot does not unreview the live result', async t => {
  const { ws, q, project, source, schemaInit, admitAndPublish } = await setupWorkspace(t)
  const projectId = project.id
  await ws.call('selectProjectTemplate', { projectId, extractionSchemaId: schemaInit.extractionSchemaId })
  const value = {
    id: 'items', path: ['records', 0, 'items'], recordId: 'rec-0', fieldId: tableField.id,
    node: tableField, modelValue: [{ name: 'Gentian', qty: 7 }],
    processing: 'saved', grounding: 'ungrounded', lineage: [], evidence: [],
  }
  const { jobId: id, claimed, selectionId } = admitAndPublish({
    schemaRevisionId: schemaInit.id, def: articleDef, values: [value],
  })
  q.publish({ ...claimed, version: 1 }, 2, { answers: {}, snapshot: {
    records: [{}], values: [{ ...value, selectionId, schemaRevisionId: schemaInit.id }],
    coverage: { processingComplete: true, sourceGeneration: source.generation },
  } }, true)
  await ws.call('durableSaveCorrection', {
    id, valueId: 'items', snapshotVersion: 2, expectedRevision: 0, action: 'APPROVED', evidence: [],
  })
  await ws.call('durableFinalize', { id, snapshotVersion: 2, feedbackVersion: 1 })
  await ws.call('durableSaveCellApproval', {
    id, valueId: 'items', snapshotVersion: 1, expectedRevision: 1,
    path: ['records', 0, 'items', 0, 'name'], value: 'Gentiana',
  })
  const live = await ws.call('durablePage', { id })
  assert.equal(live.review.changed, false)
  const state = await ws.call('state', { projectId })
  assert.equal(state.jobs[0].reviewed, true)
  assert.equal(state.projects[0].summary.reviewedSourceDocumentCount, 1)
  assert.deepEqual((await ws.call('listProjectExtractions', { projectId })).latestExtractions[0].review,
    { snapshotVersion: 2, feedbackVersion: 1 })
})

test('a PDF correction requires both a saved occurrence and a real box on its pinned page', async t => {
  const { ws, schemaInit, admitAndPublish } = await setupWorkspace(t)
  const path = ['records', 0, 'title']
  const anchorId = 'b_p1_1000_2000_9000_3200'
  const outside = `${anchorId}_1000_4000_40000_5200`
  // Inject inconsistent stored metadata below the worker validator to exercise the writer independently.
  const { jobId: id } = admitAndPublish({
    schemaRevisionId: schemaInit.id, def: articleDef, final: true,
    values: [{
      id: 'value', path, recordId: 'rec-0', fieldId: titleField.id, node: titleField,
      modelValue: 'Flora', processing: 'saved', grounding: 'grounded', lineage: [],
      evidence: [
        { anchorId, occurrenceIds: [`${anchorId}_1`], producer: {
          kind: 'box', page: 1, path, text: 'Flora', source: 'pdf', support: 'literal', boxes_pt: [[10, 20, 90, 32]],
        } },
        { anchorId: outside, occurrenceIds: [`${outside}_0`, `${outside}_1`], producer: {
          kind: 'box', page: 1, path, text: 'Flora', source: 'pdf', support: 'literal', boxes_pt: [[10, 20, 90, 32], [10, 40, 400, 52]],
        } },
      ],
    }],
  })
  for (const [anchor, index] of [[anchorId, 0], [anchorId, 1], [outside, 0]] as const) {
    await assert.rejects(() => ws.call('durableSaveCorrection', {
      id, valueId: 'value', snapshotVersion: 1, expectedRevision: 0, action: 'EDITED', value: 'Flora revised',
      evidence: [{ anchorId: anchor, occurrenceIds: [`${anchor}_${index}`] }],
    }), /invalid_request/)
  }
  assert.equal((await ws.call('durableRead', { id })).feedbackVersion, 0)
})

test('an optional review assessment stays pinned and never changes the decision revision', async t => {
  const { ws, q, schemaInit, admitAndPublish } = await setupWorkspace(t)
  const path = ['records', 0, 'title']
  const check = { protocol: 2, judgments: [
    { path, technique: 'token', status: 'ok', label: 0 },
    { path, technique: 'embedding', status: 'unavailable', label: null, reason: 'population' },
  ] }
  const { jobId: id } = admitAndPublish({
    schemaRevisionId: schemaInit.id, def: articleDef, final: true,
    values: [{ id: 'value', path, recordId: 'rec-0', fieldId: titleField.id, node: titleField,
      modelValue: 'First reading', processing: 'saved', grounding: 'ungrounded', lineage: [], evidence: [] }],
    reviewChecks: { value: check },
  })
  const head = await ws.call('durableRead', { id })
  assert.equal(head.assessmentVersion, 1)
  assert.equal(head.assessmentAwaited, false)
  const page = await ws.call('durablePage', { id })
  assert.equal(page.assessmentVersion, 1)
  assert.deepEqual(page.values[0].check, check)
  assert.equal(page.reviewCounts.toCheck, 1)
  const saved = await ws.call('durableSaveCorrection', {
    id, valueId: 'value', snapshotVersion: 1, expectedRevision: 0, action: 'APPROVED', evidence: [],
  })
  assert.equal(saved.revision, 1)
  const original = await ws.call('durablePage', { id, assessmentVersion: 0 })
  const assessed = await ws.call('durablePage', { id, assessmentVersion: 1 })
  assert.equal(original.values[0].check, undefined)
  assert.deepEqual(assessed.values[0].check, check)
  assert.deepEqual(original.values[0].correction, assessed.values[0].correction)
  assert.equal(assessed.reviewCounts.approved, 1)
  assert.equal(q.latest(id).snapshot.values[0].check, undefined)
})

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

test('Open latest reviewed follows the last finalized pair across a reread, not the live decisions or newest run', async t => {
  const { ws, q, lib, project, source, schemaInit, admitAndPublish } = await setupWorkspace(t)
  const api = createDesktopDurableApi((method, params) => ws.call(method, params))
  const state = () => ws.call('state', { projectId: project.id })
  const { jobId } = admitAndPublish({
    schemaRevisionId: schemaInit.id, def: articleDef, final: true,
    values: [{ id: 'value', path: ['records', 0, 'title'], recordId: 'rec-0', fieldId: titleField.id, node: titleField,
      modelValue: 'First reading', processing: 'saved', grounding: 'ungrounded', lineage: [], evidence: [] }],
  })
  const edit = (value: string, expectedRevision: number) => ws.call('durableSaveCorrection', {
    id: jobId, valueId: 'value', snapshotVersion: 1, expectedRevision, action: 'EDITED', value, evidence: [],
  })
  await edit('First decision', 0)
  await edit('Second decision', 1)
  await ws.call('durableFinalize', { id: jobId, snapshotVersion: 1, feedbackVersion: 2 })
  // A deliberately earlier pair can be the most recently finalized one.
  await ws.call('durableFinalize', { id: jobId, snapshotVersion: 1, feedbackVersion: 1 })
  const stamp = q.db.prepare('UPDATE finalization SET createdAt=? WHERE job=? AND revision=?')
  stamp.run('2026-03-01T11:10:00.000Z', jobId, 2)
  stamp.run('2026-03-01T11:00:00.000Z', jobId, 1)
  await edit('Newer live decision', 2)
  // The newer Catalog template has no reviewed run of its own.
  assert.equal((await state()).sources[0].latestReviewed, undefined)
  await ws.call('selectProjectTemplate', { projectId: project.id, extractionSchemaId: schemaInit.extractionSchemaId })
  const same = (await state()).sources[0]
  assert.equal(latestReviewedMenuItems(same.latestReviewed, same.id, assert.fail), undefined)
  const next = await lib.reprocess(source.id, false)
  const newer = admitAndPublish({ schemaRevisionId: schemaInit.id, def: articleDef, sourceRev: next, values: [], final: true })
  const wsState = await state()
  const current = wsState.sources[0]
  const cut = { snapshotVersion: 1, feedbackVersion: 1 }
  assert.deepEqual(current.latestReviewed, {
    extractionId: jobId, sourceRepresentationRevisionId: source.id, finalizedReview: cut,
  })
  assert.equal(wsState.jobs.find(job => job.id === jobId).reviewed, false)
  let opened
  const actions = latestReviewedMenuItems(current.latestReviewed, current.id, (extractionId, reviewCut) => {
    opened = { extractionId, reviewCut }
  })
  assert.equal(actions[0].label, 'Open latest reviewed')
  actions[0].onSelect()
  assert.deepEqual(opened, { extractionId: jobId, reviewCut: cut })
  const pinned = await api.readValues(opened.extractionId, opened.reviewCut)
  assert.equal(pinned.values[0].correction.decision.value, 'First decision')
  assert.equal(pinned.finalization.feedbackVersion, 1)
  const live = await api.readValues(opened.extractionId, {})
  assert.equal(live.values[0].correction.decision.value, 'Newer live decision')
  const history = await api.readDocumentHistory(project.id, source.documentId)
  assert.deepEqual(history.extractions.find(e => e.extractionId === jobId).finalizations.map(f => f.feedbackVersion), [1, 2])
  await ws.call('durableFinalize', { id: newer.jobId, snapshotVersion: 1, feedbackVersion: 3 })
  stamp.run('2026-03-01T11:00:00.000Z', newer.jobId, 3)
  const now = (await state()).sources[0]
  assert.equal(now.latestReviewed.extractionId, newer.jobId)
  assert.equal(latestReviewedMenuItems(now.latestReviewed, now.id, assert.fail), undefined)
})

test('the latest reviewed result survives the document history window and decision version zero', async t => {
  const { ws, q, lib, project, source, schemaInit, admitAndPublish } = await setupWorkspace(t)
  const input = { schemaRevisionId: schemaInit.id, def: articleDef, values: [], final: true }
  const first = admitAndPublish(input)
  await ws.call('durableFinalize', { id: first.jobId, snapshotVersion: 1, feedbackVersion: 0 })
  const sourceRev = await lib.reprocess(source.id, false)
  // A clock correction cannot move the first job into the first 100 or split tied jobs inconsistently.
  const stamp = q.db.prepare('UPDATE job SET createdAt=? WHERE id=?')
  stamp.run('2026-03-01T11:10:00.000Z', first.jobId)
  for (let i = 0; i < 100; i++) stamp.run('2026-03-01T11:00:00.000Z', admitAndPublish({ ...input, sourceRev }).jobId)
  const history = await ws.call('documentHistory', { projectId: project.id, sourceDocumentId: source.documentId })
  assert.equal(history.truncated, true)
  assert.ok(history.extractions.every(row => row.extractionId !== first.jobId))

  const api = createDesktopDurableApi((method, params) => ws.call(method, params))
  const before = history.extractions.at(-1).extractionId
  const values = await api.readValueHistory(project.id, source.documentId, first.jobId, 'title')
  assert.deepEqual(values.readings, [])
  assert.equal(values.nextBefore, before)
  // Another admission between pages cannot duplicate a row or hide the first run.
  stamp.run('2026-03-01T10:50:00.000Z', admitAndPublish({ ...input, sourceRev }).jobId)
  const older = await api.readDocumentHistory(project.id, source.documentId, undefined, before)
  assert.equal(older.truncated, false)
  assert.deepEqual(older.extractions.map(row => row.extractionId), [first.jobId])
  assert.equal(older.extractions[0].finalizations[0].feedbackVersion, 0)
  assert.equal(older.extractions[0].schemaRevisions[0].templateName, 'Article Template')
  const olderValues = await api.readValueHistory(project.id, source.documentId, first.jobId, 'title', undefined, before)
  assert.equal(olderValues.truncated, false)
  assert.equal(olderValues.unmatched, 1)
  await assert.rejects(api.readDocumentHistory(project.id, source.documentId, undefined, 'invalid'))
  await ws.call('selectProjectTemplate', { projectId: project.id, extractionSchemaId: schemaInit.extractionSchemaId })
  const { latestReviewed } = (await ws.call('state', { projectId: project.id })).sources[0]
  assert.equal(latestReviewed.extractionId, first.jobId)
  let linked
  latestReviewedMenuItems(latestReviewed, sourceRev.id, (id, cut) => { linked = { id, cut } })[0].onSelect()
  assert.deepEqual(linked, { id: first.jobId, cut: { snapshotVersion: 1, feedbackVersion: 0 } })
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
    const incomplete = bytes.equals(pdfBytes)
    const p2Body = JSON.stringify({
      generation,
      page: 2,
      complete: !incomplete,
      warnings: incomplete ? ['low contrast'] : [],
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
      status: incomplete ? 'incomplete' : 'success',
      incomplete: incomplete ? 'page 2 needs OCR' : null,
      started: '2026-01-01T00:00:00.000Z',
      seconds: 1.5,
      page_count: 2,
      pages: {
        1: { sha256: hashes[1], complete: true },
        2: { sha256: hashes[2], complete: !incomplete },
      },
      recipe: { source_sha256: sha(bytes), transcriber: 'native' },
    }
    writeFileSync(join(result, 'result.json'), JSON.stringify(manifest))
    return {
      generation,
      digest,
      incompletePages: incomplete ? [2] : [],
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

  // A legacy partial result stays visible, but new work requires a complete reading.
  const catalogSchema = (await ws.call('initializeSchemaRevision', {
    projectId: project.id,
    name: 'Live Catalog',
    definition: catalogDef,
  })) as { id: string }
  await assert.rejects(ws.call('admit', {
    request: randomUUID(), projectId: project.id, sourceIds: [source.id],
    schemaId: catalogSchema.id, mode: 'single', target, startPage: 2,
  }), /source_incomplete/)
  const fullPdf = join(dir, 'Complete.pdf')
  writeFileSync(fullPdf, '%PDF-1.6\nreadable\n%%EOF')
  const complete = await lib.importPDF(project.id, fullPdf)
  const admittedIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: project.id,
    sourceIds: [complete.id],
    schemaId: catalogSchema.id,
    mode: 'single',
    target,
    startPage: 2,
  })) as string[]
  const catJobId = admittedIds[0]!
  assert.equal(q.get(catJobId).inputs.replayKeyVersion, 4)
  assert.deepEqual(q.get(catJobId).inputs.options, { strategy: 'catalog', reader: 'vision-v1' })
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

test('P2 Round 1 fixes #3, #8, #9, #10, #11, #20: legacy resume pendingSelection guard, sourceContext secret screening, evidence anchor validation, compact page/history, and call outputDigest', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-p2-r1-sec-'))
  const root = join(dir, 'private')
  mkdirSync(root, { recursive: true })
  const db = new DatabaseSync(join(root, 'archive.sqlite'))
  migrate(db)
  const q = new Queue(db)
  const pdfFile = join(dir, 'OAuth Doc.pdf')
  writeFileSync(pdfFile, Buffer.from('%PDF-1.6\noauth doc bytes\n%%EOF'))
  const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')

  const makeRichParse = (page1Text: string) => async (input: string, run: string) => {
    const bytes = readFileSync(input)
    const result = join(run, 'result')
    const generation = randomUUID()
    mkdirSync(join(result, 'pages'), { recursive: true })
    const p1Body = JSON.stringify({
      generation,
      page: 1,
      complete: true,
      warnings: [],
      markdown: page1Text,
      size_pt: [612, 792],
      units: [],
      segments: [
        {
          text: page1Text,
          html: null,
          label: 'Text',
          status: 'ok',
          crop: null,
          bbox_pt: [10, 20, 300, 50],
          extent: 'block',
        },
      ],
    })
    writeFileSync(join(result, 'pages', '1.json'), p1Body)
    const h1 = sha(p1Body)
    const digest = sha(`{"pages":{"1":${JSON.stringify(h1)}}}`)
    writeFileSync(
      join(result, 'result.json'),
      JSON.stringify({
        result_version: 5,
        generation,
        digest,
        source_name: 'OAuth Doc.pdf',
        status: 'success',
        incomplete: null,
        started: '2026-01-01T00:00:00.000Z',
        seconds: 1,
        page_count: 1,
        pages: { 1: { sha256: h1, complete: true } },
        recipe: { source_sha256: sha(bytes), transcriber: 'native' },
      }),
    )
    return { generation, digest, incompletePages: [], layout: { model: 'layout', device: 'cpu' }, ocr: null }
  }

  const oauthText = 'Visit https://auth.openai.com/oauth/authorize?code=secret123 for login'
  const lib = new Library(q, root, makeRichParse(oauthText))
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const connections = new Connections(q, root)
  const reviews = new Reviews(q)
  const engine = new Engine(q, lib, async () => ({ finished: new Promise<void>(() => {}), control() {} }))
  const ws = new Workspace(q, lib, connections, engine, reviews, async () => {}, render, async () => ({ ready: true }))
  const project = lib.create('P2 R1 Security')
  const source = await lib.importPDF(project.id, pdfFile)
  const target = await connections.add({ provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-r1-test', remember: false })
  connections.assign({ extract: target.id, chat: target.id, schema: target.id })

  const schemaInit = (await ws.call('initializeSchemaRevision', {
    projectId: project.id,
    name: 'OAuth Article',
    definition: { recordScope: 'document', recordDescription: 'Doc', schemaNodes: [titleField, yearField] },
  })) as { id: string }

  const selId = randomUUID()
  const unitKey = 'a'.repeat(64)
  const job = q.admit(randomUUID(), {
    projectId: project.id,
    sourceRevisionId: source.id,
    documentId: source.documentId,
    sourceName: source.name,
    sourceSha256: source.sha256,
    sourceDigest: source.digest,
    generation: source.generation,
    incompletePages: [],
    schemaRevisionId: schemaInit.id,
    schema: { recordScope: 'document', recordDescription: 'Doc', schemaNodes: [titleField, yearField] },
    selectionId: selId,
    target,
    model: target.model,
    options: { strategy: 'article', article: { context: 'full', context_tokens: 12288, overlap_passages: 0, grounding: 'semantic', grounding_overflow: 'windows', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 } },
    strategy: 'ARTICLE',
    mode: 'single',
    replayKeyVersion: 2,
  })
  const claimed = q.claim()!
  q.publish(
    claimed,
    1,
    {
      answers: { [unitKey]: { text: '{"title":"Clean"}', inputTokens: 120, outputTokens: 25 } },
      snapshot: {
        records: [{ title: 'Clean', year: null }],
        values: [
          {
            id: 'v-title',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: selId,
            schemaRevisionId: schemaInit.id,
            node: titleField,
            modelValue: 'Clean',
            processing: 'saved',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
          {
            id: 'v-year',
            recordId: 'rec-0',
            fieldId: 'f-year',
            path: ['records', 0, 'year'],
            selectionId: selId,
            schemaRevisionId: schemaInit.id,
            node: yearField,
            modelValue: null,
            processing: 'absent',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
        ],
        coverage: { processingComplete: false, sourceGeneration: source.generation },
      },
    },
    false,
  )
  q.command(job.id, 'PAUSE')
  q.finish(claimed)

  // #9: Reject unknown anchorId and mismatched occurrenceId on durableSaveCorrection!
  await assert.rejects(
    () =>
      ws.call('durableSaveCorrection', {
        id: job.id,
        valueId: 'v-title',
        snapshotVersion: 1,
        expectedRevision: 0,
        action: 'EDITED',
        value: 'Grounded Edit',
        included: true,
        evidence: [{ anchorId: 'a_p99_s0', occurrenceIds: ['o_p99_s0'] }],
      }),
    /invalid_request/,
  )
  await assert.rejects(
    () =>
      ws.call('durableSaveCorrection', {
        id: job.id,
        valueId: 'v-title',
        snapshotVersion: 1,
        expectedRevision: 0,
        action: 'EDITED',
        value: 'Grounded Edit',
        included: true,
        evidence: [{ anchorId: 'a_p1_s0', occurrenceIds: ['o_wrong_occ'] }],
      }),
    /invalid_request/,
  )

  // #8 & #9: Fill-in without evidence on document containing OAuth URL saves clean decision, omits sourceContext
  // (`sourceContext: null`, `included: 0`) so NO tainted text enters SQLite, while preserving clean fieldMeaning!
  const fillReceipt = (await ws.call('durableSaveCorrection', {
    id: job.id,
    valueId: 'v-year',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 1901,
    included: true,
    evidence: [],
  })) as any
  assert.equal(fillReceipt.included, false)
  const storedRow = db.prepare('SELECT candidate, included FROM correction WHERE id=?').get(fillReceipt.id) as any
  assert.ok(storedRow.candidate, 'clean compatibility candidate metadata should be retained (#9)')
  const parsedStoredCand = JSON.parse(storedRow.candidate)
  assert.equal(parsedStoredCand.sourceContext, null, 'tainted sourceContext must NEVER be stored in SQLite (#8)')
  assert.equal(parsedStoredCand.fieldId, 'f-year')
  assert.equal(storedRow.included, 0)
  const rawSqlRows = JSON.stringify(db.prepare('SELECT decision, candidate FROM correction').all())
  assert.equal(rawSqlRows.includes('auth.openai.com'), false)
  // Re-enabling guidance on a compatibility-only candidate (sourceContext: null) is rejected with invalid_edit!
  await assert.rejects(
    () =>
      ws.call('durableSetFeedbackIncluded', {
        projectId: project.id,
        id: fillReceipt.id,
        expectedRevision: 1,
        included: true,
      }),
    /invalid_edit/,
  )

  // #20 & #11: Full durableHistory emits real SHA-256 outputDigest on checkpointed answer and outputDigest=null on unanswered call!
  db.prepare('INSERT INTO call(job,id,attempt,answered) VALUES(?,?,?,0)').run(job.id, 'unanswered-call-1', claimed.attempt)
  const fullHist = (await ws.call('durableHistory', { id: job.id })) as any
  const savedCap = fullHist.captures.find((c: any) => c.descriptor?.unitKey === unitKey)
  assert.ok(savedCap)
  assert.equal(savedCap.outputDigest, sha('{"title":"Clean"}'))
  assert.equal(savedCap.inputDigest, unitKey)
  assert.equal(savedCap.selectionId, selId)
  assert.equal(savedCap.attemptId, claimed.attempt)
  assert.deepEqual(savedCap.output, { inputTokens: 120, outputTokens: 25 })
  const pendingCap = fullHist.captures.find((c: any) => c.id === 'unanswered-call-1')
  assert.ok(pendingCap)
  assert.equal(pendingCap.outputDigest, null)

  // #11: Compact durableHistory with includeSnapshots:false and valueId returns empty snapshots/captures & filtered corrections!
  const compactHist = (await ws.call('durableHistory', {
    id: job.id,
    valueId: 'v-year',
    includeSnapshots: false,
  })) as any
  assert.deepEqual(compactHist.snapshots, [])
  assert.deepEqual(compactHist.captures, [])
  assert.equal(compactHist.corrections.length, 1)
  assert.equal(compactHist.corrections[0].valueId, 'v-year')

  // #3: Legacy resume rejects with selection_pending when pendingSelection is staged and preserves pendingSelection!
  const head = (await ws.call('durableRead', { id: job.id })) as any
  const staged = (await ws.call('durableSaveSelection', {
    id: job.id,
    expectedVersion: head.controlVersion,
    schemaRevisionId: schemaInit.id,
  })) as any
  await assert.rejects(
    () => ws.call('resume', { id: job.id, confirmedUnknown: true }),
    /selection_pending/,
  )
  assert.equal(q.get(job.id).pendingSelection, staged.selectionId)

  // #10: On a clean document, durablePage and durableHistory omit bulky candidate.sourceContext!
  const cleanDir = mkdtempSync(join(tmpdir(), 'free-p2-r1-clean-'))
  const cleanRoot = join(cleanDir, 'private')
  mkdirSync(cleanRoot, { recursive: true })
  const cleanDb = new DatabaseSync(join(cleanRoot, 'archive.sqlite'))
  migrate(cleanDb)
  const cleanQ = new Queue(cleanDb)
  const cleanPdf = join(cleanDir, 'Clean.pdf')
  writeFileSync(cleanPdf, Buffer.from('%PDF-1.6\nclean bytes\n%%EOF'))
  const cleanLib = new Library(cleanQ, cleanRoot, makeRichParse('Alpine Flora clean paragraph'))
  t.after(() => {
    if (cleanDb.isOpen) cleanDb.close()
    rmSync(cleanDir, { recursive: true, force: true })
  })
  const cleanConns = new Connections(cleanQ, cleanRoot)
  const cleanEng = new Engine(cleanQ, cleanLib, async () => ({ finished: new Promise<void>(() => {}), control() {} }))
  const cleanWs = new Workspace(cleanQ, cleanLib, cleanConns, cleanEng, new Reviews(cleanQ), async () => {}, render, async () => ({ ready: true }))
  const cleanProj = cleanLib.create('Clean')
  const cleanSrc = await cleanLib.importPDF(cleanProj.id, cleanPdf)
  const cleanTarget = await cleanConns.add({ provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-clean', remember: false })
  cleanConns.assign({ extract: cleanTarget.id, chat: cleanTarget.id, schema: cleanTarget.id })
  const cleanSch = (await cleanWs.call('initializeSchemaRevision', {
    projectId: cleanProj.id,
    name: 'Clean Sch',
    definition: { recordScope: 'document', recordDescription: 'Doc', schemaNodes: [titleField] },
  })) as { id: string }
  const cleanSel = randomUUID()
  const cleanJob = cleanQ.admit(randomUUID(), {
    projectId: cleanProj.id,
    sourceRevisionId: cleanSrc.id,
    documentId: cleanSrc.documentId,
    sourceName: cleanSrc.name,
    sourceSha256: cleanSrc.sha256,
    sourceDigest: cleanSrc.digest,
    generation: cleanSrc.generation,
    incompletePages: [],
    schemaRevisionId: cleanSch.id,
    schema: { recordScope: 'document', recordDescription: 'Doc', schemaNodes: [titleField] },
    selectionId: cleanSel,
    target: cleanTarget,
    model: cleanTarget.model,
    options: { strategy: 'article' },
    strategy: 'ARTICLE',
    mode: 'single',
  })
  cleanQ.publish(
    cleanQ.claim()!,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ title: 'Alpine' }],
        values: [
          {
            id: 'v-clean',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: cleanSel,
            schemaRevisionId: cleanSch.id,
            node: titleField,
            modelValue: 'Alpine',
            processing: 'saved',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
        ],
        coverage: { processingComplete: true, sourceGeneration: cleanSrc.generation },
      },
    },
    true,
  )
  // Valid anchor & occurrence succeeds with grounded=true (#9)!
  await cleanWs.call('durableSaveCorrection', {
    id: cleanJob.id,
    valueId: 'v-clean',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Alpine Flora',
    included: true,
    evidence: [{ anchorId: 'a_p1_s0', occurrenceIds: ['o_p1_s0'] }],
  })
  const cleanPage = (await cleanWs.call('durablePage', { id: cleanJob.id })) as any
  assert.equal(cleanPage.values[0].correction.candidate.grounded, true)
  assert.equal('sourceContext' in cleanPage.values[0].correction.candidate, false, 'durablePage must omit bulky sourceContext')
  const cleanHist = (await cleanWs.call('durableHistory', { id: cleanJob.id })) as any
  assert.equal('sourceContext' in cleanHist.corrections[0].candidate, false, 'durableHistory must omit bulky sourceContext')
  // Full sourceContext stays persisted in SQLite for guidance!
  const cleanFb = (await cleanWs.call('durableFeedback', { projectId: cleanProj.id })) as any[]
  assert.ok(cleanFb[0].candidate.sourceContext.includes('Alpine Flora clean paragraph'))
})

test('P2 Round 1 fixes #13, #14, #17: advanced extraction method options, model target switch via Change inputs, and P1 chat compatible-correction alignment', async (t) => {
  const { db, q, lib, connections, engine, reviews, project, source, target, schemaInit, catalogInit, admitAndPublish } =
    await setupWorkspace(t)
  // Custom Workspace with mock `send` so we can verify P1 chat proposeCorrections (#17)!
  const capturedChatRequests: any[] = []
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
    async (_cfg, req) => {
      capturedChatRequests.push(req)
      return {
        text: JSON.stringify({
          reply: 'Updating title back to Gamma.',
          items: [{ scope: 'value', value: 'v1', desired: 'Gamma', from: 'message', about: 'Change title to Gamma' }],
        }),
        inputTokens: 100,
        outputTokens: 30,
      }
    },
  )

  // Add a second saved connection for #14!
  const target2 = await connections.add({
    provider: 'openai',
    model: 'gpt-4.1',
    apiKey: 'sk-second-model-key',
    remember: false,
  })

  // #13 & #14: Catalog extraction stages advanced unified overrides + switches target to target2!
  const catRun = admitAndPublish({
    schemaRevisionId: catalogInit.id,
    def: catalogDef,
    values: [
      {
        id: 'v-cat',
        recordId: 'rec-0',
        fieldId: 'f-title',
        path: ['records', 0, 'title'],
        node: titleField,
        modelValue: 'Entry 1',
        processing: 'saved',
        grounding: 'ungrounded',
        lineage: [],
        evidence: [],
      },
    ],
    endState: 'paused',
  })
  const catHead0 = (await ws.call('durableRead', { id: catRun.jobId })) as any
  const stagedCat = (await ws.call('durableSaveSelection', {
    id: catRun.jobId,
    expectedVersion: catHead0.controlVersion,
    schemaRevisionId: catalogInit.id,
    target: target2,
    method: {
      models: { fields: target2.id, reasoning: target2.id },
      settings: {
        unified: {
          defaults: 12,
          overlap: 2,
          candidates: 16,
          headings: false,
          input_tokens: 8192,
          output_tokens: 2048,
        },
      },
    },
    startPage: 3,
    catalogConcurrency: 2,
  })) as any
  const adoptedCat = (await ws.call('durableAdoptSelection', {
    id: catRun.jobId,
    expectedVersion: stagedCat.controlVersion,
    selectionId: stagedCat.selectionId,
    reprocessValueIds: [],
  })) as any

  const catAfter = (await ws.call('durableRead', { id: catRun.jobId })) as any
  assert.equal(catAfter.selection.target.id, target2.id)
  assert.equal(catAfter.selection.target.model, 'gpt-4.1')
  assert.equal(catAfter.selection.resolved.startPage, 3)
  assert.equal(catAfter.selection.resolved.catalogConcurrency, 2)
  assert.deepEqual(catAfter.selection.method.settings, {
    unified: {
      defaults: 12,
      input_tokens: 8192,
      output_tokens: 2048,
      overlap: 2,
      candidates: 16,
      headings: false,
      entry_version: 13,
      document_links: 'lexical',
    },
  })
  assert.equal(supportedOptions('CATALOG', q.get(catRun.jobId).inputs.options), true)
  assert.equal(q.get(catRun.jobId).inputs.replayKeyVersion, 3)

  // Round 2 #3: Resuming when adopted target (`target2`) differs from live `extract` role (`target`)
  // MUST require `confirmedOriginalTarget: true` (never bypass consent merely because ordinal > 1)!
  await assert.rejects(
    () =>
      ws.call('durableCommand', {
        id: catRun.jobId,
        commandId: randomUUID(),
        expectedVersion: adoptedCat.controlVersion,
        action: 'resume',
      }),
    /connection_changed/,
  )
  const resumed = (await ws.call('durableCommand', {
    id: catRun.jobId,
    commandId: randomUUID(),
    expectedVersion: adoptedCat.controlVersion,
    action: 'resume',
    confirmedOriginalTarget: true,
  })) as any
  assert.ok(resumed.status === 'QUEUED' || resumed.status === 'RUNNING')
  // Stop so we can run Article test on the same source.
  const stopHead = (await ws.call('durableRead', { id: catRun.jobId })) as any
  await ws.call('durableCommand', {
    id: catRun.jobId,
    commandId: randomUUID(),
    expectedVersion: stopHead.controlVersion,
    action: 'stop',
  })
  await engine.idle()

  // Invalid overlap is rejected even when changing to a supported bounded Article method.
  const artRun = admitAndPublish({
    schemaRevisionId: schemaInit.id,
    def: articleDef,
    values: [
      {
        id: 'v-title',
        recordId: 'rec-0',
        fieldId: 'f-title',
        path: ['records', 0, 'title'],
        node: titleField,
        modelValue: 'Alpha',
        processing: 'saved',
        grounding: 'ungrounded',
        lineage: [],
        evidence: [],
      },
    ],
    endState: 'paused',
  })
  const artHead0 = (await ws.call('durableRead', { id: artRun.jobId })) as any
  await assert.rejects(
    () =>
      ws.call('durableSaveSelection', {
        id: artRun.jobId,
        expectedVersion: artHead0.controlVersion,
        schemaRevisionId: schemaInit.id,
        method: {
          models: null,
          settings: {
            article: {
              context: 'bounded',
              context_tokens: 12288,
              overlap_passages: 3,
              grounding: 'semantic',
            },
          },
        },
      }),
    /selection_invalid/,
  )

  // #17: Researcher edits 'Alpha' -> 'Beta'; later snapshot changes modelValue from 'Alpha' -> 'Gamma'.
  // P2 durablePage keeps 'Beta' compatible, so P1 chat proposeCorrections sees 'Beta' and accepts changing 'Beta' -> 'Gamma'!
  await ws.call('durableSaveCorrection', {
    id: artRun.jobId,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Beta',
    included: true,
    evidence: [],
  })
  // Publish snapshot v2 where model reading changed from 'Alpha' to 'Gamma'!
  const artSelId = q.get(artRun.jobId).inputs.selectionId
  q.resume(artRun.jobId)
  const artClaim2 = q.claim()!
  q.publish(
    artClaim2,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ title: 'Gamma' }],
        values: [
          {
            id: 'v-title',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: artSelId,
            schemaRevisionId: schemaInit.id,
            node: titleField,
            modelValue: 'Gamma',
            processing: 'saved',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
        ],
        coverage: { processingComplete: true, sourceGeneration: source.generation },
      },
    },
    true,
  )
  const v2Page = (await ws.call('durablePage', { id: artRun.jobId, snapshotVersion: 2 })) as any
  assert.equal(v2Page.values[0].correction?.decision.value, 'Beta')

  const proposed = (await ws.call('proposeCorrections', {
    projectId: project.id,
    extractionId: artRun.jobId,
    snapshotVersion: 2,
    instruction: 'Change title to Gamma',
    operationId: randomUUID(),
  })) as any
  assert.equal(proposed.corrections.length, 1, 'P1 chat must NOT drop Beta -> Gamma as a no-op')
  assert.equal(proposed.corrections[0].value, 'Gamma')
  assert.equal(proposed.corrections[0].expectedRevision, 1)
})

test('P2 Round 2 fixes #4 (v5 carry-forward), #9 (tainted sourceContext compatibility), #11 (Technical History), #12 (retained selectionId), and #18 (budget caps & Article options)', async (t) => {
  const { q, ws, connections, source, schemaInit, catalogInit, admitAndPublish } = await setupWorkspace(t)

  // Add an openai-compatible target (contextTokens: 32768, maxTokens: 8192) for #18 budget cap checks!
  const compatTarget = await connections.add({
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:19877/v1',
    model: 'local-32k',
  })

  // --- #18: Catalog token budget caps & Article supported/unsupported options ---
  const catJob = admitAndPublish({
    schemaRevisionId: catalogInit.id,
    def: catalogDef,
    values: [
      {
        id: 'v-c1',
        recordId: 'rec-0',
        fieldId: 'f-title',
        path: ['records', 0, 'title'],
        node: titleField,
        modelValue: 'One',
        processing: 'saved',
        grounding: 'ungrounded',
        lineage: [],
        evidence: [],
      },
    ],
    endState: 'paused',
  })
  const catHead = (await ws.call('durableRead', { id: catJob.jobId })) as any
  // output_tokens: 16384 exceeds connection maxTokens (8192) -> selection_invalid!
  await assert.rejects(
    () =>
      ws.call('durableSaveSelection', {
        id: catJob.jobId,
        expectedVersion: catHead.controlVersion,
        schemaRevisionId: catalogInit.id,
        target: compatTarget,
        method: { models: null, settings: { unified: { defaults: 12, output_tokens: 16384 } } },
      }),
    /selection_invalid/,
  )
  // input_tokens + output_tokens exceeding 32768 on compatible connection -> selection_invalid!
  await assert.rejects(
    () =>
      ws.call('durableSaveSelection', {
        id: catJob.jobId,
        expectedVersion: catHead.controlVersion,
        schemaRevisionId: catalogInit.id,
        target: compatTarget,
        method: { models: null, settings: { unified: { defaults: 12, input_tokens: 24577, output_tokens: 8192 } } },
      }),
    /selection_invalid/,
  )
  // input_tokens + default reserve (4096) exceeding 32768 -> selection_invalid!
  await assert.rejects(
    () =>
      ws.call('durableSaveSelection', {
        id: catJob.jobId,
        expectedVersion: catHead.controlVersion,
        schemaRevisionId: catalogInit.id,
        target: compatTarget,
        method: { models: null, settings: { unified: { defaults: 12, input_tokens: 28673 } } },
      }),
    /selection_invalid/,
  )
  // Exact boundary (24576 + 8192 = 32768) succeeds!
  const okCompat = (await ws.call('durableSaveSelection', {
    id: catJob.jobId,
    expectedVersion: catHead.controlVersion,
    schemaRevisionId: catalogInit.id,
    target: compatTarget,
    method: { models: null, settings: { unified: { defaults: 12, input_tokens: 24576, output_tokens: 8192 } } },
  })) as any
  assert.ok(okCompat.selectionId)
  // Discard staged selection, then test saving 60,000 input_tokens on OpenAI (128k) and rejecting switch to compatTarget (32k)!
  const disc = (await ws.call('durableCommand', {
    id: catJob.jobId,
    commandId: randomUUID(),
    expectedVersion: okCompat.controlVersion,
    action: 'discard',
  })) as any
  const staged60k = (await ws.call('durableSaveSelection', {
    id: catJob.jobId,
    expectedVersion: disc.controlVersion,
    schemaRevisionId: catalogInit.id,
    method: { models: null, settings: { unified: { defaults: 12, input_tokens: 60000, output_tokens: 4096 } } },
  })) as any
  const adopted60k = (await ws.call('durableAdoptSelection', {
    id: catJob.jobId,
    expectedVersion: staged60k.controlVersion,
    selectionId: staged60k.selectionId,
    reprocessValueIds: [],
  })) as any
  await assert.rejects(
    () =>
      ws.call('durableSaveSelection', {
        id: catJob.jobId,
        expectedVersion: adopted60k.controlVersion,
        schemaRevisionId: catalogInit.id,
        target: compatTarget,
      }),
    /selection_invalid/,
  )
  await ws.call('durableCommand', {
    id: catJob.jobId,
    commandId: randomUUID(),
    expectedVersion: adopted60k.controlVersion,
    action: 'stop',
  })

  // --- #4 (v5 runtime), #9 (tainted sourceContext compatibility), #11 (Technical History), #12 (retained selectionId) ---
  const tableField = {
    id: 'f-items',
    name: 'items',
    type: 'array' as const,
    children: [{ id: 'c-code', name: 'code', type: 'string' as const }],
  }
  const combinedDef = {
    recordScope: 'document' as const,
    recordDescription: 'Combined doc',
    schemaNodes: [titleField, tableField],
  }
  const combinedSch = (await ws.call('initializeSchemaRevision', {
    projectId: q.get(catJob.jobId).inputs.projectId,
    name: 'Combined R2 Schema',
    definition: combinedDef,
  })) as { id: string }

  const k1 = '1'.repeat(64)
  const k2 = '2'.repeat(64)
  const promptDigest1 = 'a'.repeat(64)
  const promptDigest2 = 'b'.repeat(64)
  const promptDigest3 = 'c'.repeat(64)
  const sel1 = randomUUID()
  const authUrl = 'https://bob:secret@proxy.example.org/v1'
  const runJob = q.admit(randomUUID(), {
    projectId: q.get(catJob.jobId).inputs.projectId,
    sourceRevisionId: source.id,
    documentId: source.documentId,
    sourceName: source.name,
    sourceSha256: source.sha256,
    sourceDigest: source.digest,
    generation: source.generation,
    incompletePages: [],
    schemaRevisionId: combinedSch.id,
    schema: combinedDef,
    selectionId: sel1,
    target: q.get(catJob.jobId).inputs.target,
    model: q.get(catJob.jobId).inputs.model,
    options: {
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
    },
    strategy: 'ARTICLE',
    mode: 'single',
  })
  // Attempt A1 publishes v1 with k1 (including tainted modelValue on v-title + table v-items).
  const attempt1 = q.claim()!
  const attempt1Id = attempt1.attempt!
  const makeTableVal = (sel: string, rows: Array<{ code: string }>) => ({
    id: 'v-items',
    recordId: 'rec-0',
    fieldId: 'f-items',
    path: ['records', 0, 'items'],
    selectionId: sel,
    schemaRevisionId: combinedSch.id,
    node: tableField,
    modelValue: rows,
    processing: 'saved' as const,
    grounding: 'ungrounded' as const,
    lineage: [],
    evidence: [],
  })
  q.publish(
    attempt1,
    1,
    {
      answers: {
        [k1]: {
          text: '{"title":"Alpha"}',
          inputTokens: 100,
          outputTokens: 20,
          promptDigest: promptDigest1,
          stage: 'record',
          request: { examples: [], omissions: [], budget: { counted: 100, context: 128000, reserve: 8192 } },
        },
      },
      snapshot: {
        records: [{ title: `Alpha ${authUrl}`, items: [{ code: 'X1' }, { code: 'Y1' }] }],
        values: [
          {
            id: 'v-title',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: sel1,
            schemaRevisionId: combinedSch.id,
            node: titleField,
            modelValue: `Alpha ${authUrl}`,
            processing: 'saved',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
          makeTableVal(sel1, [{ code: 'X1' }, { code: 'Y1' }]),
        ],
        coverage: { processingComplete: false, sourceGeneration: source.generation },
      },
    },
    false,
  )
  q.command(runJob.id, 'PAUSE')
  q.finish(attempt1)

  // #9: Clean edit on v-title whose modelValue contains an auth URL -> sourceContext=null, included=0, NO auth URL!
  const cleanEdit = (await ws.call('durableSaveCorrection', {
    id: runJob.id,
    valueId: 'v-title',
    snapshotVersion: 1,
    expectedRevision: 0,
    action: 'EDITED',
    value: 'Beta',
    included: true,
    evidence: [],
  })) as any
  assert.equal(cleanEdit.included, false)

  // #4 (v5 runtime): Edit cell 0 of v-items on snapshot 1!
  await ws.call('durableSaveCellApproval', {
    id: runJob.id,
    valueId: 'v-items',
    snapshotVersion: 1,
    expectedRevision: 0,
    path: ['records', 0, 'items', 0, 'code'],
    value: 'X1-edited',
  })

  // Pause & Resume within SAME selection sel1 -> Attempt A2 publishes v2 adding k2 while keeping k1!
  q.resume(runJob.id)
  const attempt2 = q.claim()!
  const attempt2Id = attempt2.attempt!
  assert.notEqual(attempt1Id, attempt2Id)
  q.publish(
    attempt2,
    1,
    {
      answers: {
        [k1]: {
          text: '{"title":"Alpha"}',
          inputTokens: 100,
          outputTokens: 20,
          promptDigest: promptDigest1,
          stage: 'record',
          request: { examples: [], omissions: [], budget: { counted: 100, context: 128000, reserve: 8192 } },
        },
        [k2]: {
          text: '{"items":[{"code":"X1"},{"code":"Y1"}]}',
          inputTokens: 110,
          outputTokens: 30,
          promptDigest: promptDigest2,
          stage: 'record',
          request: { examples: [], omissions: [], budget: { counted: 110, context: 128000, reserve: 8192 } },
        },
      },
      snapshot: {
        records: [{ title: `Alpha ${authUrl}`, items: [{ code: 'X1' }, { code: 'Y1' }] }],
        values: [
          {
            id: 'v-title',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: sel1,
            schemaRevisionId: combinedSch.id,
            node: titleField,
            modelValue: `Alpha ${authUrl}`,
            processing: 'saved',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
          makeTableVal(sel1, [{ code: 'X1' }, { code: 'Y1' }]),
        ],
        coverage: { processingComplete: false, sourceGeneration: source.generation },
      },
    },
    false,
  )
  q.command(runJob.id, 'PAUSE')
  q.finish(attempt2)

  // H2 (ADR 0049): Cell edits and approvals belong strictly to their named snapshot.
  // Snapshot 2 MUST NOT carry forward snapshot 1's cell 0 edit, MUST NOT allow finalization without
  // renewing cell 0, and MUST export snapshot 2's raw cell 0 value rather than snapshot 1's edit.
  const page1Still = (await ws.call('durablePage', { id: runJob.id, snapshotVersion: 1 })) as any
  const items1Still = page1Still.values.find((v: any) => v.id === 'v-items')
  assert.deepEqual(items1Still.editedCells, [{ path: ['records', 0, 'items', 0, 'code'], value: 'X1-edited' }])

  const page2Before = (await ws.call('durablePage', { id: runJob.id, snapshotVersion: 2 })) as any
  const items2Before = page2Before.values.find((v: any) => v.id === 'v-items')
  assert.deepEqual(items2Before.editedCells ?? [], [])
  assert.deepEqual(items2Before.approvedCells ?? [], [])
  assert.equal(items2Before.correction, null)
  assert.equal(page2Before.reviewCounts.toCheck, 1)

  await ws.call('durableSaveCellApproval', {
    id: runJob.id,
    valueId: 'v-items',
    snapshotVersion: 2,
    expectedRevision: 1,
    path: ['records', 0, 'items', 1, 'code'],
    approved: true,
  })
  const page2After = (await ws.call('durablePage', { id: runJob.id, snapshotVersion: 2 })) as any
  const items2After = page2After.values.find((v: any) => v.id === 'v-items')
  assert.deepEqual(items2After.editedCells ?? [], [])
  assert.deepEqual(items2After.approvedCells, [['records', 0, 'items', 1, 'code']])
  assert.equal(items2After.correction?.decision.action, 'PENDING')
  assert.equal(page2After.reviewCounts.toCheck, 1)
  await assert.rejects(
    () => ws.call('durableFinalize', { id: runJob.id, snapshotVersion: 2, feedbackVersion: page2After.feedbackVersion }),
    /unreviewed_values/,
  )
  const snap2ExportB64 = (await ws.call('export', {
    id: runJob.id,
    snapshotVersion: 2,
    feedbackVersion: page2After.feedbackVersion,
    format: 'json',
    filename: 'snap2.json',
  })) as string
  const snap2Export = JSON.parse(Buffer.from(snap2ExportB64, 'base64').toString('utf8'))
  assert.deepEqual(snap2Export.records[0].items, [{ code: 'X1' }, { code: 'Y1' }])

  // Only a bounded source can have overlapping passages. Structured rendering itself is supported.
  const headForArt = (await ws.call('durableRead', { id: runJob.id })) as any
  await assert.rejects(
    () =>
      ws.call('durableSaveSelection', {
        id: runJob.id,
        expectedVersion: headForArt.controlVersion,
        schemaRevisionId: combinedSch.id,
        method: { models: null, settings: { article: { context: 'full', overlap_passages: 1, grounding: 'semantic', rendering: 'structured' } } },
      }),
    /selection_invalid/,
  )
  const stagedArt = (await ws.call('durableSaveSelection', {
    id: runJob.id,
    expectedVersion: headForArt.controlVersion,
    schemaRevisionId: combinedSch.id,
    method: { models: null, settings: { article: { context: 'full', grounding: 'semantic', grounding_overflow: null } } },
  })) as any
  const adoptedArt = (await ws.call('durableAdoptSelection', {
    id: runJob.id,
    expectedVersion: stagedArt.controlVersion,
    selectionId: stagedArt.selectionId,
    reprocessValueIds: ['v-title'],
  })) as any
  const sel2 = adoptedArt.selectionId

  // Attempt A3 under sel2 reprocesses v-title (model changes from tainted Alpha -> clean 'Gamma', same unit key k1,
  // DIFFERENT promptDigest3 with guidance!) while RETAINING v-items from sel1!
  q.resume(runJob.id)
  const attempt3 = q.claim()!
  const attempt3Id = attempt3.attempt!
  q.publish(
    attempt3,
    1,
    {
      answers: {
        [k1]: {
          text: '{"title":"Gamma"}',
          inputTokens: 150,
          outputTokens: 22,
          promptDigest: promptDigest3,
          stage: 'record',
          request: {
            examples: [{ id: 'g-1', fieldId: 'f-title', meaning: 'm', value: 'Beta', grounded: false }],
            omissions: [],
            budget: { counted: 150, context: 128000, reserve: 8192 },
          },
        },
      },
      snapshot: {
        records: [{ title: 'Gamma', items: [{ code: 'X1' }, { code: 'Y1' }] }],
        values: [
          {
            id: 'v-title',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: sel2,
            schemaRevisionId: combinedSch.id,
            node: titleField,
            modelValue: 'Gamma',
            processing: 'saved',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
          makeTableVal(sel1, [{ code: 'X1' }, { code: 'Y1' }]),
        ],
        coverage: { processingComplete: true, sourceGeneration: source.generation },
      },
    },
    true,
  )

  // #9: Clean edit 'Beta' (saved with sourceContext=null due to tainted Alpha) MUST stay compatible when model outputs 'Gamma'!
  const page3 = (await ws.call('durablePage', { id: runJob.id, snapshotVersion: 3 })) as any
  const title3 = page3.values.find((v: any) => v.id === 'v-title')
  assert.equal(title3.correctionCompatibility, 'compatible')
  assert.equal(title3.correction?.decision.value, 'Beta')

  // #12: Correcting retained value v-items (produced by sel1, retained on sel2 snapshot 3) MUST attribute selectionId === sel1!
  await ws.call('durableSaveCorrection', {
    id: runJob.id,
    valueId: 'v-items',
    snapshotVersion: 3,
    expectedRevision: 2,
    action: 'APPROVED',
    included: false,
    evidence: [],
  })
  const page3After = (await ws.call('durablePage', { id: runJob.id, snapshotVersion: 3 })) as any
  const items3After = page3After.values.find((v: any) => v.id === 'v-items')
  assert.equal(items3After.correction?.selectionId, sel1, 'correction on retained value must attribute producing selection sel1 (#12)')

  // #11: Technical History captures MUST:
  // - preserve attempt1Id for k1 and attempt2Id for k2 across Pause/Resume in sel1,
  // - NOT deduplicate reprocessed k1 in sel2 (attempt3Id),
  // - report distinct guidance-aware promptDigests (promptDigest1 vs promptDigest3) as inputDigest,
  // - expose request.examples on the guided call!
  const hist3 = (await ws.call('durableHistory', { id: runJob.id })) as any
  assert.equal(hist3.captures.length, 3, `expected 3 distinct captures, got ${hist3.captures.length}`)
  const capSel1K1 = hist3.captures.find((c: any) => c.selectionId === sel1 && c.descriptor?.unitKey === k1)
  const capSel1K2 = hist3.captures.find((c: any) => c.selectionId === sel1 && c.descriptor?.unitKey === k2)
  const capSel2K1 = hist3.captures.find((c: any) => c.selectionId === sel2 && c.descriptor?.unitKey === k1)
  assert.ok(capSel1K1 && capSel1K2 && capSel2K1)
  assert.equal(capSel1K1.attemptId, attempt1Id, 'k1 must keep original pre-pause attempt1Id')
  assert.equal(capSel1K2.attemptId, attempt2Id, 'k2 must keep post-resume attempt2Id')
  assert.equal(capSel2K1.attemptId, attempt3Id, 'reprocessed k1 must keep attempt3Id')
  assert.notEqual(capSel1K1.id, capSel2K1.id, 'reprocessed same-key calls must have distinct capture IDs')
  assert.equal(capSel1K1.inputDigest, promptDigest1)
  assert.equal(capSel2K1.inputDigest, promptDigest3)
  assert.notEqual(capSel1K1.outputDigest, capSel2K1.outputDigest)
  assert.equal(capSel2K1.request?.examples?.length, 1)
  assert.equal(hist3.corrections.at(-1).selectionId, sel1, 'durableHistory correction must also attribute sel1 (#12)')
})
