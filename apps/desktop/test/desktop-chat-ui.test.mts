import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SavedSchemaDefinition } from 'extraction/schema'
import type { SchemaRevision } from '../../studio/shared/schemaRevision.contract'
import { createSchemaEditorController } from '../../studio/src/currentSchemaRevision'
import type { DesktopWorkspaceState } from '../ui/session.ts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const {
  createDesktopSchemaPersistence,
  normalizeSchemaRevision,
  normalizeSchemaRevisionSummary,
} = await import('../ui/desktopSchema.ts')
const {
  bytesToBase64,
  desktopGenerateSchema,
  desktopPreviewWorkbook,
  desktopProjectChatTransport,
  desktopResultCorrectionsTransport,
  desktopSchemaChatTransport,
  normalizeProjectChatList,
  normalizeResultCorrectionProposal,
  runCancellableOperation,
} = await import('../ui/desktopChat.ts')
const { buildShellDirectory } = await import('../ui/Shell.tsx')
const { default: ErrorBoundary } = await import('../ui/ErrorBoundary.tsx')
const {
  buildDesktopProjectGuide,
  computeRunAvailability,
  resolveOpenRevision,
} = await import('../ui/Inspector.tsx')
const { default: Project, pendingBatchSources } = await import('../ui/Project.tsx')
const { default: ApproveSchemaDialog } = await import('../../studio/src/projectContexts/ApproveSchemaDialog')
const { explain, Session } = await import('../ui/session.ts')

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const DOC_ID = '22222222-2222-4222-8222-222222222222'
const SRC_REV_1 = '33333333-3333-4333-8333-333333333333'
const SRC_REV_2 = '33333333-3333-4333-8333-333333333334'
const SCHEMA_ID = '44444444-4444-4444-8444-444444444444'
const REV_1 = '55555555-5555-4555-8555-555555555551'
const REV_2 = '55555555-5555-4555-8555-555555555552'

test('desktopSchema persistence wires initialize, append with baseRevisionId, conflict recovery, and readRevision', async () => {
  const calls: Array<{ method: string; params: unknown }> = []
  let failConflict = false

  const rev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'suggestion',
    createdAt: '2026-12-17T10:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'One archival record.',
    recordScope: 'records',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
  }
  const rev2: SchemaRevision = {
    ...rev1,
    schemaRevisionId: REV_2,
    revisionNumber: 2,
    origin: 'researcher-edit',
    schemaNodes: [
      { id: 'f-title', name: 'title', type: 'string' },
      { id: 'f-year', name: 'year', type: 'integer' },
    ],
  }

  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    calls.push({ method, params })
    if (method === 'initializeSchemaRevision') return rev1 as T
    if (method === 'appendSchemaRevision') {
      if (failConflict) throw Error('revision_conflict')
      return rev2 as T
    }
    if (method === 'listSchemaRevisions') {
      return [{ ...rev2, summary: 'Edited template' }, { ...rev1, summary: 'Generated template' }] as T
    }
    if (method === 'listExtractionSchemas') {
      return [{
        id: SCHEMA_ID,
        projectContextId: PROJECT_ID,
        name: 'Archival Template',
        createdAt: rev1.createdAt,
        latestRevisionId: REV_2,
        latestRevisionNumber: 2,
        latestOrigin: 'researcher-edit',
        latestSummary: 'Edited template',
        latestCreatedAt: rev2.createdAt,
        latestStabilisedAt: null,
        latestFieldCount: 2,
        hasStabilisedRevision: false,
        extractionCount: 0,
      }] as T
    }
    if (method === 'getSchemaRevision') {
      const id = (params as { schemaRevisionId: string }).schemaRevisionId
      return (id === REV_1 ? rev1 : rev2) as T
    }
    throw Error(`unexpected_${method}`)
  }

  const persistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: null,
    debounceMs: 1,
    invoke,
  })
  const controller = createSchemaEditorController(persistence, {
    readRevision: (id, signal) => persistence.getRevision(id, signal),
  })

  // Initialize revision 1 via confirmDefinition after choosing recordScope.
  controller.setRecordScope('records')
  await controller.confirmDefinition({
    recordDescription: rev1.recordDescription,
    schemaNodes: rev1.schemaNodes,
  })
  assert.equal(controller.snapshot().extractableSchemaRevisionId, REV_1)
  assert.equal(calls.find(c => c.method === 'initializeSchemaRevision') !== undefined, true)

  // Inline edit -> flush sends appendSchemaRevision with baseRevisionId = REV_1 and inherited recordScope.
  controller.commit(
    nodes => [...nodes, { id: 'f-year', name: 'year', type: 'integer' }],
    'Added year',
  )
  const saved = await controller.flush()
  assert.equal(saved?.schemaRevisionId, REV_2)
  const appendCall = calls.find(c => c.method === 'appendSchemaRevision')
  assert.ok(appendCall)
  assert.equal((appendCall.params as { baseRevisionId: string }).baseRevisionId, REV_1)
  assert.equal((appendCall.params as { definition: SavedSchemaDefinition }).definition.recordScope, 'records')

  // readRevision seam reads historical revision via Desktop IPC.
  const loadedRev1 = await controller.readRevision!(REV_1)
  assert.equal(loadedRev1.schemaRevisionId, REV_1)

  // revision_conflict maps to SchemaRevisionConflictError -> conflict save state.
  failConflict = true
  controller.commit(
    nodes => [...nodes, { id: 'f-place', name: 'place', type: 'string' }],
    'Added place',
  )
  await assert.rejects(() => controller.flush())
  assert.equal(controller.snapshot().save?.status, 'conflict')

  controller.dispose()
})

test('desktopSchema normalizers accept both flat Studio DTO and nested definition shapes', () => {
  const nested = normalizeSchemaRevision({
    id: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 3,
    origin: 'model-edit',
    createdAt: '2026-12-17T12:00:00.000Z',
    approved: true,
    definition: {
      recordDescription: 'Nested record',
      recordScope: 'document',
      schemaNodes: [{ id: 'n1', name: 'author', type: 'string' }],
    },
  })
  assert.equal(nested.schemaRevisionId, REV_1)
  assert.equal(nested.recordScope, 'document')
  assert.equal(nested.stabilisedAt, '2026-12-17T12:00:00.000Z')
  assert.equal(nested.schemaNodes.length, 1)

  const summary = normalizeSchemaRevisionSummary({
    ...nested,
    summary: 'Renamed author',
  })
  assert.equal(summary.summary, 'Renamed author')
  assert.equal(summary.revisionNumber, 3)
})

test('desktopChat: cancellation maps AbortSignal and backend cancelled error to AbortError and invokes cancelOperation', async () => {
  const cancelledIds: string[] = []
  const abortController = new AbortController()
  let releasePending!: () => void

  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    if (method === 'cancelOperation') {
      cancelledIds.push((params as { operationId: string }).operationId)
      return undefined as T
    }
    await new Promise<void>(resolve => { releasePending = resolve })
    return { ok: true } as T
  }

  const opId = 'op-abort-1'
  const promise = runCancellableOperation(invoke, opId, abortController.signal, () => invoke('schemaChat', { operationId: opId }))
  abortController.abort()
  await assert.rejects(promise, (err: unknown) => err instanceof Error && err.name === 'AbortError')
  assert.deepEqual(cancelledIds, [opId])
  releasePending()

  // Backend returning Error('cancelled') also maps cleanly to AbortError.
  await assert.rejects(
    runCancellableOperation(invoke, 'op-backend-cancel', undefined, async () => { throw Error('cancelled') }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  )
})

test('desktopChat: projectChat, schemaChat, resultCorrections (multi-value revision advancement), previewWorkbook, and generateSchema', async () => {
  const calls: Array<{ method: string; params: unknown }> = []
  let currentProjectRevision = 4
  const pageValues = [
    { id: 'v1', correction: { revision: 0, decision: { action: 'PENDING' } } },
    { id: 'v2', correction: null },
  ]

  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    calls.push({ method, params })
    if (method === 'listProjectChat') {
      return [
        { id: 'e1', entry: { kind: 'message', role: 'user', text: 'Hello' } },
        { kind: 'message', role: 'assistant', text: 'Hi there' },
      ] as T
    }
    if (
      method === 'appendProjectChat'
      || method === 'removeProjectChatEntry'
      || method === 'updateProjectChatProposal'
      || method === 'clearProjectChat'
      || method === 'cancelOperation'
    ) {
      return undefined as T
    }
    if (method === 'schemaChat') {
      return { kind: 'answer', answer: 'Page 2 lists three entries.' } as T
    }
    if (method === 'editSchema') {
      return { status: 'answered', answer: 'Already covered.' } as T
    }
    if (method === 'proposeCorrections') {
      return {
        extractionId: 'job-1',
        snapshotVersion: 1,
        reply: 'Updated two fields.',
        dropped: [],
        corrections: [
          { valueId: 'v1', label: 'Record 1 · year', action: 'EDITED', current: 1840, value: 1845, expectedRevision: 0, reason: 'typo' },
          { valueId: 'v2', label: 'Record 1 · note', action: 'REJECTED', current: 'bad', expectedRevision: 0, reason: 'wrong' },
        ],
      } as T
    }
    if (method === 'review') {
      return { version: 1, revision: currentProjectRevision, finalized: false, remaining: 2, values: pageValues } as unknown as T
    }
    if (method === 'decide') {
      const p = params as { revision: number }
      assert.equal(p.revision, currentProjectRevision, 'decide must send latest monotonic project revision')
      currentProjectRevision += 1
      return { version: 1, revision: currentProjectRevision, finalized: false, remaining: 1, values: pageValues } as unknown as T
    }
    if (method === 'previewSchemaImport') {
      return { worksheets: ['Sheet1'], columns: [] } as T
    }
    if (method === 'generateSchema') {
      return {
        definition: {
          recordDescription: 'Catalog entry',
          recordScope: 'records',
          schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: 'Main heading' }],
        },
        summary: 'Generated from 1 document',
        sourceCoverage: {
          complete: false,
          sourceCharacters: 100000,
          omitted: [{ page: 3, start: 1000, end: 2000 }],
        },
      } as T
    }
    throw Error(`unexpected_${method}`)
  }

  // 1. Project chat transport
  const chatLog = desktopProjectChatTransport(invoke)
  const listed = await chatLog.list(PROJECT_ID, new AbortController().signal)
  assert.equal(listed.length, 2)
  assert.equal(listed[0]!.id, 'e1')
  assert.equal(listed[1]!.id, 'stored-1')
  assert.equal(normalizeProjectChatList([{ kind: 'invalid' }]).length, 0)
  await chatLog.append(PROJECT_ID, [{ id: 'e2', entry: { kind: 'message', role: 'user', text: 'Next' } }])
  await chatLog.remove?.(PROJECT_ID, 'e2')
  await chatLog.updateProposal?.(PROJECT_ID, 'e2', 'accepted')
  await chatLog.clear(PROJECT_ID)
  assert.ok(
    calls.some(c =>
      c.method === 'removeProjectChatEntry'
      && (c.params as { projectId: string; entryId: string }).projectId === PROJECT_ID
      && (c.params as { projectId: string; entryId: string }).entryId === 'e2',
    ),
    'remove must persist via removeProjectChatEntry IPC',
  )

  // 2. Schema chat transport
  const chatTransport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => ({ recordDescription: 'One', recordScope: 'document', schemaNodes: [] }),
    hasExtraction: () => true,
    invoke,
  })
  assert.equal(chatTransport.disableRecovery, true)
  const askReply = await chatTransport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'How many entries?',
    new AbortController().signal,
    'op-chat-1',
    [],
    null,
  )
  assert.deepEqual(askReply, { kind: 'answer', answer: 'Page 2 lists three entries.' })

  const editReply = await chatTransport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Rename title',
    new AbortController().signal,
    'op-edit-1',
    [],
    null,
    false,
    null,
  )
  assert.deepEqual(editReply, { status: 'answered', answer: 'Already covered.' })

  // 3. Result corrections transport — multi-value save advances project revision sequentially
  const corrTransport = desktopResultCorrectionsTransport({ projectId: PROJECT_ID, invoke })
  const proposal = await corrTransport.propose(
    { extractionId: 'job-1', snapshotVersion: 1 },
    'Fix record 1',
    new AbortController().signal,
    'op-corr-1',
    [],
    'results',
  )
  assert.equal(proposal.corrections.length, 2)
  for (const c of proposal.corrections) {
    await corrTransport.saveValue(proposal, c)
  }
  assert.equal(currentProjectRevision, 6)

  // Also test alternate { changes, answer, misfitTemplateChange } normalizer fallback.
  const altNormalized = normalizeResultCorrectionProposal(
    { changes: [], answer: 'Need a new field.', misfitTemplateChange: 'Add parish field.' },
    { extractionId: 'job-1', snapshotVersion: 2 },
  )
  assert.equal(altNormalized.reply, 'Need a new field.')
  assert.equal(altNormalized.templateChange, 'Add parish field.')
  assert.equal(altNormalized.snapshotVersion, 2)

  // 4. Preview workbook transport
  const preview = desktopPreviewWorkbook(invoke)
  const sampleFile = new File([new Uint8Array([80, 75, 3, 4])], 'codebook.xlsx')
  const previewed = await preview(sampleFile, 'Sheet1', 1, new AbortController().signal)
  assert.deepEqual(previewed, { worksheets: ['Sheet1'], columns: [] })
  assert.equal(bytesToBase64(new Uint8Array([80, 75, 3, 4])), 'UEsDBA==')
  await assert.rejects(
    preview(new File(['not-xlsx'], 'bad.csv'), null, 1, new AbortController().signal),
    /\.xlsx/,
  )

  // 5. Generate schema adapter converts SavedSchemaDefinition -> template + fieldDescriptions + stamped sourceCoverage and forwards recordScope
  const generated = await desktopGenerateSchema(
    { projectId: PROJECT_ID, sourceRevisionIds: [SRC_REV_1], recordScope: 'records', operationId: 'op-gen-1' },
    invoke,
  )
  const genCall = calls.find(c => c.method === 'generateSchema')
  assert.equal((genCall?.params as { recordScope?: string }).recordScope, 'records')
  assert.deepEqual(generated.template, { _description: 'Catalog entry', title: 'string' })
  assert.deepEqual(generated.fieldDescriptions, [{ path: ['title'], description: 'Main heading' }])
  assert.equal(
    generated.sourceCoverage && !generated.sourceCoverage.complete ? generated.sourceCoverage.sourceRepresentationRevisionId : null,
    SRC_REV_1,
  )
})

test('Shell directory keys tabs and search by stable documentId across source reprocessing', async () => {
  const baseState = {
    projects: [{ id: PROJECT_ID, name: 'Letters', sourceDocumentCount: 1, summary: {} as DesktopWorkspaceState['projects'][number]['summary'] }],
    projectSources: [{ projectId: PROJECT_ID, documentId: DOC_ID, id: SRC_REV_1, name: 'letter.pdf' }],
    sources: [{ id: SRC_REV_1, documentId: DOC_ID, projectId: PROJECT_ID, name: 'letter.pdf', generation: 'g1', sha256: 'a'.repeat(64), digest: 'b'.repeat(64), info: { incompletePages: [] } }],
  }
  const before = buildShellDirectory(baseState)
  assert.equal(before.branches[PROJECT_ID]!.detail.sourceDocuments[0]!.sourceDocumentId, DOC_ID)
  const searchResult = await before.search('letter', 0)
  assert.equal(searchResult.documents[0]!.sourceDocumentId, DOC_ID)

  // After reprocess, source_revision.id changes (SRC_REV_1 -> SRC_REV_2), while documentId stays DOC_ID.
  const after = buildShellDirectory({
    ...baseState,
    projectSources: [{ projectId: PROJECT_ID, documentId: DOC_ID, id: SRC_REV_2, name: 'letter.pdf' }],
    sources: [{ ...baseState.sources[0]!, id: SRC_REV_2 }],
  })
  assert.equal(after.branches[PROJECT_ID]!.detail.sourceDocuments[0]!.sourceDocumentId, DOC_ID)
})

test('ErrorBoundary renders children normally and displays non-destructive recovery UI on error', () => {
  const okHtml = renderToStaticMarkup(
    React.createElement(ErrorBoundary, null, React.createElement('div', null, 'Healthy workspace')),
  )
  assert.match(okHtml, /Healthy workspace/)

  const derived = ErrorBoundary.getDerivedStateFromError(new Error('Unexpected render failure'))
  assert.equal(derived.error?.message, 'Unexpected render failure')

  const instance = new ErrorBoundary({ children: React.createElement('div', null, 'Child') })
  instance.state = derived
  const fallbackHtml = renderToStaticMarkup(instance.render() as React.ReactElement)
  assert.match(fallbackHtml, /Something went wrong/)
  assert.match(fallbackHtml, /local archive and saved work remain safe/)
  assert.match(fallbackHtml, /Unexpected render failure/)
  assert.match(fallbackHtml, /Try again/)
  assert.match(fallbackHtml, /Reload window/)
})

test('desktopSchema persistence isolates reset/template switches and classifies null sourceCoverage as researcher-edit', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const SCHEMA_B = '44444444-4444-4444-8444-444444444445'
  const REV_B1 = '55555555-5555-4555-8555-555555555561'
  const REV_B2 = '55555555-5555-4555-8555-555555555562'
  const REV_FRESH = '55555555-5555-4555-8555-555555555571'

  const revA1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-17T10:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Template A',
    recordScope: 'document',
    schemaNodes: [{ id: 'a1', name: 'title', type: 'string' }],
  }
  const revB1: SchemaRevision = {
    schemaRevisionId: REV_B1,
    extractionSchemaId: SCHEMA_B,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-17T10:01:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Template B',
    recordScope: 'records',
    schemaNodes: [{ id: 'b1', name: 'entry', type: 'string' }],
  }

  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    calls.push({ method, params: params as Record<string, unknown> })
    if (method === 'initializeSchemaRevision') {
      return {
        ...revA1,
        schemaRevisionId: REV_FRESH,
        extractionSchemaId: (params as { extractionSchemaId?: string }).extractionSchemaId ?? '44444444-4444-4444-8444-444444444449',
      } as T
    }
    if (method === 'appendSchemaRevision') {
      return { ...revB1, schemaRevisionId: REV_B2, revisionNumber: 2 } as T
    }
    throw Error(`unexpected_${method}`)
  }

  const persistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: revA1,
    debounceMs: 0,
    invoke,
  })

  // Switch to template B (also at revisionNumber 1): must not collide with template A's rev 1 baseRevisionId.
  const adopted = persistence.reconcile!(revB1, { allowSchemaSwitch: true })
  assert.equal(adopted, 'adopted')
  persistence.edit({ recordDescription: 'Template B updated', schemaNodes: revB1.schemaNodes })
  await persistence.flush()
  const appendCall = calls.find(c => c.method === 'appendSchemaRevision')
  assert.equal(appendCall?.params.extractionSchemaId, SCHEMA_B)
  assert.equal(appendCall?.params.baseRevisionId, REV_B1)

  // Reset clears latestSchemaId & caches; subsequent initialize with sourceCoverage: null (SchemaImport)
  // must NOT reuse SCHEMA_B and must classify origin as 'researcher-edit'.
  persistence.reset!()
  await persistence.initialize({ recordDescription: 'Imported', schemaNodes: [] }, undefined, null)
  const initCall = calls.find(c => c.method === 'initializeSchemaRevision')
  assert.equal(initCall?.params.extractionSchemaId, undefined)
  assert.equal(initCall?.params.origin, 'researcher-edit')
})

test('Inspector run availability keeps apply-run enabled during pending proposal and projectGuide reads persisted job.reviewed & batches', async () => {
  const rev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'suggestion',
    createdAt: '2026-12-17T10:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Record',
    recordScope: 'records',
    schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
  }
  const persistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: rev1,
    debounceMs: 0,
    invoke: async <T>(method: string): Promise<T> => {
      if (method === 'appendSchemaRevision') return { ...rev1, schemaRevisionId: REV_2, revisionNumber: 2 } as T
      throw Error(`unexpected_${method}`)
    },
  })
  const controller = createSchemaEditorController(persistence, {
    initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
    initialRevisionNumber: 1,
    initialExtractableRevisionId: REV_1,
  })
  const proposal = controller.markProposal()

  const duringProposal = computeRunAvailability({
    schemaSnap: controller.snapshot(),
    hasPendingProposal: true,
    hasExtractTarget: true,
    codexUnavailable: false,
    openSourceJob: false,
    savingForRun: false,
    readOnly: false,
    latestActive: false,
  })
  assert.match(duringProposal.extractUnavailableReason ?? '', /proposal/i)
  assert.equal(duringProposal.railRunUnavailableReason, null)
  assert.equal(duringProposal.canRunFromChat, true)

  // Applying the proposal (as chat.apply() does synchronously before run.start()) flushes cleanly via prepareUse().
  const applied = proposal.apply(
    nodes => [...nodes, { id: 'f2', name: 'date', type: 'string' }],
    'Applied chat edit',
  )
  assert.equal('ok' in applied && applied.ok, true)
  const prepared = await controller.prepareUse()
  assert.equal(prepared.schemaRevisionId, REV_2)

  // projectGuide consumes persisted job.reviewed for non-active documents and populates running/completed batches.
  const DOC_2 = '22222222-2222-4222-8222-222222222223'
  const SRC_2 = '33333333-3333-4333-8333-333333333339'
  const target = {
    id: '66666666-6666-4666-8666-666666666666',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  const guide = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources: [
      { id: SRC_REV_1, documentId: DOC_ID, projectId: PROJECT_ID, name: 'a.pdf', generation: 'g1', sha256: 'a'.repeat(64), digest: 'b'.repeat(64), info: { incompletePages: [] } },
      { id: SRC_2, documentId: DOC_2, projectId: PROJECT_ID, name: 'b.pdf', generation: 'g1', sha256: 'c'.repeat(64), digest: 'd'.repeat(64), info: { incompletePages: [] } },
    ],
    jobs: [
      {
        id: '77777777-7777-4777-8777-777777777771',
        documentId: DOC_ID,
        state: 'complete',
        intent: 'RUN',
        version: 1,
        unknown: 0,
        reviewed: true,
        inputs: { mode: 'sample', strategy: 'CATALOG', schemaRevisionId: REV_1, sourceRevisionId: SRC_REV_1, sourceName: 'a.pdf', target },
      },
      {
        id: '77777777-7777-4777-8777-777777777772',
        documentId: DOC_2,
        state: 'running',
        intent: 'RUN',
        version: 0,
        unknown: 0,
        reviewed: false,
        inputs: { mode: 'sample', strategy: 'CATALOG', schemaRevisionId: REV_1, sourceRevisionId: SRC_2, sourceName: 'b.pdf', target },
      },
    ],
    schemas: [{ id: REV_1, extractionSchemaId: SCHEMA_ID, revisionNumber: 1, approved: false, definition: rev1 }],
    extractionSchemas: [{
      id: SCHEMA_ID,
      projectContextId: PROJECT_ID,
      name: 'Catalog Template',
      createdAt: '2026-12-17T10:00:00.000Z',
      latestRevisionId: REV_1,
      latestRevisionNumber: 1,
      latestOrigin: 'suggestion',
      latestSummary: 'Initial',
      latestCreatedAt: '2026-12-17T10:00:00.000Z',
      latestStabilisedAt: null,
      latestFieldCount: 1,
      hasStabilisedRevision: false,
      extractionCount: 2,
    }],
    // Open on DOC_2 (no activePage loaded yet): DOC_ID must still be marked reviewed via persisted job.reviewed!
    currentDocumentId: DOC_2,
  })
  assert.equal(guide.latest.reviewed.length, 1)
  assert.equal(guide.latest.reviewed[0]!.sourceDocumentId, DOC_ID)
  assert.equal(guide.batches.length, 1)
  assert.equal(guide.batches[0]!.trial, true)
  assert.equal(guide.batches[0]!.executionStatus, 'RUNNING')
  assert.equal(guide.batches[0]!.members[0]!.currentReview?.snapshotVersion, 1)
})

test('Inspector revision resolution, post-approval Project batch action, and ApproveSchemaDialog seam render cleanly', () => {
  const DOC_2 = '22222222-2222-4222-8222-222222222223'
  const SRC_2 = '33333333-3333-4333-8333-333333333339'
  const target = {
    id: '66666666-6666-4666-8666-666666666666',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  const ws: DesktopWorkspaceState = {
    projects: [{
      id: PROJECT_ID,
      name: 'Archival Project',
      sourceDocumentCount: 2,
      summary: {
        phase: 'batch',
        extractionCount: 1,
        extractedSourceDocumentCount: 1,
        reviewedSourceDocumentCount: 1,
        staleSourceDocumentCount: 0,
        pendingExtractionSourceDocumentCount: 1,
        currentSchemaRevisionId: REV_2,
        schemaStabilised: true,
        currentSchemaRevisionReviewed: true,
        runningBatch: null,
      },
    }],
    projectSources: [
      { projectId: PROJECT_ID, documentId: DOC_ID, id: SRC_REV_1, name: 'catalog.pdf' },
      { projectId: PROJECT_ID, documentId: DOC_2, id: SRC_2, name: 'catalog-2.pdf' },
    ],
    projectId: PROJECT_ID,
    jobs: [{
      id: '77777777-7777-4777-8777-777777777779',
      documentId: DOC_ID,
      state: 'complete',
      intent: 'RUN',
      version: 1,
      unknown: 0,
      reviewed: true,
      inputs: { mode: 'single', strategy: 'CATALOG', schemaRevisionId: REV_2, sourceRevisionId: SRC_REV_1, sourceName: 'catalog.pdf', target },
    }],
    active: false,
    connections: [target],
    sessionMissing: [],
    preparation: null,
    cuda: null,
    codexRuntime: null,
    modelInventory: [],
    preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', ocrModelChosen: true, wizardNeeded: false },
    roles: {
      chat: undefined,
      schema: undefined,
      extract: target,
    },
    sources: [
      {
        id: SRC_REV_1,
        documentId: DOC_ID,
        projectId: PROJECT_ID,
        name: 'catalog.pdf',
        generation: 'g1',
        sha256: 'a'.repeat(64),
        digest: 'b'.repeat(64),
        info: { incompletePages: [3], ocr: null },
      },
      {
        id: SRC_2,
        documentId: DOC_2,
        projectId: PROJECT_ID,
        name: 'catalog-2.pdf',
        generation: 'g1',
        sha256: 'c'.repeat(64),
        digest: 'd'.repeat(64),
        info: { incompletePages: [], ocr: null },
      },
    ],
    schemas: [{
      id: REV_2,
      extractionSchemaId: SCHEMA_ID,
      revisionNumber: 2,
      origin: 'researcher-edit',
      summary: 'Added parish',
      createdAt: '2026-12-17T10:05:00.000Z',
      stabilisedAt: '2026-12-17T10:10:00.000Z',
      approved: true,
      definition: {
        recordDescription: 'Parish entry',
        recordScope: 'records',
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
      },
    }],
    extractionSchemas: [{
      id: SCHEMA_ID,
      projectContextId: PROJECT_ID,
      name: 'Catalog Template',
      createdAt: '2026-12-17T10:00:00.000Z',
      latestRevisionId: REV_2,
      latestRevisionNumber: 2,
      latestOrigin: 'researcher-edit',
      latestSummary: 'Added parish',
      latestCreatedAt: '2026-12-17T10:05:00.000Z',
      latestStabilisedAt: '2026-12-17T10:10:00.000Z',
      latestFieldCount: 1,
      hasStabilisedRevision: true,
      extractionCount: 1,
    }],
  }

  const resolved = resolveOpenRevision(ws, SCHEMA_ID)
  assert.equal(resolved.summary?.name, 'Catalog Template')
  assert.equal(resolved.initialRevision?.schemaRevisionId, REV_2)
  assert.equal(resolved.initialRevision?.extractionSchemaId, SCHEMA_ID)
  assert.equal(resolved.initialRevision?.revisionNumber, 2)
  assert.equal(resolved.initialRevision?.recordScope, 'records')
  assert.equal(resolved.initialRevision?.stabilisedAt, '2026-12-17T10:10:00.000Z')

  // Post-approval batch selects ONLY remaining unextracted PDF (DOC_2 / SRC_2), skipping already-extracted DOC_ID.
  const pendingBatch = pendingBatchSources(ws, REV_2)
  assert.deepEqual(pendingBatch.map(s => s.id), [SRC_2])

  const sessionValue = {
    data: ws,
    busy: '',
    error: '',
    notice: '',
    work: async () => true,
    connect: () => {},
  }

  const projectHtml = renderToStaticMarkup(
    React.createElement(
      Session.Provider,
      { value: sessionValue },
      React.createElement(Project, {
        data: ws,
        projectId: PROJECT_ID,
        activeDocumentId: DOC_ID,
        openDocument: () => {},
        onOpenTemplate: () => {},
        onRunBatch: async () => {},
        onHome: () => {},
        onImport: () => {},
        onReprocess: () => {},
        modelControls: null,
        runs: null,
      }),
    ),
  )
  assert.match(projectHtml, /Archival Project/)
  assert.match(projectHtml, /catalog\.pdf/)
  assert.match(projectHtml, /Incomplete pages: 3/)
  assert.match(projectHtml, /aria-label="Batch extraction"/)
  assert.match(projectHtml, />Run extraction<\/button>/)
  assert.match(projectHtml, /View runs/)

  const approveHtml = renderToStaticMarkup(
    React.createElement(ApproveSchemaDialog, {
      projectContextId: PROJECT_ID,
      extractionSchemaId: SCHEMA_ID,
      schemaRevisionId: REV_2,
      schemaName: 'Catalog Template',
      revisionNumber: 2,
      onStabilise: async () => {},
      onApproved: () => {},
      onDismiss: () => {},
    }),
  )
  assert.match(approveHtml, /Approve the template for Batch Extraction\?/)
  assert.match(approveHtml, /Batch Extraction will run this template/)
  assert.match(approveHtml, />Approve<\/button>/)

  assert.match(explain('missing_scope'), /one record per document/i)
})
