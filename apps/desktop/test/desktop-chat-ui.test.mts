import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SavedSchemaDefinition } from 'extraction/schema'
import type { SchemaRevision } from '../../studio/shared/schemaRevision.contract'
import { createSchemaEditorController } from '../../studio/src/currentSchemaRevision'
import type { DesktopWorkspaceState } from '../ui/session.ts'
import { isLeavingDocumentRoute } from '../ui/navigation.ts'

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
  MAX_SCHEMA_DEFINITION_BYTES,
  assertSchemaDefinitionSize,
  createDesktopExtractionSchema,
  createDesktopSchemaPersistence,
  listDesktopSchemaRevisions,
  normalizeSchemaRevision,
  normalizeSchemaRevisionSummary,
  useDesktopSchemaRevision,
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
const { default: Shell, buildShellDirectory } = await import('../ui/Shell.tsx')
const { sanitizeForIpc } = await import('../ui/native.ts')
const { default: ErrorBoundary } = await import('../ui/ErrorBoundary.tsx')
const {
  approvalBlocker,
  buildDesktopProjectGuide,
  computeGenerateAvailability,
  computeRunAvailability,
  chatRevisionFor,
  verifyRestart,
  createPinnedApprovalTarget,
  eligiblePilotDocuments,
  executableTemplateBlocker,
  flushDirtySchemaBeforeQuit,
  flushInspectorBeforeExit,
  resolveCorrectionTarget,
  resolveOpenRevision,
  resultsApprovalState,
  runDesktopSchemaGeneration,
  shouldSelectMutatedSchema,
  stopActiveBatchJobs,
  stoppableActiveBatchJobs,
} = await import('../ui/Inspector.tsx')
const {
  Dialog,
  commitAdmittedJobSelection,
  confirmStopExtraction,
  guardAdmitForActiveDocument,
  isReviewLockedForAdmission,
  quitWithFlush,
  pinSelectedTemplateId,
  resolveDisplayedSourceRevisionId,
  resolveLatestDocumentJob,
  runGuardedNavigation,
  selectHistoricalJob,
  shouldGuardJobViewSwitch,
  shouldSelectAdmittedExtraction,
} = await import('../ui/App.tsx')
const { guidedWorkflow } = await import('../../studio/src/projectContexts/guidedWorkflow.ts')
const { default: Archive, archiveMessage, createArchiveControl } = await import('../ui/Archive.tsx')
const { nextStep } = await import('../../studio/src/chatGuide')
const { definesSavedTemplate } = await import('../../studio/src/useSameTemplateAsRun')
const { countSchemaNodes } = await import('../../studio/shared/template')
const {
  default: Project,
  defaultTemplateHintsForProject,
  desktopImportedSchemaName,
  pendingBatchSources,
  projectSummaryForTemplate,
  resolveProjectSchemaList,
  resolveSelectedProjectTemplate,
  shouldApplyCreatedTemplate,
} = await import('../ui/Project.tsx')
const { default: ApproveSchemaDialog } = await import('../../studio/src/projectContexts/ApproveSchemaDialog')
const { assignedTarget, destination, explain, explainDesktopError, extractionModelBinding, Session } = await import('../ui/session.ts')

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
      if (failConflict) throw 'revision_conflict'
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

  // revision_conflict (raw string rejection from Tauri IPC!) maps to SchemaRevisionConflictError -> conflict save state.
  failConflict = true
  controller.commit(
    nodes => [...nodes, { id: 'f-place', name: 'place', type: 'string' }],
    'Added place',
  )
  await assert.rejects(() => controller.flush())
  assert.equal(controller.snapshot().save?.status, 'conflict')

  // Raw string 'revision_conflict' during initializeSchemaRevision also recovers to conflict state.
  const initConflictPersistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: null,
    debounceMs: 1,
    invoke: async <T>(method: string, params: object = {}): Promise<T> => {
      if (method === 'initializeSchemaRevision') throw 'revision_conflict'
      return invoke<T>(method, params)
    },
  })
  const initConflictController = createSchemaEditorController(initConflictPersistence)
  await assert.rejects(() => initConflictController.confirmDefinition({
    recordDescription: 'Initial',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
  }))
  assert.equal(initConflictController.snapshot().save?.status, 'conflict')
  initConflictController.dispose()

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
    if (method === 'durableSaveCorrection') {
      const p = params as { id: string; snapshotVersion: number; expectedRevision: number }
      assert.equal(p.id, 'job-1')
      assert.equal(p.snapshotVersion, 1)
      assert.equal(p.expectedRevision, 0)
      currentProjectRevision += 1
      return { feedbackVersion: currentProjectRevision } as T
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
        inputs: { mode: 'sample', strategy: 'CATALOG', schemaRevisionId: REV_1, sourceRevisionId: SRC_REV_1, sourceName: 'a.pdf', batchId: 'pilot-batch-1', target },
      },
      {
        id: '77777777-7777-4777-8777-777777777772',
        documentId: DOC_2,
        state: 'running',
        intent: 'RUN',
        version: 0,
        unknown: 0,
        reviewed: false,
        inputs: { mode: 'sample', strategy: 'CATALOG', schemaRevisionId: REV_1, sourceRevisionId: SRC_2, sourceName: 'b.pdf', batchId: 'pilot-batch-1', target },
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
  assert.equal(guide.batches[0]!.batchExtractionId, 'pilot-batch-1')
  assert.equal(guide.latest.reviewed[0]!.batchExtractionId, 'pilot-batch-1')
})

test('the project guide uses the actual reviewed snapshot while the IPC list catches up', () => {
  const entry = {
    sourceDocumentId: DOC_ID, extractionId: 'extraction-7', schemaRevisionId: REV_1,
    sourceRepresentationRevisionId: SRC_REV_1, batchExtractionId: null,
    createdAt: '2026-12-17T10:00:00.000Z', completed: true, review: null,
  }
  const guide = buildDesktopProjectGuide({
    projectId: PROJECT_ID, sources: [], jobs: [], schemas: [],
    currentDocumentId: DOC_ID, shownJobId: entry.extractionId,
    activePage: { finalized: true, snapshotVersion: 7, revision: 0 },
    persisted: {
      batchExtractions: [], latestExtractions: [entry], reviewedExtractions: [], newestExtractionIds: [entry.extractionId],
    },
  })
  assert.deepEqual(guide.latest.reviewed[0]?.review, { snapshotVersion: 7, feedbackVersion: 0 })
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
  assert.match(projectHtml, />Extract 1 document<\/button>/)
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
  assert.equal(explain('secret_in_message'), 'Remove the API key from your message before sending.')
  assert.equal(explainDesktopError('secret_in_message'), 'Remove the API key from your message before sending.')
})

test('HIGH #1 & #2: desktopSchemaChatTransport passes explicit direct=false for conversational Q&A and preserves secret_in_message code', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let rejectSecret = false
  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    calls.push({ method, params: params as Record<string, unknown> })
    if (rejectSecret) throw 'secret_in_message'
    if (method === 'schemaChat') return { kind: 'answer', answer: 'Local chat answer.' } as T
    if (method === 'editSchema') return { status: 'answered', answer: 'Local Q&A answer with template open.' } as T
    throw Error(`unexpected_${method}`)
  }

  const transport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => ({ recordDescription: 'Entry', recordScope: 'records', schemaNodes: [] }),
    hasExtraction: () => false,
    invoke,
  })

  // Pre-schema Q&A routes to schemaChat.
  await transport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'What date is on page 1?',
    new AbortController().signal,
    'op-q-1',
    [],
    null,
  )
  assert.equal(calls[0]!.method, 'schemaChat')

  // Post-schema ordinary Q&A passes explicit direct: false so backend classifies/answers on 'chat' (never forcing 'schema').
  await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'What date is on page 1?',
    new AbortController().signal,
    'op-q-2',
    [],
    null,
    false,
    { view: 'chat', results: false },
  )
  assert.equal(calls[1]!.method, 'editSchema')
  assert.equal(calls[1]!.params.direct, false)

  // Direct template change passes explicit direct: true.
  await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Add parish field',
    new AbortController().signal,
    'op-e-3',
    [],
    null,
    true,
    null,
  )
  assert.equal(calls[2]!.params.direct, true)

  // Raw Tauri string 'secret_in_message' maps to user-facing message AND retains error.code === 'secret_in_message'.
  rejectSecret = true
  await assert.rejects(
    transport.edit(
      { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
      'sk-secret',
      new AbortController().signal,
      'op-s-4',
      [],
      null,
      false,
      null,
    ),
    (err: unknown) =>
      err instanceof Error
      && err.message === 'Remove the API key from your message before sending.'
      && (err as { code?: string }).code === 'secret_in_message',
  )
})

test('MEDIUM #11: desktopResultCorrectionsTransport rejects stale proposals overtaken by a newer Undo (PENDING) decision', async () => {
  const decideCalls: unknown[] = []
  let revision = 4
  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    assert.equal(method, 'durableSaveCorrection')
    const p = params as { expectedRevision: number; valueId: string; snapshotVersion: number }
    assert.equal(p.snapshotVersion, 1)
    if (p.valueId === 'v1' && p.expectedRevision !== revision) throw Error('revision_conflict')
    decideCalls.push(params)
    return {} as T
  }
  const corr = desktopResultCorrectionsTransport({ projectId: PROJECT_ID, invoke })
  const proposal = {
    extractionId: 'job-1',
    snapshotVersion: 1,
    reply: null,
    dropped: [],
    templateChange: null,
    rerun: null,
    corrections: [
      { valueId: 'v1', label: 'Record 1 · year', action: 'EDITED' as const, current: 1840, value: 1850, expectedRevision: 3, reason: null },
    ],
  }

  // Undo increments the revision even though the projected decision disappeared.
  await assert.rejects(corr.saveValue(proposal, proposal.corrections[0]!))
  revision = 2
  await assert.rejects(corr.saveValue(proposal, { ...proposal.corrections[0]!, expectedRevision: 0 }))
  assert.equal(decideCalls.length, 0)
  revision = 4
  await corr.saveValue(proposal, { ...proposal.corrections[0]!, expectedRevision: 4 })
  assert.equal(decideCalls.length, 1)

  // Case 4: Untouched sibling value v2 still saves cleanly even when v1 has a newer decisionRevision.
  await corr.saveValue(proposal, {
    valueId: 'v2',
    label: 'Record 1 · title',
    action: 'REJECTED',
    current: 'Bad',
    expectedRevision: 0,
    reason: null,
  })
  assert.equal(decideCalls.length, 2)
})

test('HIGH #5: Inspector disables chat corrections and enters readOnly when viewing a historical Review cut on the latest job', () => {
  const latest = { id: 'job-1', version: 3 }
  const older = { id: 'job-0', version: 2 }

  // Live latest snapshot allows chat corrections.
  assert.deepEqual(resolveCorrectionTarget(latest, false), { extractionId: 'job-1', snapshotVersion: 3 })

  // Opening an earlier checkpoint/decision revision with Open read-only on the SAME job disables chat corrections.
  assert.equal(resolveCorrectionTarget(latest, true), null)

  // Each extraction can be corrected independently, unless a named review is shown.
  assert.deepEqual(resolveCorrectionTarget(older, false), { extractionId: older.id, snapshotVersion: 2 })
  assert.equal(resolveCorrectionTarget(older, true), null)
  const pinned = { jobId: older.id, version: 1, failed: false, pinnedCut: true }
  assert.deepEqual(resolveCorrectionTarget(older, false, pinned), { extractionId: older.id, snapshotVersion: 1 })
  assert.equal(resolveCorrectionTarget(older, true, pinned), null)
  assert.equal(resolveCorrectionTarget(older, false, { ...pinned, version: 3 }), null)
})

test('HIGH #6: stoppableActiveBatchJobs scopes Stop batch extraction strictly to the active batch and preserves unrelated paused/interrupted pilots', async () => {
  const target = {
    id: '66666666-6666-4666-8666-666666666666',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  const mkJob = (
    id: string,
    documentId: string,
    state: DesktopWorkspaceState['jobs'][number]['state'],
    intent: DesktopWorkspaceState['jobs'][number]['intent'],
    mode: 'single' | 'sample' | 'batch',
    batchId?: string,
  ): DesktopWorkspaceState['jobs'][number] => ({
    id,
    documentId,
    state,
    intent,
    version: 0,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      sourceName: `${id}.pdf`,
      sourceRevisionId: SRC_REV_1,
      schemaRevisionId: REV_1,
      selectionId: '88888888-8888-4888-8888-888888888881',
      strategy: 'CATALOG',
      mode,
      target,
      incompletePages: [],
      ...(batchId ? { batchId } : {}),
    },
  })

  const jobs = [
    // Newest active batch (batch-2): running + queued
    mkJob('batch2-running', 'doc-3', 'running', 'RUN', 'batch', 'batch-2'),
    mkJob('batch2-queued', 'doc-4', 'queued', 'RUN', 'batch', 'batch-2'),
    // Standalone single extraction running concurrently
    mkJob('single-running', 'doc-5', 'running', 'RUN', 'single'),
    // Earlier unrelated pilot jobs in paused/interrupted/failed states (MUST remain resumable!)
    mkJob('pilot1-paused', 'doc-1', 'paused', 'PAUSE', 'sample', 'pilot-1'),
    mkJob('pilot1-interrupted', 'doc-2', 'interrupted', 'RUN', 'sample', 'pilot-1'),
    mkJob('pilot-solo-paused', 'doc-6', 'paused', 'PAUSE', 'sample'),
    mkJob('old-batch-failed', 'doc-7', 'failed', 'RUN', 'batch', 'batch-0'),
  ]

  assert.deepEqual(stoppableActiveBatchJobs(jobs, 'no-longer-active'), [])
  assert.deepEqual(stoppableActiveBatchJobs([
    mkJob('another', 'doc-3', 'queued', 'RUN', 'batch', 'batch-3'), ...jobs,
  ], 'batch-2').map(job => job.id), ['batch2-running', 'batch2-queued'])
  const toStop = stoppableActiveBatchJobs(jobs)
  assert.deepEqual(toStop.map(j => j.id), ['batch2-running', 'batch2-queued'])

  const mixed = [
    mkJob('another', 'doc-3', 'queued', 'RUN', 'batch', 'batch-3'),
    mkJob('pausing', 'doc-8', 'running', 'PAUSE', 'batch', 'batch-2'),
    mkJob('paused', 'doc-9', 'paused', 'PAUSE', 'batch', 'batch-2'),
    mkJob('interrupted', 'doc-10', 'interrupted', 'RUN', 'batch', 'batch-2'),
    mkJob('failed', 'doc-11', 'failed', 'RUN', 'batch', 'batch-2'),
    mkJob('stopping', 'doc-12', 'running', 'STOP', 'batch', 'batch-2'),
    mkJob('finished', 'doc-13', 'complete', 'RUN', 'batch', 'batch-2'),
    ...jobs,
  ]
  const stopped: string[] = []
  await stopActiveBatchJobs(mixed, async id => stopped.push(id), 'batch-2')
  assert.deepEqual(stopped, ['pausing', 'paused', 'interrupted', 'batch2-running', 'batch2-queued'])
  assert.deepEqual(stoppableActiveBatchJobs(mixed.slice(1)).map(j => j.id), stopped)
  assert.deepEqual(stoppableActiveBatchJobs(mixed, 'pilot-1').map(j => j.id), ['pilot1-paused', 'pilot1-interrupted'])

  const onlyPaused = jobs.filter(j => j.inputs.batchId !== 'batch-2')
  assert.deepEqual(stoppableActiveBatchJobs(onlyPaused).map(j => j.id), ['pilot1-paused', 'pilot1-interrupted'])
  assert.deepEqual(stoppableActiveBatchJobs(onlyPaused, 'batch-0'), [])

  // Round 2 HIGH #3: Two independent legacy 1-doc batches lacking batchId (same mode + schemaRevisionId) MUST NOT be lumped together!
  const legacySoloA = mkJob('solo-batch-new', 'doc-a', 'running', 'RUN', 'batch')
  const legacySoloB = mkJob('solo-batch-resumed', 'doc-b', 'queued', 'RUN', 'batch')
  assert.deepEqual(stoppableActiveBatchJobs([legacySoloA, legacySoloB]).map(j => j.id), ['solo-batch-new'])
})

test('HIGH #7: multi-template selection honors explicit template A over higher-ordinal template B (approved or draft)', () => {
  const SCHEMA_A = '44444444-4444-4444-8444-4444444444a1'
  const SCHEMA_B = '44444444-4444-4444-8444-4444444444b2'
  const REV_A = '55555555-5555-4555-8555-5555555555a1'
  const REV_B = '55555555-5555-4555-8555-5555555555b2'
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

  // listExtractionSchemas returns newest ordinal first (Template B before Template A).
  const schemaAApproved = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Template A',
    createdAt: '2026-12-17T10:00:00.000Z',
    latestRevisionId: REV_A,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Approved A',
    latestCreatedAt: '2026-12-17T10:05:00.000Z',
    latestStabilisedAt: '2026-12-17T10:10:00.000Z',
    latestFieldCount: 1,
    hasStabilisedRevision: true,
    extractionCount: 1,
  }
  const schemaBDraft = {
    id: SCHEMA_B,
    projectContextId: PROJECT_ID,
    name: 'Template B',
    createdAt: '2026-12-17T10:01:00.000Z',
    latestRevisionId: REV_B,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Draft B',
    latestCreatedAt: '2026-12-17T10:12:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 0,
  }
  const schemaBApproved = {
    ...schemaBDraft,
    latestStabilisedAt: '2026-12-17T10:15:00.000Z',
    hasStabilisedRevision: true,
  }

  const baseSummary: DesktopWorkspaceState['projects'][number]['summary'] = {
    phase: 'pilot',
    extractionCount: 1,
    extractedSourceDocumentCount: 1,
    reviewedSourceDocumentCount: 1,
    staleSourceDocumentCount: 0,
    pendingExtractionSourceDocumentCount: 2,
    // Directory's fallback points at higher-ordinal unapproved Template B.
    currentSchemaRevisionId: REV_B,
    schemaStabilised: false,
    currentSchemaRevisionReviewed: false,
    runningBatch: null,
  }
  const sources = [
    { id: SRC_REV_1, documentId: DOC_ID, projectId: PROJECT_ID, name: 'a.pdf', generation: 'g1', sha256: 'a'.repeat(64), digest: 'b'.repeat(64), info: { incompletePages: [], ocr: null } },
    { id: SRC_2, documentId: DOC_2, projectId: PROJECT_ID, name: 'b.pdf', generation: 'g1', sha256: 'c'.repeat(64), digest: 'd'.repeat(64), info: { incompletePages: [], ocr: null } },
  ]
  const jobs: DesktopWorkspaceState['jobs'] = [{
    id: '77777777-7777-4777-8777-777777777791',
    documentId: DOC_ID,
    state: 'complete',
    intent: 'RUN',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: true,
    inputs: {
      mode: 'single',
      strategy: 'CATALOG',
      schemaRevisionId: REV_A,
      sourceRevisionId: SRC_REV_1,
      selectionId: '88888888-8888-4888-8888-888888888891',
      sourceName: 'a.pdf',
      target,
      incompletePages: [],
    },
  }]

  // A new draft is selected by default even if the earlier template is approved.
  const defaultWithDraftB = resolveSelectedProjectTemplate([schemaBDraft, schemaAApproved], null)
  assert.equal(defaultWithDraftB?.id, SCHEMA_B)
  const summaryB = projectSummaryForTemplate(baseSummary, { sources, jobs }, defaultWithDraftB)
  assert.equal(summaryB.schemaStabilised, false)
  assert.equal(summaryB.currentSchemaRevisionId, REV_B)
  assert.equal(summaryB.phase, 'pilot')
  assert.equal(summaryB.pendingExtractionSourceDocumentCount, 2)

  // 2. With BOTH A and B approved (B later/higher ordinal): explicit selection of A MUST win over B!
  const explicitA = resolveSelectedProjectTemplate([schemaBApproved, schemaAApproved], SCHEMA_A)
  assert.equal(explicitA?.id, SCHEMA_A)
  const explicitSummaryA = projectSummaryForTemplate(baseSummary, { sources, jobs }, explicitA)
  assert.equal(explicitSummaryA.currentSchemaRevisionId, REV_A)
  assert.equal(explicitSummaryA.schemaStabilised, true)
  const open = { ...jobs[0]!, inputs: { ...jobs[0]!.inputs, mode: 'batch' as const, batchId: 'earlier' },
    state: 'paused' as const, intent: 'PAUSE' as const, reviewed: false }
  const mixed = [open, { ...open, id: 'failed', state: 'failed' as const, intent: 'RUN' as const },
    { ...open, id: 'stopped', state: 'stopped' as const, intent: 'STOP' as const }]
  const moved = mixed.map((job, i) => i ? job : { ...job, extractionSchemaId: SCHEMA_B, resultSchemaRevisionId: REV_B,
    batchTemplate: { extractionSchemaId: SCHEMA_A, schemaRevisionId: REV_A } })
  assert.equal(projectSummaryForTemplate(baseSummary, { sources, jobs: moved }, defaultWithDraftB).runningBatch, null)
  const pending = projectSummaryForTemplate(baseSummary, { sources, jobs: mixed }, explicitA)
  assert.deepEqual(projectSummaryForTemplate(baseSummary, { sources, jobs: moved }, explicitA).runningBatch, pending.runningBatch)
  assert.deepEqual(pending.runningBatch, { batchId: 'earlier', completedMemberCount: 2, memberCount: 3,
    estimateBasis: 'paused', estimatedCompletionAt: null })

  // Rendering Project with selectedSchemaId = SCHEMA_A renders Run extraction and Active template selector with A selected.
  const wsMulti: DesktopWorkspaceState = {
    projects: [{ id: PROJECT_ID, name: 'Multi-Template Project', sourceDocumentCount: 2, summary: baseSummary }],
    projectSources: [
      { projectId: PROJECT_ID, documentId: DOC_ID, id: SRC_REV_1, name: 'a.pdf' },
      { projectId: PROJECT_ID, documentId: DOC_2, id: SRC_2, name: 'b.pdf' },
    ],
    projectId: PROJECT_ID,
    jobs,
    active: false,
    connections: [target],
    sessionMissing: [],
    preparation: null,
    cuda: null,
    codexRuntime: null,
    modelInventory: [],
    preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', ocrModelChosen: true, wizardNeeded: false },
    roles: { chat: undefined, schema: undefined, extract: target },
    sources,
    schemas: [
      { id: REV_A, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: true, definition: { recordDescription: 'A', recordScope: 'records', schemaNodes: [] } },
      { id: REV_B, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, definition: { recordDescription: 'B', recordScope: 'records', schemaNodes: [] } },
    ],
    extractionSchemas: [schemaBDraft, schemaAApproved],
  }
  const multiHtml = renderToStaticMarkup(
    React.createElement(
      Session.Provider,
      { value: { data: wsMulti, busy: '', error: '', notice: '', work: async () => true, connect: () => {} } },
      React.createElement(Project, {
        data: wsMulti,
        projectId: PROJECT_ID,
        activeDocumentId: DOC_ID,
        selectedSchemaId: SCHEMA_A,
        onSelectSchema: () => {},
        openDocument: () => {},
        onOpenTemplate: () => {},
        onHome: () => {},
        onImport: () => {},
        onReprocess: () => {},
        modelControls: null,
        runs: null,
      }),
    ),
  )
  assert.match(multiHtml, />Extract 1 document<\/button>/)
  assert.match(multiHtml, /aria-label="Active template"/)
  assert.match(multiHtml, /Template A \(Approved\)/)
})

test('Keep my note retires only the regeneration for the displayed PDF', async () => {
  const operationId = '51000000-0000-4000-8009-000000000001'
  const original: SchemaRevision = {
    schemaRevisionId: REV_1, extractionSchemaId: SCHEMA_ID, revisionNumber: 1,
    origin: 'researcher-edit', createdAt: '2026-12-17T10:00:00.000Z', stabilisedAt: null,
    recordDescription: 'One record.', recordScope: 'document',
    schemaNodes: [{ id: 'title', name: 'title', type: 'string', description: 'My rule' }],
  }
  const removed: object[] = []
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'generateSchema') return {
      definition: original,
      noteRewrites: [{ id: 'title', path: ['title'], original: 'My rule', proposed: 'New rule' }],
      sourceCoverage: { complete: true },
    } as T
    if (method === 'deleteModelOperation') {
      removed.push(params)
      return undefined as T
    }
    throw Error(`unexpected_${method}`)
  }
  const persistence = createDesktopSchemaPersistence({ projectId: PROJECT_ID, initial: original, invoke })
  const schema = createSchemaEditorController(persistence, { initialDraft: original, initialExtractableRevisionId: REV_1 })
  await runDesktopSchemaGeneration({ schema, projectId: PROJECT_ID, sourceRevisionId: SRC_REV_1, instruction: '', operationId, invoke })
  const [rewrite] = schema.snapshot().noteRewrites
  assert.equal(rewrite?.proposed, 'New rule')
  assert.deepEqual(removed, [])
  schema.resolveNoteRewrite(rewrite!, 'discard')
  assert.deepEqual(removed, [{ projectId: PROJECT_ID, sourceRevisionId: SRC_REV_1, workflowId: `suggestion:${operationId}`, discardNoteRewritesFor: REV_1 }])
  assert.equal(schema.snapshot().draft?.schemaNodes[0]?.description, 'My rule')
  schema.dispose()
})

test('MEDIUM #13: runDesktopSchemaGeneration flushes pending debounced field-note edits before backend regeneration reads baseRevisionId', async () => {
  const REV_3 = '55555555-5555-4555-8555-555555555553'
  const callOrder: Array<{ method: string; params: Record<string, unknown> }> = []
  const savedRevisions = new Map<string, SchemaRevision>()

  const rev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'suggestion',
    createdAt: '2026-12-17T10:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'One archival record.',
    recordScope: 'records',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string', description: 'Original researcher note' }],
  }
  savedRevisions.set(REV_1, rev1)

  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    const p = params as Record<string, unknown>
    callOrder.push({ method, params: p })
    if (method === 'appendSchemaRevision') {
      const def = p.definition as SavedSchemaDefinition
      const nextId = p.baseRevisionId === REV_1 ? REV_2 : REV_3
      const nextNum = p.baseRevisionId === REV_1 ? 2 : 3
      const created: SchemaRevision = {
        schemaRevisionId: nextId,
        extractionSchemaId: SCHEMA_ID,
        revisionNumber: nextNum,
        origin: (p.origin as SchemaRevision['origin']) ?? 'researcher-edit',
        createdAt: '2026-12-17T10:01:00.000Z',
        stabilisedAt: null,
        recordDescription: def.recordDescription,
        recordScope: def.recordScope,
        schemaNodes: def.schemaNodes,
      }
      savedRevisions.set(nextId, created)
      return created as T
    }
    if (method === 'generateSchema') {
      // Simulate backend loading baseRevisionId and preserving its researcher-authored note.
      const baseRev = savedRevisions.get(String(p.baseRevisionId))
      assert.ok(baseRev, 'backend must receive a saved baseRevisionId')
      const baseNote = baseRev.schemaNodes[0]?.description
      return {
        definition: {
          recordDescription: 'Regenerated record',
          recordScope: 'records',
          schemaNodes: [
            { id: 'f-title', name: 'title', type: 'string', description: baseNote },
            { id: 'f-date', name: 'date', type: 'string', description: 'Suggested date note', descriptionSource: 'suggestion' },
          ],
        },
        summary: 'Regenerated',
        sourceCoverage: { complete: true },
      } as T
    }
    if (method === 'listSchemaRevisions') return [] as T
    throw Error(`unexpected_${method}`)
  }

  // Long debounce (60s) ensures autosave has NOT fired on its own before Regenerate runs.
  const persistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: rev1,
    debounceMs: 60_000,
    invoke,
  })
  const controller = createSchemaEditorController(persistence, {
    initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
    initialRevisionNumber: 1,
    initialExtractableRevisionId: REV_1,
  })

  // Researcher updates field note and immediately clicks Regenerate before autosave debounce expires.
  controller.commit(
    nodes => nodes.map(node => ({ ...node, description: 'Fresh researcher note' })),
    'Updated note',
  )
  assert.equal(controller.snapshot().save?.status, 'dirty')

  await runDesktopSchemaGeneration({
    schema: controller,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Include dates',
    operationId: '99999999-9999-4999-8999-999999999991',
    invoke,
  })

  const methods = callOrder.map(c => c.method)
  const firstAppendIdx = methods.indexOf('appendSchemaRevision')
  const generateIdx = methods.indexOf('generateSchema')
  assert.ok(firstAppendIdx >= 0 && generateIdx > firstAppendIdx, 'dirty autosave MUST flush before generateSchema')
  assert.equal(callOrder[generateIdx]!.params.baseRevisionId, REV_2, 'generateSchema MUST read the freshly flushed revision')
  assert.equal(controller.snapshot().draft?.schemaNodes[0]?.description, 'Fresh researcher note')
  assert.equal(controller.snapshot().draft?.schemaNodes[0]?.descriptionSource, undefined)

  controller.dispose()
})

test('LOW #14 & #17: desktopImportedSchemaName preserves multi-dot filename suffixes and clamps safely at 512 chars', () => {
  assert.equal(desktopImportedSchemaName('correspondence.xlsx'), 'correspondence')
  assert.equal(desktopImportedSchemaName('group.A.xlsx'), 'group.A')
  assert.equal(desktopImportedSchemaName('group.B.xlsx'), 'group.B')
  assert.equal(desktopImportedSchemaName('archive.v2.pdf'), 'archive.v2')
  const len121 = 'a'.repeat(121)
  assert.equal(desktopImportedSchemaName(`${len121}.xlsx`), len121)
  const len512 = 'b'.repeat(512)
  assert.equal(desktopImportedSchemaName(`${len512}.xlsx`), len512)
  const len600 = 'c'.repeat(600)
  assert.equal(desktopImportedSchemaName(`${len600}.xlsx`), 'c'.repeat(512))
  assert.equal(desktopImportedSchemaName('.xlsx'), 'Untitled template')
})

test('Round 2 HIGH #4: an explicit selection survives autosave while an automatic default follows new templates', () => {
  const SCHEMA_A = '44444444-4444-4444-8444-4444444444a1'
  const SCHEMA_B = '44444444-4444-4444-8444-4444444444b2'
  const approvedA = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Template A',
    createdAt: '2026-12-17T10:00:00.000Z',
    latestRevisionId: REV_1,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'v1',
    latestCreatedAt: '2026-12-17T10:05:00.000Z',
    latestStabilisedAt: '2026-12-17T10:20:00.000Z',
    latestFieldCount: 1,
    hasStabilisedRevision: true,
    extractionCount: 1,
  }
  const approvedB = {
    ...approvedA,
    id: SCHEMA_B,
    name: 'Template B',
    latestRevisionId: REV_2,
    latestStabilisedAt: '2026-12-17T10:10:00.000Z',
  }

  // The remembered selection wins even when approval times differ.
  const pinned = pinSelectedTemplateId(null, [approvedB, approvedA], null, null, { defaultExtractionSchemaId: SCHEMA_A })
  assert.equal(pinned, SCHEMA_A)

  // Editing A produces an unapproved head revision while B remains approved: pinned selection stays on A!
  const unapprovedA = { ...approvedA, latestRevisionNumber: 2, latestStabilisedAt: null }
  assert.equal(pinSelectedTemplateId(pinned, [approvedB, unapprovedA]), SCHEMA_A)
  assert.equal(resolveSelectedProjectTemplate([approvedB, unapprovedA], pinned)?.id, SCHEMA_A)

  const automatic = { defaultExtractionSchemaId: SCHEMA_B }
  assert.equal(pinSelectedTemplateId(null, [approvedB, unapprovedA], null, null, automatic), SCHEMA_B)
  assert.equal(pinSelectedTemplateId(pinned, [approvedB, unapprovedA], null, null, automatic), SCHEMA_A)
  // Deleting A falls back cleanly to B.
  assert.equal(pinSelectedTemplateId(pinned, [approvedB]), SCHEMA_B)
})

test('Round 2 MEDIUM #8: Clear template followed by Generate template succeeds cleanly without calling prepareUse on empty draft', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const rev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'suggestion',
    createdAt: '2026-12-17T10:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Initial record',
    recordScope: 'records',
    schemaNodes: [{ id: 'f-old', name: 'old_field', type: 'string' }],
  }
  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    const p = params as Record<string, unknown>
    calls.push({ method, params: p })
    if (method === 'generateSchema') {
      return {
        definition: {
          recordDescription: 'Freshly generated record',
          recordScope: 'records',
          schemaNodes: [{ id: 'f-new', name: 'author', type: 'string' }],
        },
        summary: 'Generated fresh',
        sourceCoverage: { complete: true },
      } as T
    }
    if (method === 'appendSchemaRevision') {
      const def = p.definition as SavedSchemaDefinition
      return {
        ...rev1,
        schemaRevisionId: REV_2,
        revisionNumber: 2,
        origin: 'suggestion',
        recordDescription: def.recordDescription,
        recordScope: def.recordScope,
        schemaNodes: def.schemaNodes,
      } as T
    }
    if (method === 'listSchemaRevisions') return [] as T
    throw Error(`unexpected_${method}`)
  }

  const persistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: rev1,
    debounceMs: 60_000,
    invoke,
  })
  const controller = createSchemaEditorController(persistence, {
    initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
    initialRevisionNumber: 1,
    initialExtractableRevisionId: REV_1,
  })

  // Clear template removes draft while keeping extractionSchemaId.
  await controller.reset()
  assert.equal(controller.snapshot().view, 'empty')
  assert.equal(controller.snapshot().draft, null)
  assert.equal(controller.snapshot().extractionSchemaId, SCHEMA_ID)

  // Generate template immediately afterwards MUST succeed with baseRevisionId omitted.
  await runDesktopSchemaGeneration({
    schema: controller,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: '',
    operationId: '99999999-9999-4999-8999-999999999988',
    invoke,
  })
  const genCall = calls.find(c => c.method === 'generateSchema')
  assert.ok(genCall)
  assert.equal(genCall.params.baseRevisionId, undefined)
  assert.equal(controller.snapshot().view, 'editing')
  assert.equal(controller.snapshot().draft?.schemaNodes[0]?.name, 'author')

  controller.dispose()
})

test('Round 2 MEDIUM #10: Quit FREE flushes dirty debounced template autosave before invoking exit IPC', async () => {
  const order: string[] = []
  const rev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-17T10:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Record',
    recordScope: 'document',
    schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
  }
  const invoke = async <T>(method: string, params: object = {}): Promise<T> => {
    order.push(method)
    if (method === 'appendSchemaRevision') {
      const def = (params as { definition: SavedSchemaDefinition }).definition
      return { ...rev1, schemaRevisionId: REV_2, revisionNumber: 2, schemaNodes: def.schemaNodes } as T
    }
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'exit') return null as T
    throw Error(`unexpected_${method}`)
  }

  const persistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: rev1,
    debounceMs: 60_000,
    invoke,
  })
  const controller = createSchemaEditorController(persistence, {
    initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
    initialRevisionNumber: 1,
    initialExtractableRevisionId: REV_1,
  })

  // Commit a field edit within the debounce window, then Quit FREE.
  controller.commit(nodes => [...nodes, { id: 'f2', name: 'date', type: 'string' }], 'Added date')
  assert.equal(controller.snapshot().save?.status, 'dirty')

  await quitWithFlush(
    () => flushDirtySchemaBeforeQuit(controller),
    () => invoke('exit'),
  )
  assert.equal(order.indexOf('appendSchemaRevision') >= 0, true)
  assert.equal(order.indexOf('exit') > order.indexOf('appendSchemaRevision'), true)
  assert.equal(controller.snapshot().save?.status, 'saved')

  controller.dispose()
})

test('Round 2 MEDIUM #11, #12, #13: approval blocker, Results approval scoping to shown job template, and ADR 0038 Generate scope gate', () => {
  const baseSnap = {
    view: 'editing' as const,
    draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }] },
    draftVersion: 1,
    replacementVersion: 0,
    save: null,
    history: [],
    extractionSchemaId: SCHEMA_ID,
    currentRevisionNumber: 1,
    extractableSchemaRevisionId: REV_1,
    creatingFromRevisionId: null,
    previewingRevisionId: null,
    historicalPreview: null,
    sourceCoverage: null,
    recordScope: 'records' as const,
    input: null,
    editingBlockedReason: null,
    useBlockedReason: null,
    generating: false,
    generationError: null,
    cancellationError: null,
  }

  // MEDIUM #11: empty 0-field draft and missing recordScope block template approval.
  assert.equal(approvalBlocker(baseSnap), null)
  assert.match(approvalBlocker({ ...baseSnap, draft: { recordDescription: 'Entry', schemaNodes: [] } }) ?? '', /at least one field/i)
  assert.match(approvalBlocker({ ...baseSnap, recordScope: null }) ?? '', /one record or many/i)

  // MEDIUM #12: Results approval refuses to authorize Template A (REV_1) from Template B's (REV_2) finalized extraction.
  const jobForB = {
    version: 1, reviewedSchemaRevisionId: REV_2,
    state: 'complete' as const,
    reviewed: true,
    inputs: { schemaRevisionId: REV_2 } as DesktopWorkspaceState['jobs'][number]['inputs'],
  }
  assert.deepEqual(
    resultsApprovalState({
      shown: jobForB,
      activePage: { finalized: true, snapshotVersion: 1, schemaRevisionId: REV_2 },
      schemaSnap: baseSnap,
      isApproved: false,
      reapproval: true,
      approveRevisionId: REV_1,
      readOnly: false,
    }),
    { canShow: false, disabledReason: null },
  )

  // When shown extraction matches REV_1: enabled for valid template, disabled with blocker reason for 0-field template.
  const jobForA = {
    version: 1, reviewedSchemaRevisionId: REV_1,
    state: 'complete' as const,
    reviewed: true,
    inputs: { schemaRevisionId: REV_1 } as DesktopWorkspaceState['jobs'][number]['inputs'],
  }
  assert.deepEqual(
    resultsApprovalState({
      shown: jobForA,
      activePage: { finalized: true, snapshotVersion: 1, schemaRevisionId: REV_1 },
      schemaSnap: baseSnap,
      isApproved: false,
      reapproval: false,
      approveRevisionId: REV_1,
      readOnly: false,
    }),
    { canShow: true, disabledReason: null, producingRevision: REV_1 },
  )
  const options = {
    shown: { ...jobForA, state: 'paused' as const },
    activePage: { finalized: true, snapshotVersion: 1, schemaRevisionId: REV_1 },
    schemaSnap: baseSnap, isApproved: false, reapproval: false, approveRevisionId: REV_1, readOnly: false,
  }
  assert.equal(resultsApprovalState(options).canShow, true)
  const adopted = resultsApprovalState({
    ...options, activePage: undefined,
    shown: { ...options.shown, inputs: jobForB.inputs, resultSchemaRevisionId: REV_1 },
  })
  assert.ok(adopted.canShow)
  assert.equal(createPinnedApprovalTarget({
    extractionSchemaId: 'approved-template', revisionId: REV_1, reapproval: false,
    pendingExtractionCount: 0, sourceJobRevisionId: adopted.producingRevision,
  })?.revisionId, REV_1)
  assert.equal(resultsApprovalState({ ...options, shown: { ...options.shown, reviewedSchemaRevisionId: null } }).canShow, false)
  assert.equal(resultsApprovalState({ ...options, shown: { ...options.shown, version: 2 } }).canShow, false)
  assert.equal(resultsApprovalState({ ...options, activePage: { ...options.activePage, finalized: false } }).canShow, false)
  const emptyDraftApproval = resultsApprovalState({
    shown: jobForA,
    activePage: options.activePage,
    schemaSnap: { ...baseSnap, draft: { recordDescription: 'Entry', schemaNodes: [] } },
    isApproved: false,
    reapproval: true,
    approveRevisionId: REV_1,
    readOnly: false,
  })
  assert.equal(emptyDraftApproval.canShow, true)
  assert.match(emptyDraftApproval.disabledReason ?? '', /at least one field/i)

  // MEDIUM #13 (ADR 0038): WorkflowCard Generate template is disabled before first template until recordScope is chosen.
  const preScope = computeGenerateAvailability({
    schemaSnap: { ...baseSnap, view: 'empty', draft: null, recordScope: null },
    hasSchemaTarget: true,
    chatBusy: false,
  })
  assert.equal(preScope.disabled, true)
  assert.equal(preScope.reason, 'choose one record or many in the chat first')

  const withScope = computeGenerateAvailability({
    schemaSnap: { ...baseSnap, view: 'empty', draft: null, recordScope: 'document' },
    hasSchemaTarget: true,
    chatBusy: false,
  })
  assert.equal(withScope.disabled, false)
  assert.equal(withScope.reason, null)
})

test('Round 3 HIGH #1, #2, #3 + MEDIUM #9, #15, #16, #18 + LOW #20: template isolation, pinned approval, active batch alignment, quit retry/abort, blank scope gate, snapshot parity, timeout retention, and reserved field names', async () => {
  const SCHEMA_A = '11111111-1111-4111-8111-111111111111'
  const SCHEMA_B = '22222222-2222-4222-8222-222222222222'
  const REV_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
  const REV_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
  const REV_A3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'

  // HIGH #1: resolveOpenRevision NEVER silently falls back to existing template A when explicitly selected newly-created template B is not in workspace state yet.
  const wsWithOnlyA: DesktopWorkspaceState = {
    projects: [],
    projectSources: [],
    projectId: PROJECT_ID,
    jobs: [],
    active: false,
    connections: [],
    sessionMissing: [],
    preparation: null,
    cuda: null,
    codexRuntime: null,
    modelInventory: [],
    preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', ocrModelChosen: true, wizardNeeded: false },
    roles: { chat: undefined, schema: undefined, extract: undefined },
    sources: [],
    schemas: [{
      id: REV_A1,
      extractionSchemaId: SCHEMA_A,
      revisionNumber: 1,
      approved: true,
      stabilisedAt: '2026-12-01T00:00:00.000Z',
      definition: { recordDescription: 'A', recordScope: 'records', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }] },
    }],
    extractionSchemas: [{
      id: SCHEMA_A,
      projectContextId: PROJECT_ID,
      name: 'Template A',
      createdAt: '2026-12-01T00:00:00.000Z',
      latestRevisionId: REV_A1,
      latestRevisionNumber: 1,
      latestOrigin: 'suggestion',
      latestSummary: 'Initial',
      latestCreatedAt: '2026-12-01T00:00:00.000Z',
      latestStabilisedAt: '2026-12-01T00:00:00.000Z',
      latestFieldCount: 1,
      hasStabilisedRevision: true,
      extractionCount: 0,
    }],
  }
  const pendingB = resolveOpenRevision(wsWithOnlyA, SCHEMA_B)
  assert.equal(pendingB.row, null)
  assert.equal(pendingB.initialRevision, null)

  // HIGH #2: Pinned approval target locks onto v2 even if background autosave creates v3 while dialog is open.
  const pinnedForV2 = createPinnedApprovalTarget({
    extractionSchemaId: SCHEMA_A,
    revisionId: REV_A2,
    reapproval: true,
    pendingExtractionCount: 4,
    sourceJobRevisionId: REV_A2,
  })
  assert.equal(pinnedForV2?.revisionId, REV_A2)
  assert.equal(pinnedForV2?.reapproval, true)
  // Mismatched shown job revision (v2) vs live revision (v3) refuses to create a target.
  assert.equal(
    createPinnedApprovalTarget({
      extractionSchemaId: SCHEMA_A,
      revisionId: REV_A3,
      reapproval: true,
      pendingExtractionCount: 4,
      sourceJobRevisionId: REV_A2,
    }),
    null,
  )

  // HIGH #3: Resumed older batch A (running/RUN) + newer PAUSING pilot B (running/PAUSE) MUST stop strictly batch A (matching directory.ts runningBatch).
  const makeBatchJob = (
    id: string,
    documentId: string,
    mode: 'batch' | 'sample',
    batchId: string,
    state: 'running' | 'queued',
    intent: 'RUN' | 'PAUSE',
  ): DesktopWorkspaceState['jobs'][number] => ({
    id,
    documentId,
    state,
    intent,
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: `src-${documentId}`,
      sourceName: `${documentId}.pdf`,
      schemaRevisionId: REV_A1,
      strategy: 'CATALOG',
      mode,
      batchId,
      target: {
        id: 'conn-1',
        provider: 'openai',
        model: 'gpt-4o',
        baseUrl: 'https://api.openai.com/v1',
        credential: 'session',
        contextTokens: 32000,
        maxTokens: 4096,
      },
    },
  })
  const newerPausingPilotB = makeBatchJob('job-B1', 'doc-3', 'sample', 'batch-B', 'running', 'PAUSE')
  const olderResumedBatchA1 = makeBatchJob('job-A1', 'doc-1', 'batch', 'batch-A', 'running', 'RUN')
  const olderResumedBatchA2 = makeBatchJob('job-A2', 'doc-2', 'batch', 'batch-A', 'queued', 'RUN')
  const stoppable = stoppableActiveBatchJobs([newerPausingPilotB, olderResumedBatchA1, olderResumedBatchA2])
  assert.deepEqual(stoppable.map(j => j.id), ['job-A1', 'job-A2'])

  // PAUSING in a different batch cannot take the stop action from the resumed batch.
  const guide = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources: [
      { id: 'src-doc-1', documentId: 'doc-1', name: 'doc-1.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
      { id: 'src-doc-2', documentId: 'doc-2', name: 'doc-2.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
      { id: 'src-doc-3', documentId: 'doc-3', name: 'doc-3.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
    ],
    jobs: [newerPausingPilotB, olderResumedBatchA1, olderResumedBatchA2],
    schemas: wsWithOnlyA.schemas,
    extractionSchemas: wsWithOnlyA.extractionSchemas,
    currentDocumentId: 'doc-1',
  })
  const pausing = guide.batches.find(b => b.batchExtractionId === 'batch-B')!
  assert.equal(pausing.executionStatus, 'RUNNING')
  assert.equal(pausing.members[0]?.executionStatus, 'PAUSING')
  const runningBatches = guide.batches.filter(b =>
    b.members.some(m => m.executionStatus === 'RUNNING' || m.executionStatus === 'QUEUED'),
  )
  assert.equal(runningBatches.length, 1)
  assert.equal(runningBatches[0]!.members.map(m => m.extractionId).sort().join(','), 'job-A1,job-A2')

  // MEDIUM #9: flushDirtySchemaBeforeQuit retries 'error' state and rejects on 'conflict' or persistent failure.
  let retryCalls = 0
  let currentStatus: 'error' | 'saved' | 'conflict' = 'error'
  const retryableSchema = {
    snapshot: () => ({
      view: 'editing' as const,
      draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }] },
      useBlockedReason: null,
      save: currentStatus === 'error'
        ? { status: 'error' as const, error: new Error('Disk busy') }
        : currentStatus === 'conflict'
          ? { status: 'conflict' as const }
          : { status: 'saved' as const },
    }) as never,
    prepareUse: async () => {
      retryCalls += 1
      currentStatus = 'saved'
      return {} as never
    },
    flush: async () => null,
  }
  await flushDirtySchemaBeforeQuit(retryableSchema)
  assert.equal(retryCalls, 1)

  currentStatus = 'conflict'
  await assert.rejects(() => flushDirtySchemaBeforeQuit(retryableSchema), /template conflict/i)

  const stuckErrorSchema = {
    snapshot: () => ({
      view: 'editing' as const,
      draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }] },
      useBlockedReason: null,
      save: { status: 'error' as const, error: new Error('Disk full') },
    }) as never,
    prepareUse: async () => ({} as never),
    flush: async () => null,
  }
  await assert.rejects(() => flushDirtySchemaBeforeQuit(stuckErrorSchema), /Could not save your template edits before quitting: Disk full/i)

  // MEDIUM #15: Blank template (view === 'editing', 0 fields, recordScope === null) MUST keep Regenerate disabled until scope is chosen.
  const blankSnap = {
    view: 'editing' as const,
    draft: { recordDescription: 'Blank', schemaNodes: [] },
    draftVersion: 1,
    replacementVersion: 0,
    save: null,
    history: [],
    extractionSchemaId: SCHEMA_B,
    schemaName: 'Blank',
    currentRevisionNumber: 1,
    extractableSchemaRevisionId: REV_A1,
    creatingFromRevisionId: null,
    previewingRevisionId: null,
    historicalPreview: null,
    sourceCoverage: null,
    recordScope: null,
    input: null,
    editingBlockedReason: null,
    useBlockedReason: null,
    generating: false,
    generationError: null,
    cancellationError: null,
  }
  const blankGen = computeGenerateAvailability({ schemaSnap: blankSnap, hasSchemaTarget: true, chatBusy: false })
  assert.equal(blankGen.disabled, true)
  assert.equal(blankGen.reason, 'choose one record or many in the chat first')

  // MEDIUM #16: resolveCorrectionTarget returns null when displayed page failed to refresh or lags behind live job.version.
  assert.equal(resolveCorrectionTarget({ id: 'job-1', version: 2 }, false, null), null)
  assert.equal(resolveCorrectionTarget({ id: 'job-1', version: 2 }, false, { jobId: 'job-1', version: 1, failed: true }), null)
  assert.equal(resolveCorrectionTarget({ id: 'job-1', version: 2 }, false, { jobId: 'job-1', version: 1, failed: false }), null)
  assert.deepEqual(
    resolveCorrectionTarget({ id: 'job-1', version: 2 }, false, { jobId: 'job-1', version: 2, failed: false }),
    { extractionId: 'job-1', snapshotVersion: 2 },
  )

  // MEDIUM #18: runCancellableOperation maps 'provider_unavailable' (timeout) to ordinary Error, NEVER AbortError.
  await assert.rejects(
    () => runCancellableOperation(async () => undefined as never, 'op-timeout', undefined, async () => {
      throw 'provider_unavailable'
    }),
    (err: unknown) => err instanceof Error && err.name !== 'AbortError' && (err as { code?: string }).code === 'provider_unavailable',
  )
  await assert.rejects(
    () => runCancellableOperation(async () => undefined as never, 'op-cancel', undefined, async () => {
      throw 'cancelled'
    }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  )

  // LOW #20 + HIGH #2: approvalBlocker rejects reserved field names (_description, __proto__, constructor, prototype) and dirty/saving drafts.
  for (const reserved of ['_description', '__proto__', 'constructor', 'prototype']) {
    const blocked = approvalBlocker({
      ...blankSnap,
      recordScope: 'records',
      draft: { recordDescription: 'Imported', schemaNodes: [{ id: 'f-reserved', name: reserved, type: 'string' }] },
    })
    assert.match(blocked ?? '', /reserved field/i)
  }
  const dirtyBlocked = approvalBlocker({
    ...blankSnap,
    recordScope: 'records',
    draft: { recordDescription: 'Valid', schemaNodes: [{ id: 'f-ok', name: 'title', type: 'string' }] },
    save: { status: 'dirty', acknowledged: {} as never, draft: { recordDescription: 'Valid', schemaNodes: [{ id: 'f-ok', name: 'title', type: 'string' }] }, recordScope: 'records' },
  })
  assert.match(dirtyBlocked ?? '', /finish saving/i)
})

test('Round 4 MEDIUM #4, #5, #7, #18: stale fetchedSchemas invalidation, late save ack guard, restartUnavailableReason, and template-scoped project summary counts', () => {
  const SCHEMA_A = '11111111-1111-4111-8111-111111111111'
  const SCHEMA_B = '22222222-2222-4222-8222-222222222222'
  const REV_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
  const REV_B1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'

  const summaryA = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Template A',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_A1,
    latestRevisionNumber: 1,
    latestOrigin: 'suggestion' as const,
    latestSummary: 'Initial A',
    latestCreatedAt: '2026-12-01T00:00:00.000Z',
    latestStabilisedAt: '2026-12-01T00:01:00.000Z',
    latestFieldCount: 2,
    hasStabilisedRevision: true,
    extractionCount: 1,
  }
  const summaryB = {
    ...summaryA,
    id: SCHEMA_B,
    name: 'Template B',
    latestRevisionId: REV_B1,
    latestStabilisedAt: null,
    hasStabilisedRevision: false,
    extractionCount: 0,
  }

  // MEDIUM #4: Stale fetchedSchemas from earlier data.extractionSchemas reference NEVER overrides fresher workspace data.
  const oldExtractionSchemas = [summaryA]
  const freshExtractionSchemas = [summaryA, summaryB]
  const staleCache = { projectId: PROJECT_ID, sourceRef: oldExtractionSchemas, list: [summaryA] }
  const wsFresh = {
    projects: [],
    projectSources: [],
    projectId: PROJECT_ID,
    jobs: [],
    active: false,
    connections: [],
    sessionMissing: [],
    preparation: null,
    cuda: null,
    codexRuntime: null,
    modelInventory: [],
    preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya' as const, ocrModelChosen: true, wizardNeeded: false },
    roles: { chat: undefined, schema: undefined, extract: undefined },
    sources: [],
    schemas: [],
    extractionSchemas: freshExtractionSchemas,
  }
  const resolvedList = resolveProjectSchemaList(wsFresh, PROJECT_ID, staleCache)
  assert.deepEqual(resolvedList.map(s => s.id), [SCHEMA_A, SCHEMA_B])
  assert.equal(resolveSelectedProjectTemplate(resolvedList, SCHEMA_B)?.id, SCHEMA_B)

  // MEDIUM #5: Late save acknowledgement for template A NEVER switches selectedSchemaId back after unmount or after switching to B.
  assert.equal(shouldSelectMutatedSchema({ mounted: false, currentSelectedSchemaId: SCHEMA_A, mutatedSchemaId: SCHEMA_A }), false)
  assert.equal(shouldSelectMutatedSchema({ mounted: true, currentSelectedSchemaId: SCHEMA_B, mutatedSchemaId: SCHEMA_A }), false)
  assert.equal(shouldSelectMutatedSchema({ mounted: true, currentSelectedSchemaId: null, mutatedSchemaId: SCHEMA_A }), true)
  assert.equal(shouldSelectMutatedSchema({ mounted: true, currentSelectedSchemaId: SCHEMA_A, mutatedSchemaId: SCHEMA_A }), false,
    'autosaving an implicitly selected template is not an explicit user choice')

  // MEDIUM #7: computeRunAvailability exposes restartUnavailableReason when provider is missing, while allowing restart when only openSourceJob is active.
  const validSnap = {
    view: 'editing' as const,
    draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }] },
    draftVersion: 1,
    replacementVersion: 0,
    save: null,
    history: [],
    extractionSchemaId: SCHEMA_A,
    schemaName: 'A',
    currentRevisionNumber: 2,
    extractableSchemaRevisionId: REV_A1,
    creatingFromRevisionId: null,
    previewingRevisionId: null,
    historicalPreview: null,
    sourceCoverage: null,
    recordScope: 'records' as const,
    input: null,
    editingBlockedReason: null,
    useBlockedReason: null,
    generating: false,
    generationError: null,
    cancellationError: null,
  }
  const noProviderRestart = computeRunAvailability({
    schemaSnap: validSnap,
    hasPendingProposal: false,
    hasExtractTarget: false,
    codexUnavailable: false,
    openSourceJob: true,
    savingForRun: false,
    readOnly: false,
    latestActive: false,
  })
  assert.match(noProviderRestart.restartUnavailableReason ?? '', /Configure an extraction model/i)

  const restartInputs = {
    schemaSnap: validSnap,
    hasPendingProposal: false,
    hasExtractTarget: true,
    codexUnavailable: false,
    openSourceJob: true,
    savingForRun: false,
    readOnly: false,
    latestActive: false,
  }
  const unavailable = computeRunAvailability({ ...restartInputs, reasoningUnavailable: 'Missing reasoning key' })
  assert.equal(unavailable.restartUnavailableReason, 'Missing reasoning key')
  assert.equal(unavailable.canRunFromChat, false)
  const fields = { id: 'fields', model: 'extract', provider: 'openai', credential: 'session' }
  const reasoning = { ...fields, id: 'reason', model: 'think' }
  const fresh = {
    roles: { fields, reasoning }, sessionMissing: [], credentialGenerations: { reason: 7 },
    extractionSchemas: [{ id: SCHEMA_A, latestRevisionId: REV_A1 }],
    sources: [{ id: SRC_REV_1, documentId: 'document-1' }],
    jobs: [{ id: 'paused', documentId: 'document-1', state: 'paused', intent: 'PAUSE', controlVersion: 1, inputs: { sourceRevisionId: SRC_REV_1 } }],
  } as unknown as DesktopWorkspaceState
  const adopted = { ...fresh.jobs[0]!, resultSchemaRevisionId: 'published',
    inputs: { ...fresh.jobs[0]!.inputs, schemaRevisionId: 'adopted' } }
  assert.equal(chatRevisionFor(adopted), 'adopted')
  assert.equal(chatRevisionFor({ ...adopted, state: 'failed' }), 'adopted')
  assert.equal(chatRevisionFor({ ...adopted, state: 'complete' }), 'published')
  const offered = { binding: extractionModelBinding(fresh), schema: validSnap, job: fresh.jobs[0]!, sourceId: SRC_REV_1 }
  verifyRestart(fresh, offered, validSnap)
  for (const changed of [
    { ...fresh, sessionMissing: ['reason'] },
    { ...fresh, roles: { ...fresh.roles, reasoning: { ...fresh.roles.reasoning!, model: 'different' } } },
    { ...fresh, roles: { ...fresh.roles, fields: { ...fresh.roles.fields!, model: 'other' } } },
    { ...fresh, credentialGenerations: { reason: 8 } },
  ]) assert.throws(() => verifyRestart(changed, offered, validSnap), /connection_changed/)
  assert.throws(() => verifyRestart(fresh, offered, { ...validSnap, draftVersion: 2 }), /current template/)
  assert.throws(() => verifyRestart({ ...fresh, jobs: [] }, offered, validSnap), /open extraction changed/)
  for (const sources of [[], [{ ...fresh.sources[0]!, id: SRC_REV_2 }], [{ ...fresh.sources[0]!, reprocessing: true as const }]]) {
    assert.throws(() => verifyRestart({ ...fresh, sources }, offered, validSnap), /document changed/)
  }
  const historicalReading = computeRunAvailability({ ...restartInputs, openSourceJob: false, sourceRepresentationCurrent: false })
  assert.equal(historicalReading.canRunFromChat, false)
  assert.match(historicalReading.extractUnavailableReason!, /earlier reading/)
  assert.match(historicalReading.railRunUnavailableReason!, /earlier reading/)
  assert.match(historicalReading.restartUnavailableReason!, /earlier reading/)
  const openJobOnlyRestart = computeRunAvailability(restartInputs)
  const anotherBlocked = computeRunAvailability({ ...restartInputs, blockedByOtherJob: true })
  assert.match(anotherBlocked.restartUnavailableReason ?? '', /open extraction/i)
  assert.equal(openJobOnlyRestart.restartUnavailableReason, null)
  assert.match(openJobOnlyRestart.railRunUnavailableReason ?? '', /open extraction/i)

  // MEDIUM #18: Unreviewed extraction on template A MUST NOT leak into template B's extracted/reviewed counts and suppress B's pilot picker.
  const baseSummary: DesktopWorkspaceState['projects'][number]['summary'] = {
    sourceDocumentCount: 2,
    extractedSourceDocumentCount: 1,
    reviewedSourceDocumentCount: 0,
    staleSourceDocumentCount: 0,
    extractionCount: 1,
    pendingExtractionSourceDocumentCount: 1,
    currentSchemaRevisionId: REV_A1,
    schemaStabilised: true,
    currentSchemaRevisionReviewed: false,
    runningBatch: null,
    phase: 'review',
  }
  const projectedB = projectSummaryForTemplate(
    baseSummary,
    {
      sources: [
        { id: 'src-1', documentId: 'doc-1', name: 'a.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
        { id: 'src-2', documentId: 'doc-2', name: 'b.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
      ],
      schemas: [
        { id: REV_A1, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: true, definition: {} },
        { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, definition: {} },
      ],
      jobs: [{
        id: 'job-A1',
        documentId: 'doc-1',
        state: 'complete',
        intent: 'RUN',
        version: 1,
        epoch: 1,
        unknown: 0,
        error: null,
        reviewed: false,
        inputs: {
          projectId: PROJECT_ID,
          sourceRevisionId: 'src-1',
          sourceName: 'a.pdf',
          schemaRevisionId: REV_A1,
          strategy: 'CATALOG',
          mode: 'single',
          target: {
            id: 'conn-1',
            provider: 'openai',
            model: 'gpt-4o',
            baseUrl: 'https://api.openai.com/v1',
            credential: 'session',
            contextTokens: 32000,
            maxTokens: 4096,
          },
        },
      }],
    },
    summaryB,
  )
  assert.equal(projectedB.phase, 'pilot')
  assert.equal(projectedB.extractionCount, 0)
  assert.equal(projectedB.extractedSourceDocumentCount, 0)
  assert.equal(projectedB.reviewedSourceDocumentCount, 0)
})

test('Round 5 HIGH #2, #3, MEDIUM #5, #6, #10, #11, #12: executable restart guard, same-doc template switch guard, open-input flush, update flush, pinned source rev, eligible pilot docs, and template-scoped review guide', async () => {
  const SCHEMA_A = '44444444-4444-4444-8444-444444444411'
  const SCHEMA_B = '44444444-4444-4444-8444-444444444422'
  const REV_A1 = '55555555-5555-4555-8555-555555555511'
  const REV_B1 = '55555555-5555-4555-8555-555555555522'
  const TARGET = {
    id: 'conn-1',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }

  // HIGH #2: Deleting the template's only field (or having an empty group / duplicate / reserved key)
  // MUST disable restartUnavailableReason BEFORE stopping a paused extraction.
  const baseSnap = {
    view: 'editing' as const,
    draft: { recordDescription: 'Entry', schemaNodes: [] as SavedSchemaDefinition['schemaNodes'] },
    draftVersion: 2,
    replacementVersion: 0,
    save: {
      status: 'saved' as const,
      acknowledged: {
        schemaRevisionId: REV_A1,
        extractionSchemaId: SCHEMA_A,
        revisionNumber: 2,
        recordDescription: 'Entry',
        recordScope: 'document' as const,
        schemaNodes: [],
        stabilisedAt: null,
      },
      draft: { recordDescription: 'Entry', schemaNodes: [] },
      recordScope: 'document' as const,
    },
    history: [],
    extractionSchemaId: SCHEMA_A,
    schemaName: 'A',
    currentRevisionNumber: 2,
    extractableSchemaRevisionId: REV_A1,
    creatingFromRevisionId: null,
    previewingRevisionId: null,
    historicalPreview: null,
    sourceCoverage: null,
    recordScope: 'document' as const,
    input: null,
    editingBlockedReason: null,
    useBlockedReason: null,
    generating: false,
    generationError: null,
    cancellationError: null,
  }
  const zeroFieldAvail = computeRunAvailability({
    schemaSnap: baseSnap,
    hasPendingProposal: false,
    hasExtractTarget: true,
    codexUnavailable: false,
    openSourceJob: true,
    savingForRun: false,
    readOnly: false,
    latestActive: false,
  })
  assert.match(zeroFieldAvail.restartUnavailableReason ?? '', /at least one field/i)
  const zeroFieldNoOpenAvail = computeRunAvailability({
    schemaSnap: baseSnap,
    hasPendingProposal: false,
    hasExtractTarget: true,
    codexUnavailable: false,
    openSourceJob: false,
    savingForRun: false,
    readOnly: false,
    latestActive: false,
  })
  assert.match(zeroFieldNoOpenAvail.extractUnavailableReason ?? '', /at least one field/i)
  assert.match(
    executableTemplateBlocker({
      ...baseSnap,
      draft: {
        recordDescription: 'Entry',
        schemaNodes: [
          { id: 'f1', name: 'title', type: 'string' },
          { id: 'g1', name: 'group', children: [] },
        ],
      },
    }) ?? '',
    /each group/i,
  )
  assert.match(
    executableTemplateBlocker({
      ...baseSnap,
      draft: {
        recordDescription: 'Entry',
        schemaNodes: [
          { id: 'f1', name: 'title', type: 'string' },
          { id: 'f2', name: 'title', type: 'string' },
        ],
      },
    }) ?? '',
    /different name/i,
  )
  assert.match(
    executableTemplateBlocker({
      ...baseSnap,
      draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: '__proto__', type: 'string' }] },
    }) ?? '',
    /reserved field/i,
  )

  // MEDIUM #5: Open inline template input (e.g. "What one record is") MUST block navigation/quit flush even when save.status === 'saved'.
  const openInputSnap = {
    ...baseSnap,
    draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }] },
    input: { id: Symbol('input'), kind: 'description' as const, value: 'Edited record description', error: null, stale: false },
  }
  await assert.rejects(
    () => flushDirtySchemaBeforeQuit({
      snapshot: () => openInputSnap,
      prepareUse: async () => { throw new Error('should not reach prepareUse') },
      flush: async () => null,
    }),
    /Save or cancel your unfinished template edit first/i,
  )

  // MEDIUM #6: Archive installUpdate runs beforeInstallUpdate flush guard BEFORE calling invoke('installUpdate').
  const updateCalls: string[] = []
  const lockEvents: boolean[] = []
  const views: Array<{ error?: string; done?: boolean; waiting?: string }> = []
  const blockedControl = createArchiveControl(
    async <T,>(method: string) => {
      updateCalls.push(method)
      return true as T
    },
    locked => lockEvents.push(locked),
    async () => { throw new Error('Save or cancel your unfinished template edit first.') },
  )
  const blockedOk = await blockedControl.update('2.0.0', view => views.push(view))
  assert.equal(blockedOk, false)
  assert.deepEqual(updateCalls, [])
  assert.match(views.at(-1)?.error ?? '', /unfinished template edit/i)
  assert.equal(blockedControl.locked, false)

  const okControl = createArchiveControl(
    async <T,>(method: string) => {
      updateCalls.push(method)
      return true as T
    },
    () => {},
    async () => { updateCalls.push('flush') },
  )
  const allowedOk = await okControl.update('2.0.0', () => {})
  assert.equal(allowedOk, true)
  assert.deepEqual(updateCalls, ['flush', 'installUpdate'])

  // Backup also flushes pending edits before snapshotting SQLite and aborts if flush fails.
  const backupCalls: string[] = []
  let backupError = ''
  const blockedBackup = createArchiveControl(
    async <T,>(method: string) => {
      backupCalls.push(method)
      return 'FREE-backup-1' as T
    },
    () => {},
    async () => { throw new Error('Save or cancel your unfinished template edit first.') },
  )
  const blockedBackupOk = await blockedBackup.archive('backup', {
    active: false,
    setBusy: () => {},
    setNotice: () => {},
    setError: value => { backupError = value },
    refresh: () => {},
  })
  assert.equal(blockedBackupOk, false)
  assert.deepEqual(backupCalls, [])
  assert.match(backupError, /unfinished template edit/i)

  const okBackup = createArchiveControl(
    async <T,>(method: string) => {
      backupCalls.push(method)
      return 'FREE-backup-2' as T
    },
    () => {},
    async () => { backupCalls.push('flush') },
  )
  const allowedBackupOk = await okBackup.archive('backup', {
    active: false,
    setBusy: () => {},
    setNotice: () => {},
    setError: () => {},
    refresh: () => {},
  })
  assert.equal(allowedBackupOk, true)
  assert.deepEqual(backupCalls, ['flush', 'backup'])

  // HIGH #3 (part 1): selectHistoricalJob routes same-document template switches through guardNavigation BEFORE mutating selection.
  const historySources: DesktopWorkspaceState['sources'] = [
    { id: SRC_REV_1, documentId: DOC_ID, name: 'doc.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
  ]
  const historySchemas: DesktopWorkspaceState['schemas'] = [
    { id: REV_A1, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: false, definition: {} },
    { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, definition: {} },
  ]
  let guardCalled = 0
  let committedJob = ''
  let committedSchema = SCHEMA_A
  selectHistoricalJob({
    job: {
      id: 'job-b-same-doc',
      documentId: DOC_ID,
      inputs: { projectId: PROJECT_ID, sourceRevisionId: SRC_REV_1, sourceName: 'doc.pdf', schemaRevisionId: REV_B1, strategy: 'ARTICLE', mode: 'single', target: TARGET },
    },
    currentDocumentId: DOC_ID,
    currentSelectedSchemaId: SCHEMA_A,
    sources: historySources,
    schemas: historySchemas,
    guardNavigation: () => { guardCalled += 1 /* simulate rejected guard */ },
    commitSelect: (_docId, nextJobId) => { committedJob = nextJobId },
    onSelectSchema: nextSchemaId => { committedSchema = nextSchemaId },
  })
  assert.equal(guardCalled, 1)
  assert.equal(committedJob, '')
  assert.equal(committedSchema, SCHEMA_A)

  // Same document + same template bypasses guard and selects immediately.
  selectHistoricalJob({
    job: {
      id: 'job-a-same-doc',
      documentId: DOC_ID,
      inputs: { projectId: PROJECT_ID, sourceRevisionId: SRC_REV_1, sourceName: 'doc.pdf', schemaRevisionId: REV_A1, strategy: 'ARTICLE', mode: 'single', target: TARGET },
    },
    currentDocumentId: DOC_ID,
    currentSelectedSchemaId: SCHEMA_A,
    sources: historySources,
    schemas: historySchemas,
    guardNavigation: () => { guardCalled += 1 },
    commitSelect: (_docId, nextJobId) => { committedJob = nextJobId },
    onSelectSchema: nextSchemaId => { committedSchema = nextSchemaId },
  })
  assert.equal(guardCalled, 1)
  assert.equal(committedJob, 'job-a-same-doc')

  // MEDIUM #10: resolveDisplayedSourceRevisionId pins Q&A to the inspected extraction's sourceRevisionId on Results.
  const reprocessedSource = { id: SRC_REV_2 }
  const historicalJob = {
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'doc.pdf',
      schemaRevisionId: REV_A1,
      strategy: 'ARTICLE' as const,
      mode: 'single' as const,
      target: TARGET,
    },
  }
  assert.equal(resolveDisplayedSourceRevisionId('results', reprocessedSource, historicalJob), SRC_REV_1)
  assert.equal(resolveDisplayedSourceRevisionId('chat', reprocessedSource, historicalJob), SRC_REV_2)
  assert.equal(resolveDisplayedSourceRevisionId('schema', reprocessedSource, historicalJob), SRC_REV_2)
  for (const view of ['chat', 'schema', 'history', 'results', 'compare'] as const) {
    assert.equal(resolveDisplayedSourceRevisionId(view, reprocessedSource, historicalJob, true), SRC_REV_1)
  }

  // A pilot can include PDFs with unfinished extractions.
  const docA = { id: 'src-a', documentId: 'doc-a', name: 'a.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' }
  const docB = { id: 'src-b', documentId: 'doc-b', name: 'b.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' }
  const docC = { id: 'src-c', documentId: 'doc-c', name: 'c.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' }
  assert.deepEqual(
    eligiblePilotDocuments([docA, docB, docC]),
    [{ id: 'doc-a', name: 'a.pdf' }, { id: 'doc-b', name: 'b.pdf' }, { id: 'doc-c', name: 'c.pdf' }],
  )

  // MEDIUM #12: buildDesktopProjectGuide scoped to selected template B excludes template A's newer unreviewed trial.
  const trialJobA = {
    id: 'job-trial-a',
    documentId: 'doc-a',
    state: 'complete' as const,
    intent: 'RUN' as const,
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: { projectId: PROJECT_ID, sourceRevisionId: 'src-a', sourceName: 'a.pdf', schemaRevisionId: REV_A1, strategy: 'CATALOG' as const, mode: 'sample' as const, batchId: 'batch-a', target: TARGET },
  }
  const trialJobB = {
    id: 'job-trial-b',
    documentId: 'doc-b',
    state: 'complete' as const,
    intent: 'RUN' as const,
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: { projectId: PROJECT_ID, sourceRevisionId: 'src-b', sourceName: 'b.pdf', schemaRevisionId: REV_B1, strategy: 'CATALOG' as const, mode: 'sample' as const, batchId: 'batch-b', target: TARGET },
  }
  const guideSchemas: DesktopWorkspaceState['schemas'] = [
    { id: REV_A1, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: false, createdAt: '2026-12-02T12:00:00.000Z', definition: {} },
    { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, createdAt: '2026-12-01T12:00:00.000Z', definition: {} },
  ]
  const guideB = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources: [docA, docB],
    jobs: [trialJobA, trialJobB],
    schemas: guideSchemas,
    selectedSchemaId: SCHEMA_B,
    currentDocumentId: 'doc-a',
  })
  assert.deepEqual(guideB.batches.map(b => b.schemaRevisionId), [REV_B1])
  assert.deepEqual(guideB.latest.extractions.map(e => e.extractionId), ['job-trial-b'])
  const reviewCard = nextStep({
    view: 'editing',
    generationError: null,
    readOnly: false,
    canGenerate: true,
    asking: false,
    instructionCount: 0,
    sourceDocumentName: 'a.pdf',
    proposal: null,
    recordScope: 'records',
    revision: { id: REV_B1, number: 1, fieldCount: 1 },
    run: { available: true, unavailableReason: null, restartUnavailableReason: null },
    control: null,
    latest: null,
    resultsShown: false,
    dismissed: new Set(),
    project: {
      summary: {
        sourceDocumentCount: 2,
        extractedSourceDocumentCount: 1,
        reviewedSourceDocumentCount: 0,
        staleSourceDocumentCount: 0,
        extractionCount: 1,
        pendingExtractionSourceDocumentCount: 1,
        currentSchemaRevisionId: REV_B1,
        schemaStabilised: false,
        currentSchemaRevisionReviewed: false,
        runningBatch: null,
        phase: 'pilot',
        lastActivityAt: '',
      },
      documents: [{ id: 'doc-a', name: 'a.pdf' }, { id: 'doc-b', name: 'b.pdf' }],
      currentDocumentId: 'doc-a',
      batches: guideB.batches,
      latest: guideB.latest,
      roundId: null,
      busy: false,
      error: null,
    },
  })
  assert.equal(reviewCard?.options[0]?.action, 'open-document')
  assert.deepEqual(reviewCard?.options[0]?.target, {
    sourceDocumentId: 'doc-b',
    extractionId: 'job-trial-b',
    batchExtractionId: trialJobB.inputs.batchId,
  })
})

test('Round 5 HIGH #3 (part 2): useDesktopSchemaRevision retries a deferred template switch once an in-flight/dirty edit finishes saving', async () => {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)

  const SCHEMA_A = '44444444-4444-4444-8444-444444444411'
  const SCHEMA_B = '44444444-4444-4444-8444-444444444422'
  const REV_A1 = {
    schemaRevisionId: '55555555-5555-4555-8555-555555555511',
    extractionSchemaId: SCHEMA_A,
    revisionNumber: 1,
    recordDescription: 'Template A',
    recordScope: 'document' as const,
    schemaNodes: [{ id: 'a1', name: 'alpha', type: 'string' as const }],
    stabilisedAt: null,
    name: 'Template A',
  }
  const REV_B1 = {
    schemaRevisionId: '55555555-5555-4555-8555-555555555522',
    extractionSchemaId: SCHEMA_B,
    revisionNumber: 1,
    recordDescription: 'Template B',
    recordScope: 'records' as const,
    schemaNodes: [{ id: 'b1', name: 'beta', type: 'string' as const }],
    stabilisedAt: null,
    name: 'Template B',
  }

  let controllerRef: ReturnType<typeof useDesktopSchemaRevision> | null = null
  const invoke = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'appendSchemaRevision') {
      const def = params?.definition as SavedSchemaDefinition
      return {
        id: '55555555-5555-4555-8555-555555555512',
        extractionSchemaId: SCHEMA_A,
        revisionNumber: 2,
        definition: def,
        stabilisedAt: null,
      } as T
    }
    return null as T
  }

  function Harness({ rev }: { rev: typeof REV_A1 | typeof REV_B1 }) {
    controllerRef = useDesktopSchemaRevision({
      projectId: PROJECT_ID,
      extractionSchemaId: rev.extractionSchemaId,
      allowSchemaSwitch: true,
      initialRevision: rev,
      invoke,
    })
    return null
  }

  try {
    await React.act(async () => {
      root.render(React.createElement(Harness, { rev: REV_A1 }))
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_A)

    // Make Template A dirty (debounced unsaved edit).
    await React.act(async () => {
      controllerRef!.commit(nodes => [...nodes, { id: 'a2', name: 'added', type: 'string' }], 'edit A')
    })
    assert.equal(controllerRef!.snapshot().save?.status, 'dirty')

    // Switch prop to Template B while A is still dirty: controller refuses immediate switch (keeps A),
    // and desktopSchema MUST NOT swallow B as already observed.
    await React.act(async () => {
      root.render(React.createElement(Harness, { rev: REV_B1 }))
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_A)

    // Once A's save flushes and finishes, the deferred switch to B MUST automatically reconcile.
    await React.act(async () => {
      await controllerRef!.flush()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_B)
    assert.equal(controllerRef!.snapshot().draft?.schemaNodes[0]?.name, 'beta')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, saved)
  }
})

test('Round 6 HIGH #1, #3 + MEDIUM #5, #11 + LOW #12: proposal apply targets A (never deferred B), archive restore/rollback guards edits, regeneration pins R1, safe field counting, and pilot blocker', async () => {
  // HIGH #3: Archive restore & rollback MUST run the unfinished-edit/flush guard before invoking native IPC.
  const archiveCalls: string[] = []
  const errors: string[] = []
  const guardedArchive = createArchiveControl(
    async <T,>(method: string) => {
      archiveCalls.push(method)
      return true as T
    },
    () => {},
    async () => { throw new Error('Save or cancel your unfinished template edit first.') },
  )
  for (const method of ['restore', 'rollback'] as const) {
    errors.length = 0
    const ok = await guardedArchive.archive(method, {
      active: false,
      setBusy: () => {},
      setNotice: () => {},
      setError: msg => errors.push(msg),
      refresh: () => {},
    })
    assert.equal(ok, false)
    assert.deepEqual(archiveCalls, [])
    assert.match(errors.at(-1) ?? '', /unfinished template edit/i)
    assert.equal(guardedArchive.locked, false)
  }
  const okArchive = createArchiveControl(
    async <T,>(method: string) => {
      archiveCalls.push(method)
      return true as T
    },
    () => {},
    async () => { archiveCalls.push('flush') },
  )
  assert.equal(
    await okArchive.archive('restore', {
      active: false,
      setBusy: () => {},
      setNotice: () => {},
      setError: () => {},
      refresh: () => {},
    }),
    true,
  )
  assert.deepEqual(archiveCalls, ['flush', 'restore'])

  // MEDIUM #5: Regenerating from Results passes the displayed extraction's pinned source revision R1 (not reprocessed R2).
  const genCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
  const revForGen: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T00:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Entries',
    recordScope: 'document',
    schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
  }
  const genCtrl = createSchemaEditorController(
    createDesktopSchemaPersistence({
      projectId: PROJECT_ID,
      initial: revForGen,
      invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
        genCalls.push({ method, params })
        if (method === 'listSchemaRevisions') return [] as T
        if (method === 'appendSchemaRevision') {
          return {
            id: REV_2,
            extractionSchemaId: SCHEMA_ID,
            revisionNumber: 2,
            definition: params?.definition,
            stabilisedAt: null,
          } as T
        }
        return null as T
      },
    }),
    { initialDraft: { recordDescription: 'Entries', schemaNodes: revForGen.schemaNodes }, initialRevisionNumber: 1 },
  )
  const displayedR1 = resolveDisplayedSourceRevisionId(
    'results',
    { id: SRC_REV_2 },
    { inputs: { projectId: PROJECT_ID, sourceRevisionId: SRC_REV_1, sourceName: 'doc.pdf', schemaRevisionId: REV_1, strategy: 'ARTICLE', mode: 'single', target: { id: 'c', provider: 'openai', model: 'm', baseUrl: 'u', credential: 'session', contextTokens: 1, maxTokens: 1 } } },
  )!
  await runDesktopSchemaGeneration({
    schema: genCtrl,
    projectId: PROJECT_ID,
    sourceRevisionId: displayedR1,
    instruction: 'Refine fields',
    invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
      genCalls.push({ method, params })
      if (method === 'generateSchema') {
        return { template: { _description: 'Entries', title: 'string' }, fieldDescriptions: [], sourceCoverage: null } as T
      }
      return null as T
    },
  })
  const genCall = genCalls.find(c => c.method === 'generateSchema')
  assert.deepEqual(genCall?.params?.sourceRevisionIds, [SRC_REV_1])
  genCtrl.dispose()

  // MEDIUM #11: countSchemaNodes counts leaf fields safely on WIP drafts with duplicate sibling names without throwing.
  assert.equal(
    countSchemaNodes([
      { id: 'f1', name: 'date', type: 'string' },
      { id: 'f2', name: 'date', type: 'string' },
      { id: 'g1', name: 'group', children: [{ id: 'f3', name: 'place', type: 'string' }] },
    ]),
    3,
  )

  // HIGH #1 (React JSDOM end-to-end): Applying a pending proposal on template A while a switch to B is deferred
  // MUST append A's definition strictly to template A (NEVER template B) before reconciling B once A finishes saving.
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(win.document.getElementById('root')!)

  const SCHEMA_A = '44444444-4444-4444-8444-444444444411'
  const SCHEMA_B = '44444444-4444-4444-8444-444444444422'
  const REV_A1 = {
    schemaRevisionId: '55555555-5555-4555-8555-555555555511',
    extractionSchemaId: SCHEMA_A,
    revisionNumber: 1,
    recordDescription: 'Template A',
    recordScope: 'document' as const,
    schemaNodes: [{ id: 'a1', name: 'alpha', type: 'string' as const }],
    stabilisedAt: null,
    name: 'Template A',
  }
  const REV_B1 = {
    schemaRevisionId: '55555555-5555-4555-8555-555555555522',
    extractionSchemaId: SCHEMA_B,
    revisionNumber: 1,
    recordDescription: 'Template B',
    recordScope: 'records' as const,
    schemaNodes: [{ id: 'b1', name: 'beta', type: 'string' as const }],
    stabilisedAt: null,
    name: 'Template B',
  }
  const appendedRecords: Array<{ extractionSchemaId: string; description: string; fields: string[] }> = []
  let controllerRef: ReturnType<typeof useDesktopSchemaRevision> | null = null
  const invoke = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'appendSchemaRevision') {
      const def = params?.definition as SavedSchemaDefinition
      appendedRecords.push({
        extractionSchemaId: String(params?.extractionSchemaId),
        description: def.recordDescription,
        fields: def.schemaNodes.map(n => n.name),
      })
      return {
        id: '55555555-5555-4555-8555-555555555519',
        extractionSchemaId: String(params?.extractionSchemaId),
        revisionNumber: 2,
        definition: def,
        stabilisedAt: null,
      } as T
    }
    return null as T
  }
  function ProposalSwitchHarness({ rev }: { rev: typeof REV_A1 | typeof REV_B1 }) {
    controllerRef = useDesktopSchemaRevision({
      projectId: PROJECT_ID,
      extractionSchemaId: rev.extractionSchemaId,
      allowSchemaSwitch: true,
      initialRevision: rev,
      invoke,
    })
    return null
  }
  try {
    await React.act(async () => {
      root.render(React.createElement(ProposalSwitchHarness, { rev: REV_A1 }))
    })
    const guard = controllerRef!.markProposal()
    // Defer switch to B while proposal on A is pending.
    await React.act(async () => {
      root.render(React.createElement(ProposalSwitchHarness, { rev: REV_B1 }))
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_A)

    // Apply A's proposal -> MUST stay on A while A is dirty/saving and append strictly to A (never B).
    await React.act(async () => {
      const outcome = guard.apply(nodes => [...nodes, { id: 'a2', name: 'added_on_a', type: 'string' }], 'Apply')
      assert.equal(outcome.ok, true)
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_A)
    await React.act(async () => {
      await controllerRef!.flush()
      await Promise.resolve()
    })
    assert.deepEqual(appendedRecords, [{
      extractionSchemaId: SCHEMA_A,
      description: 'Template A',
      fields: ['alpha', 'added_on_a'],
    }])
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_B)
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, savedGlobals)
  }
})

test('Round 7 HIGH #2 & MEDIUM #3: flushInspectorBeforeExit drains chat writes and returning to active schema A cancels superseded deferred switch to B', async () => {
  // HIGH #2: flushInspectorBeforeExit flushes both schema edits AND persistent project-chat queue.
  const order: string[] = []
  const savedSchema = {
    snapshot: () => ({
      view: 'editing' as const,
      draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }] },
      input: null,
      useBlockedReason: null,
      save: { status: 'saved' as const },
    }) as never,
    prepareUse: async () => ({} as never),
    flush: async () => null,
  }
  await flushInspectorBeforeExit(savedSchema, {
    flush: async () => { order.push('chat-flushed') },
  })
  assert.deepEqual(order, ['chat-flushed'])

  await assert.rejects(
    () => flushInspectorBeforeExit(savedSchema, {
      flush: async () => { throw new Error('Chat write failed') },
    }),
    /Chat write failed/,
  )

  // MEDIUM #3: Pending proposal on A -> select B (deferred) -> select A again -> discard proposal -> stays on A (never adopts B).
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(win.document.getElementById('root')!)

  const SCHEMA_A = '44444444-4444-4444-8444-444444444411'
  const SCHEMA_B = '44444444-4444-4444-8444-444444444422'
  const REV_A1 = {
    schemaRevisionId: '55555555-5555-4555-8555-555555555511',
    extractionSchemaId: SCHEMA_A,
    revisionNumber: 1,
    recordDescription: 'Template A',
    recordScope: 'document' as const,
    schemaNodes: [{ id: 'a1', name: 'alpha', type: 'string' as const }],
    stabilisedAt: null,
    name: 'Template A',
  }
  const REV_B1 = {
    schemaRevisionId: '55555555-5555-4555-8555-555555555522',
    extractionSchemaId: SCHEMA_B,
    revisionNumber: 1,
    recordDescription: 'Template B',
    recordScope: 'records' as const,
    schemaNodes: [{ id: 'b1', name: 'beta', type: 'string' as const }],
    stabilisedAt: null,
    name: 'Template B',
  }
  let controllerRef: ReturnType<typeof useDesktopSchemaRevision> | null = null
  const invoke = async <T,>(method: string): Promise<T> => (method === 'listSchemaRevisions' ? [] as T : null as T)
  function Harness({ rev }: { rev: typeof REV_A1 | typeof REV_B1 }) {
    controllerRef = useDesktopSchemaRevision({
      projectId: PROJECT_ID,
      extractionSchemaId: rev.extractionSchemaId,
      allowSchemaSwitch: true,
      initialRevision: rev,
      invoke,
    })
    return null
  }
  try {
    await React.act(async () => { root.render(React.createElement(Harness, { rev: REV_A1 })) })
    const guard = controllerRef!.markProposal()
    // Select B while proposal pending on A (deferred).
    await React.act(async () => { root.render(React.createElement(Harness, { rev: REV_B1 })) })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_A)
    // Select A again BEFORE discarding proposal -> supersedes deferred B.
    await React.act(async () => { root.render(React.createElement(Harness, { rev: REV_A1 })) })
    // Discard proposal -> microtask MUST NOT adopt superseded B; editor stays on A.
    await React.act(async () => {
      guard.release()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_A)
    assert.equal(controllerRef!.snapshot().draft?.schemaNodes[0]?.name, 'alpha')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, savedGlobals)
  }
})

test('Round 8 HIGH #2, MEDIUM #6, MEDIUM #10, and LOW #15: exit flush waits for corrections and re-checks template edits, admission captures nav before prepareUse, and stale single extractions do not suppress pilot picker', async () => {
  // HIGH #2 + MEDIUM #6: flushInspectorBeforeExit waits for corrections.flush() AND loops to catch template edits made during chat/corrections flush.
  const flushOrder: string[] = []
  let schemaStatus: 'saved' | 'dirty' = 'saved'
  let injectedDirtyOnce = false
  let schemaFlushes = 0
  const evolvingSchema = {
    snapshot: () => ({
      view: 'editing' as const,
      draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }] },
      input: null,
      useBlockedReason: null,
      save: { status: schemaStatus },
    }) as never,
    prepareUse: async () => {
      schemaFlushes += 1
      flushOrder.push(`schema-flush-${schemaFlushes}`)
      schemaStatus = 'saved'
      return {} as never
    },
    flush: async () => {
      schemaFlushes += 1
      flushOrder.push(`schema-flush-${schemaFlushes}`)
      schemaStatus = 'saved'
      return null
    },
  }
  await flushInspectorBeforeExit(
    evolvingSchema,
    {
      flush: async () => {
        flushOrder.push('chat-flush')
        // Simulate researcher editing a template field while chat is waiting on keychain during pass 1.
        if (!injectedDirtyOnce) {
          injectedDirtyOnce = true
          schemaStatus = 'dirty'
        }
      },
      hasPending: () => false,
    },
    {
      flush: async () => { flushOrder.push('corrections-flush') },
      hasPending: () => false,
    },
  )
  assert.equal(schemaFlushes, 1)
  assert.equal(schemaStatus, 'saved')
  assert.deepEqual(flushOrder, [
    'corrections-flush',
    'chat-flush',
    'schema-flush-1',
    'corrections-flush',
    'chat-flush',
  ])

  // HIGH #2: If an in-flight correction save batch fails, flushInspectorBeforeExit rejects so Quit/Navigation aborts.
  await assert.rejects(
    () => flushInspectorBeforeExit(
      evolvingSchema,
      { flush: async () => {} },
      { flush: async () => { throw new Error('Saved 2 of 10 result corrections. Not saved: value-3') } },
    ),
    /Saved 2 of 10 result corrections/,
  )

  // MEDIUM #10: Capturing navigation origin BEFORE prepareUse() prevents switching to History/Template during autosave from being overwritten by Results.
  let nav = { projectId: PROJECT_ID, documentId: DOC_ID, navGen: 1, view: 'chat' as 'chat' | 'history' | 'schema' | 'results' }
  const startNav = { ...nav }
  // User switches to History while prepareUse() is awaiting template autosave.
  nav = { ...nav, navGen: 2, view: 'history' }
  assert.equal(shouldSelectAdmittedExtraction(startNav, nav, 'job-new'), false)

  // LOW #15: Unreviewed single extraction from earlier revision 1 MUST NOT count in projectSummaryForTemplate on revision 2
  // (preventing "Review 1 trial result" from suppressing the normal pilot picker in chatGuide!).
  const SCHEMA_1 = '44444444-4444-4444-8444-444444444499'
  const REV_1 = '55555555-5555-4555-8555-555555555591'
  const REV_2 = '55555555-5555-4555-8555-555555555592'
  const TARGET = {
    id: 'conn-1',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const baseSummary: DesktopWorkspaceState['projects'][number]['summary'] = {
    sourceDocumentCount: 2,
    extractedSourceDocumentCount: 1,
    reviewedSourceDocumentCount: 0,
    staleSourceDocumentCount: 0,
    extractionCount: 1,
    pendingExtractionSourceDocumentCount: 2,
    currentSchemaRevisionId: REV_2,
    schemaStabilised: false,
    currentSchemaRevisionReviewed: false,
    runningBatch: null,
    phase: 'pilot',
  }
  const selectedRev2 = {
    id: SCHEMA_1,
    projectContextId: PROJECT_ID,
    name: 'Letters',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_2,
    latestRevisionNumber: 2,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Edited field',
    latestCreatedAt: '2026-12-02T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 1,
  }
  const sources: DesktopWorkspaceState['sources'] = [
    { id: 'src-1', documentId: 'doc-1', name: 'a.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
    { id: 'src-2', documentId: 'doc-2', name: 'b.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
  ]
  const schemas: DesktopWorkspaceState['schemas'] = [
    { id: REV_1, extractionSchemaId: SCHEMA_1, revisionNumber: 1, approved: false, definition: {} },
    { id: REV_2, extractionSchemaId: SCHEMA_1, revisionNumber: 2, approved: false, definition: {} },
  ]
  const olderSingleJob: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-single-rev1',
    documentId: 'doc-1',
    state: 'complete',
    intent: 'RUN',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: 'src-1',
      sourceName: 'a.pdf',
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      mode: 'single',
      target: TARGET,
    },
  }
  const projectedStale = projectSummaryForTemplate(baseSummary, { sources, schemas, jobs: [olderSingleJob] }, selectedRev2)
  assert.equal(projectedStale.phase, 'pilot')
  assert.equal(projectedStale.extractedSourceDocumentCount, 0)
  assert.equal(projectedStale.reviewedSourceDocumentCount, 0)

  const workflowStale = guidedWorkflow(projectedStale, false)
  assert.equal(workflowStale.next?.action, 'pilot')
  const guide = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources,
    jobs: [olderSingleJob],
    schemas,
    extractionSchemas: [selectedRev2],
    selectedSchemaId: SCHEMA_1,
    currentDocumentId: 'doc-1',
  })
  const stepStale = nextStep({
    view: 'editing',
    generationError: null,
    readOnly: false,
    canGenerate: true,
    asking: false,
    instructionCount: 0,
    sourceDocumentName: 'a.pdf',
    proposal: null,
    recordScope: 'records',
    revision: { id: REV_2, number: 2, fieldCount: 1 },
    run: { available: true, unavailableReason: null, restartUnavailableReason: null },
    control: null,
    latest: null,
    resultsShown: false,
    dismissed: new Set(),
    project: {
      summary: projectedStale,
      sourcesInFlight: false,
      documents: sources.map(s => ({ id: s.documentId, name: s.name })),
      pilotDocuments: sources.map(s => ({ id: s.documentId, name: s.name })),
      currentDocumentId: 'doc-1',
      latest: guide.latest,
      batches: guide.batches,
      busy: false,
      error: null,
    },
  })
  assert.equal(stepStale?.title, 'Try template on a few documents')
  assert.ok(stepStale?.picker, 'pilot picker MUST remain available instead of being suppressed by older single extraction')

  // Contrast: an unreviewed single extraction on the CURRENT revision (rev 2) IS counted and offered for review!
  const currentSingleJob: DesktopWorkspaceState['jobs'][number] = {
    ...olderSingleJob,
    id: 'job-single-rev2',
    inputs: { ...olderSingleJob.inputs, schemaRevisionId: REV_2 },
  }
  const projectedCurrent = projectSummaryForTemplate(baseSummary, { sources, schemas, jobs: [currentSingleJob] }, selectedRev2)
  assert.equal(projectedCurrent.extractedSourceDocumentCount, 1)
  assert.equal(projectedCurrent.reviewedSourceDocumentCount, 0)
  assert.equal(guidedWorkflow(projectedCurrent, false).next?.action, 'review')
})

test('Round 9 MEDIUM #3 & #4, LOW #9, #10, and #11: committingGeneration disables Stop, Project Cancel/tab/template actions suppress late blank-template open, stopped rerun clears superseded review count, and listSchemaRevisions forwards limit & handles compact payloads', async () => {
  // MEDIUM #3 & #4: Stopping during model generation prevents initializeSchemaRevision from ever being invoked.
  const modelDeferred = Promise.withResolvers<unknown>()
  const ipcCalls: Array<{ method: string; params?: Record<string, unknown> }> = []
  const invoke = async <T,>(method: string, params?: object): Promise<T> => {
    ipcCalls.push({ method, params: params as Record<string, unknown> | undefined })
    if (method === 'generateSchema') return (await modelDeferred.promise) as T
    if (method === 'listSchemaRevisions') return [] as T
    return null as T
  }
  const persistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: null,
    debounceMs: 0,
    invoke,
  })
  const controller = createSchemaEditorController(persistence, { initialDraft: null })
  controller.setRecordScope('records')
  const genPromise = runDesktopSchemaGeneration({
    schema: controller,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Extract letters',
    operationId: 'op-cancel-gen',
    invoke,
  })
  await Promise.resolve()
  assert.equal(controller.snapshot().generating, true)
  assert.equal(controller.snapshot().committingGeneration, false)
  controller.cancelGeneration()
  modelDeferred.resolve({
    template: { _description: 'Late', sender: 'string' },
    sourceCoverage: null,
    fieldDescriptions: [],
  })
  const result = await genPromise
  assert.equal(result.createdSchemaId, null)
  assert.equal(ipcCalls.some(call => call.method === 'initializeSchemaRevision'), false)
  assert.equal(controller.snapshot().extractionSchemaId, null)
  controller.dispose()

  // LOW #9: Canceling blank-template creation, switching project tabs, or selecting another template
  // increments actionGen and suppresses late onOpenTemplate even when navGen stays unchanged!
  const overviewOrigin = { projectId: PROJECT_ID, documentId: '', navGen: 4 }
  assert.equal(
    shouldApplyCreatedTemplate({
      mounted: true,
      origin: overviewOrigin,
      current: { ...overviewOrigin },
      startActionGen: 1,
      currentActionGen: 1,
    }),
    true,
  )
  assert.equal(
    shouldApplyCreatedTemplate({
      mounted: true,
      origin: overviewOrigin,
      current: { ...overviewOrigin },
      startActionGen: 1,
      currentActionGen: 2, // e.g. clicked header Cancel, selected another template, or switched project tabs
    }),
    false,
  )

  // LOW #10: Completing an unreviewed single extraction, then rerunning on the SAME revision and stopping
  // the rerun with version 0 MUST NOT leave the superseded extraction suppressing the pilot picker!
  const SCHEMA_10 = '44444444-4444-4444-8444-444444444410'
  const REV_10 = '55555555-5555-4555-8555-555555555510'
  const TARGET_10 = {
    id: 'conn-10',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const summary10 = {
    id: SCHEMA_10,
    projectContextId: PROJECT_ID,
    name: 'Letters',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_10,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Initial',
    latestCreatedAt: '2026-12-01T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 2,
  }
  const sources10: DesktopWorkspaceState['sources'] = [
    { id: 'src-10a', documentId: 'doc-10a', name: 'a.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
    { id: 'src-10b', documentId: 'doc-10b', name: 'b.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
  ]
  const schemas10: DesktopWorkspaceState['schemas'] = [
    { id: REV_10, extractionSchemaId: SCHEMA_10, revisionNumber: 1, approved: false, definition: {} },
  ]
  // Ordered newest-first: stopped rerun (version 0) supersedes earlier completed unreviewed single extraction.
  const jobs10: DesktopWorkspaceState['jobs'] = [
    {
      id: 'job-stopped-rerun',
      documentId: 'doc-10a',
      state: 'stopped',
      intent: 'STOP',
      version: 0,
      epoch: 1,
      unknown: 0,
      error: null,
      reviewed: false,
      inputs: {
        projectId: PROJECT_ID,
        sourceRevisionId: 'src-10a',
        sourceName: 'a.pdf',
        schemaRevisionId: REV_10,
        strategy: 'CATALOG',
        mode: 'single',
        target: TARGET_10,
      },
    },
    {
      id: 'job-earlier-complete',
      documentId: 'doc-10a',
      state: 'complete',
      intent: 'RUN',
      version: 1,
      epoch: 1,
      unknown: 0,
      error: null,
      reviewed: false,
      inputs: {
        projectId: PROJECT_ID,
        sourceRevisionId: 'src-10a',
        sourceName: 'a.pdf',
        schemaRevisionId: REV_10,
        strategy: 'CATALOG',
        mode: 'single',
        target: TARGET_10,
      },
    },
  ]
  const baseSummary10: DesktopWorkspaceState['projects'][number]['summary'] = {
    sourceDocumentCount: 2,
    extractedSourceDocumentCount: 1,
    reviewedSourceDocumentCount: 0,
    staleSourceDocumentCount: 0,
    extractionCount: 2,
    pendingExtractionSourceDocumentCount: 2,
    currentSchemaRevisionId: REV_10,
    schemaStabilised: false,
    currentSchemaRevisionReviewed: false,
    runningBatch: null,
    phase: 'pilot',
  }
  const projected10 = projectSummaryForTemplate(baseSummary10, { sources: sources10, schemas: schemas10, jobs: jobs10 }, summary10)
  assert.equal(projected10.phase, 'pilot')
  assert.equal(projected10.extractedSourceDocumentCount, 0)
  assert.equal(projected10.reviewedSourceDocumentCount, 0)
  assert.equal(guidedWorkflow(projected10, false).next?.action, 'pilot')

  const guide10 = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources: sources10,
    jobs: jobs10,
    schemas: schemas10,
    extractionSchemas: [summary10],
    selectedSchemaId: SCHEMA_10,
    currentDocumentId: 'doc-10a',
  })
  const step10 = nextStep({
    view: 'editing',
    generationError: null,
    readOnly: false,
    canGenerate: true,
    asking: false,
    instructionCount: 0,
    sourceDocumentName: 'a.pdf',
    proposal: null,
    recordScope: 'records',
    revision: { id: REV_10, number: 1, fieldCount: 1 },
    run: { available: true, unavailableReason: null, restartUnavailableReason: null },
    control: null,
    latest: null,
    resultsShown: false,
    dismissed: new Set(),
    project: {
      summary: projected10,
      sourcesInFlight: false,
      documents: sources10.map(s => ({ id: s.documentId, name: s.name })),
      pilotDocuments: sources10.map(s => ({ id: s.documentId, name: s.name })),
      currentDocumentId: 'doc-10a',
      latest: guide10.latest,
      batches: guide10.batches,
      busy: false,
      error: null,
    },
  })
  assert.equal(step10?.title, 'Try template on a few documents')
  assert.ok(step10?.picker)

  // LOW #11: listDesktopSchemaRevisions and persistence.listRevisions forward `limit` in IPC params,
  // handle strictly summary-only `DesktopSchemaRevisionSummary[]` rows (omitting schemaNodes & definition),
  // and fetch full definitions strictly via `getSchemaRevision` (including useDesktopSchemaRevision fallback).
  const listCalls: Array<{ method: string; params?: Record<string, unknown> }> = []
  const compactRevPayload = {
    schemaRevisionId: REV_10,
    extractionSchemaId: SCHEMA_10,
    revisionNumber: 3,
    origin: 'researcher-edit',
    summary: 'Compact revision',
    createdAt: '2026-12-03T00:00:00.000Z',
    stabilisedAt: null,
    definition: {
      recordDescription: 'One letter',
      recordScope: 'records',
      schemaNodes: [{ id: 'n1', name: 'sender', type: 'string' }],
    },
  }
  const summaryOnlyRows = [
    {
      id: REV_10,
      schemaRevisionId: REV_10,
      projectId: PROJECT_ID,
      extractionSchemaId: SCHEMA_10,
      revisionNumber: 3,
      origin: 'researcher-edit',
      summary: 'Latest summary-only row',
      createdAt: '2026-12-03T00:00:00.000Z',
      stabilisedAt: null,
      approved: false,
      sourceCoverage: null,
      recordScope: 'records',
    },
    {
      id: '55555555-5555-4555-8555-555555555509',
      schemaRevisionId: '55555555-5555-4555-8555-555555555509',
      projectId: PROJECT_ID,
      extractionSchemaId: SCHEMA_10,
      revisionNumber: 2,
      origin: 'suggestion',
      summary: 'Earlier summary-only row',
      createdAt: '2026-12-02T00:00:00.000Z',
      stabilisedAt: null,
      approved: false,
      sourceCoverage: null,
      recordScope: 'document',
    },
  ]
  const listInvoke = async <T,>(method: string, params?: object): Promise<T> => {
    listCalls.push({ method, params: params as Record<string, unknown> | undefined })
    if (method === 'listSchemaRevisions') return summaryOnlyRows as T
    if (method === 'getSchemaRevision') return compactRevPayload as T
    if (method === 'listExtractionSchemas') {
      return [{
        id: SCHEMA_10,
        projectContextId: PROJECT_ID,
        name: 'Hydrated Template',
        createdAt: '2026-12-01T00:00:00.000Z',
        latestRevisionId: REV_10,
        latestRevisionNumber: 3,
        latestOrigin: 'researcher-edit',
        latestSummary: 'Latest summary-only row',
        latestCreatedAt: '2026-12-03T00:00:00.000Z',
        latestStabilisedAt: null,
        latestFieldCount: 1,
        hasStabilisedRevision: false,
        extractionCount: 0,
      }] as T
    }
    return null as T
  }
  const directList = await listDesktopSchemaRevisions(SCHEMA_10, listInvoke, 20)
  assert.deepEqual(listCalls[0], { method: 'listSchemaRevisions', params: { extractionSchemaId: SCHEMA_10, limit: 20 } })
  assert.equal(directList.length, 2)
  assert.equal(directList[0]?.recordScope, 'records')
  assert.equal(directList[0]?.summary, 'Latest summary-only row')
  assert.equal(directList[1]?.recordScope, 'document')
  assert.equal(directList[1]?.summary, 'Earlier summary-only row')

  const normalizedCompact = normalizeSchemaRevision(compactRevPayload)
  assert.equal(normalizedCompact.recordDescription, 'One letter')
  assert.equal(normalizedCompact.recordScope, 'records')
  assert.deepEqual(normalizedCompact.schemaNodes, [{ id: 'n1', name: 'sender', type: 'string' }])

  const persistForLimit = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: {
      schemaRevisionId: REV_10,
      extractionSchemaId: SCHEMA_10,
      revisionNumber: 3,
      recordDescription: 'One letter',
      recordScope: 'records',
      schemaNodes: [{ id: 'n1', name: 'sender', type: 'string' }],
      stabilisedAt: null,
    },
    invoke: listInvoke,
  })
  const listed = await persistForLimit.listRevisions(15, new AbortController().signal)
  assert.deepEqual(listCalls[1], { method: 'listSchemaRevisions', params: { extractionSchemaId: SCHEMA_10, limit: 15 } })
  assert.equal(listed.length, 2)
  const fullRev = await persistForLimit.getRevision(REV_10, new AbortController().signal)
  assert.deepEqual(listCalls[2], { method: 'getSchemaRevision', params: { schemaRevisionId: REV_10 } })
  assert.deepEqual(fullRev.schemaNodes, [{ id: 'n1', name: 'sender', type: 'string' }])
  const fetchedHead = await persistForLimit.fetchCurrent?.(new AbortController().signal)
  assert.equal(fetchedHead?.revision.schemaRevisionId, REV_10)
  assert.deepEqual(fetchedHead?.revision.schemaNodes, [{ id: 'n1', name: 'sender', type: 'string' }])
})

test('Round 10 HIGH #3, MEDIUM #4, MEDIUM #8, and LOW #10: compact state.schemas & job.extractionSchemaId, 4 MiB client pre-check, Review read-only reset on hide, and Excel import guard', async () => {
  // HIGH #3 (UI side): Historical jobs carry `extractionSchemaId` when `state.schemas` holds only head revisions.
  const SCHEMA_A = '44444444-4444-4444-8444-444444444101'
  const SCHEMA_B = '44444444-4444-4444-8444-444444444102'
  const REV_A1 = '55555555-5555-4555-8555-555555555101'
  const REV_A2 = '55555555-5555-4555-8555-555555555102'
  const REV_B1 = '55555555-5555-4555-8555-555555555103'
  const TARGET = {
    id: 'conn-r10',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const summaryA = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Template A',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_A2,
    latestRevisionNumber: 2,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Head rev 2',
    latestCreatedAt: '2026-12-02T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 1,
  }
  const summaryB = {
    ...summaryA,
    id: SCHEMA_B,
    name: 'Template B',
    latestRevisionId: REV_B1,
    latestRevisionNumber: 1,
    extractionCount: 0,
  }
  const sources: DesktopWorkspaceState['sources'] = [
    { id: 'src-r10', documentId: 'doc-r10', name: 'letter.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
  ]
  // Notice: `state.schemas` contains ONLY the head revisions (REV_A2 and REV_B1) — REV_A1 is omitted!
  const headOnlySchemas: DesktopWorkspaceState['schemas'] = [
    { id: REV_A2, extractionSchemaId: SCHEMA_A, revisionNumber: 2, approved: false, definition: undefined },
    { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, definition: { recordDescription: 'B', recordScope: 'document', schemaNodes: [{ id: 'b1', name: 'b', type: 'string' }] } },
  ]
  const pilotJobOnRevA1: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-pilot-a1',
    documentId: 'doc-r10',
    extractionSchemaId: SCHEMA_A,
    state: 'complete',
    intent: 'RUN',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: 'src-r10',
      sourceName: 'letter.pdf',
      schemaRevisionId: REV_A1,
      strategy: 'CATALOG',
      mode: 'sample',
      batchId: 'batch-r10',
      target: TARGET,
    },
  }
  const baseSummary: DesktopWorkspaceState['projects'][number]['summary'] = {
    sourceDocumentCount: 1,
    extractedSourceDocumentCount: 0,
    reviewedSourceDocumentCount: 0,
    staleSourceDocumentCount: 0,
    extractionCount: 1,
    pendingExtractionSourceDocumentCount: 1,
    currentSchemaRevisionId: REV_A2,
    schemaStabilised: false,
    currentSchemaRevisionReviewed: false,
    runningBatch: null,
    phase: 'pilot',
  }

  // projectSummaryForTemplate matches pilotJobOnRevA1 to A via job.extractionSchemaId and excludes it from B.
  const projectedA = projectSummaryForTemplate(baseSummary, { sources, schemas: headOnlySchemas, jobs: [pilotJobOnRevA1] }, summaryA)
  assert.equal(projectedA.extractionCount, 1)
  assert.equal(projectedA.extractedSourceDocumentCount, 1)
  const projectedB = projectSummaryForTemplate(baseSummary, { sources, schemas: headOnlySchemas, jobs: [pilotJobOnRevA1] }, summaryB)
  assert.equal(projectedB.extractionCount, 0)
  assert.equal(projectedB.extractedSourceDocumentCount, 0)

  // buildDesktopProjectGuide matches pilotJobOnRevA1 to A and excludes it from B.
  const guideA = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources,
    jobs: [pilotJobOnRevA1],
    schemas: headOnlySchemas,
    extractionSchemas: [summaryA, summaryB],
    selectedSchemaId: SCHEMA_A,
    currentDocumentId: 'doc-r10',
  })
  assert.equal(guideA.batches.length, 1)
  assert.equal(guideA.batches[0]?.extractionSchemaId, SCHEMA_A)
  const guideB = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources,
    jobs: [pilotJobOnRevA1],
    schemas: headOnlySchemas,
    extractionSchemas: [summaryA, summaryB],
    selectedSchemaId: SCHEMA_B,
    currentDocumentId: 'doc-r10',
  })
  assert.equal(guideB.batches.length, 0)

  // selectHistoricalJob resolves SCHEMA_A from job.extractionSchemaId even when REV_A1 is absent from headOnlySchemas.
  let switchedSchema: string | null = null
  selectHistoricalJob({
    job: pilotJobOnRevA1,
    currentDocumentId: 'doc-r10',
    currentSelectedSchemaId: SCHEMA_B,
    sources,
    schemas: headOnlySchemas,
    guardNavigation: fn => fn(),
    commitSelect: () => {},
    onSelectSchema: id => { switchedSchema = id },
  })
  assert.equal(switchedSchema, SCHEMA_A)

  // The same job can later publish with B. A historical link still opens A.
  const transitioned = {
    ...pilotJobOnRevA1, extractionSchemaId: SCHEMA_B,
    templateChanges: [{ from: 1, extractionSchemaId: SCHEMA_A }, { from: 3, extractionSchemaId: SCHEMA_B }],
  }
  for (const [snapshotVersion, expected] of [[2, SCHEMA_A], [3, SCHEMA_B]] as const) {
    switchedSchema = null
    selectHistoricalJob({
      job: transitioned, nextCut: { snapshotVersion, feedbackVersion: 1 },
      currentDocumentId: 'doc-r10', currentSelectedSchemaId: SCHEMA_B, sources, schemas: headOnlySchemas,
      guardNavigation: fn => fn(), commitSelect: () => {}, onSelectSchema: id => { switchedSchema = id },
    })
    assert.equal(switchedSchema, expected)
  }

  // resolveOpenRevision: when row.definition is omitted (over byte budget), MUST return initialRevision: null
  // instead of fabricating an empty schemaNodes: [] draft!
  const omittedDefResult = resolveOpenRevision(
    {
      projects: [],
      projectSources: [],
      sources,
      schemas: headOnlySchemas,
      extractionSchemas: [summaryA, summaryB],
      jobs: [],
      connections: [],
      roles: {},
      preferences: { ocrModel: 'tesseract', wizardNeeded: false },
      active: false,
      modelInventory: [],
    } as unknown as DesktopWorkspaceState,
    SCHEMA_A,
  )
  assert.equal(omittedDefResult.summary?.id, SCHEMA_A)
  assert.equal(omittedDefResult.row?.id, REV_A2)
  assert.equal(omittedDefResult.initialRevision, null)

  // MEDIUM #4 (UI side): Client-side 4 MiB schema pre-check rejects locally BEFORE invoking IPC!
  assert.equal(MAX_SCHEMA_DEFINITION_BYTES, 4 * 1024 * 1024)
  assert.match(explainDesktopError('schema_too_large'), /4 MiB/i)
  assert.match(explainDesktopError('request_too_large'), /16 MB/i)

  const hugeDefinition: SavedSchemaDefinition = {
    recordDescription: 'Huge template',
    recordScope: 'records',
    schemaNodes: [{ id: 'huge', name: 'huge', type: 'string', description: 'x'.repeat(MAX_SCHEMA_DEFINITION_BYTES + 1024) }],
  }
  assert.throws(() => assertSchemaDefinitionSize(hugeDefinition), /4 MiB/i)

  let invokeCalled = 0
  const spyInvoke = async <T,>(): Promise<T> => {
    invokeCalled += 1
    return null as T
  }
  await assert.rejects(
    () => createDesktopExtractionSchema({ projectId: PROJECT_ID, name: 'Huge', definition: hugeDefinition }, spyInvoke),
    /4 MiB/i,
  )
  const sizePersistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: null,
    debounceMs: 0,
    invoke: spyInvoke,
  })
  await assert.rejects(() => sizePersistence.initialize(hugeDefinition, undefined, null, 'records'), /4 MiB/i)
  const existingSizePersistence = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: {
      schemaRevisionId: REV_B1,
      extractionSchemaId: SCHEMA_B,
      revisionNumber: 1,
      recordDescription: 'B',
      recordScope: 'document',
      schemaNodes: [{ id: 'b1', name: 'b', type: 'string' }],
      stabilisedAt: null,
    },
    debounceMs: 0,
    invoke: spyInvoke,
  })
  existingSizePersistence.edit(hugeDefinition, null, 'records')
  await assert.rejects(() => existingSizePersistence.flush(), /4 MiB/i)
  assert.equal(invokeCalled, 0, 'oversized > 4 MiB schema MUST be rejected locally without calling IPC')

  // LOW #10: Opening Excel codebook import blocks late blank-template creation from navigating away.
  const origin = { projectId: PROJECT_ID, documentId: '', navGen: 1 }
  assert.equal(
    shouldApplyCreatedTemplate({
      mounted: true,
      origin,
      current: origin,
      startActionGen: 1,
      currentActionGen: 1,
      importingSchema: true,
    }),
    false,
  )
})

test('Round 10 HIGH #3 (hydration): useDesktopSchemaRevision hydrates omitted state.schemas definitions on-demand without dropping to empty', async () => {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)

  const SCHEMA_A = '44444444-4444-4444-8444-444444444201'
  const SCHEMA_B = '44444444-4444-4444-8444-444444444202'
  const SCHEMA_C = '44444444-4444-4444-8444-444444444203'
  const SCHEMA_D = '44444444-4444-4444-8444-444444444204'
  const SCHEMA_E = '44444444-4444-4444-8444-444444444205'
  const REV_A1 = '55555555-5555-4555-8555-555555555201'
  const REV_B1 = '55555555-5555-4555-8555-555555555202'
  const REV_C1 = '55555555-5555-4555-8555-555555555203'
  const REV_D1 = '55555555-5555-4555-8555-555555555204'
  const REV_D2 = '55555555-5555-4555-8555-555555555214'
  const REV_E1 = '55555555-5555-4555-8555-555555555205'

  const revAInline = {
    schemaRevisionId: REV_A1,
    extractionSchemaId: SCHEMA_A,
    revisionNumber: 1,
    recordDescription: 'Template A',
    recordScope: 'document' as const,
    schemaNodes: [{ id: 'a1', name: 'alpha', type: 'string' as const }],
    stabilisedAt: null,
    name: 'Template A',
  }
  const serverRevisions: Record<string, unknown> = {
    [REV_A1]: {
      id: REV_A1,
      extractionSchemaId: SCHEMA_A,
      revisionNumber: 1,
      stabilisedAt: null,
      definition: { recordDescription: 'Template A', recordScope: 'document', schemaNodes: [{ id: 'a1', name: 'alpha', type: 'string' }] },
    },
    [REV_B1]: {
      id: REV_B1,
      extractionSchemaId: SCHEMA_B,
      revisionNumber: 1,
      stabilisedAt: null,
      definition: { recordDescription: 'Template B', recordScope: 'records', schemaNodes: [{ id: 'b1', name: 'beta_field', type: 'string' }] },
    },
    [REV_C1]: {
      id: REV_C1,
      extractionSchemaId: SCHEMA_C,
      revisionNumber: 1,
      stabilisedAt: null,
      definition: { recordDescription: 'Template C', recordScope: 'records', schemaNodes: [{ id: 'c1', name: 'gamma_field', type: 'string' }] },
    },
    [REV_D1]: {
      id: REV_D1,
      extractionSchemaId: SCHEMA_D,
      revisionNumber: 1,
      stabilisedAt: null,
      definition: { recordDescription: 'Template D', recordScope: 'document', schemaNodes: [{ id: 'd1', name: 'delta_field', type: 'string' }] },
    },
    [REV_E1]: {
      id: REV_E1,
      extractionSchemaId: SCHEMA_E,
      revisionNumber: 1,
      stabilisedAt: null,
      definition: { recordDescription: 'Template E', recordScope: 'records', schemaNodes: [{ id: 'e1', name: 'epsilon_field', type: 'string' }] },
    },
  }

  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>()
  const fetchedIds: string[] = []
  let listCalls = 0
  const invoke = async <T,>(method: string, params?: object): Promise<T> => {
    const p = (params ?? {}) as Record<string, unknown>
    if (method === 'listExtractionSchemas') {
      listCalls += 1
      return [] as T
    }
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'getSchemaRevision') {
      const id = String(p.schemaRevisionId)
      fetchedIds.push(id)
      const gate = gates.get(id)
      if (gate) return (await gate.promise) as T
      return serverRevisions[id] as T
    }
    if (method === 'appendSchemaRevision') {
      return {
        id: REV_D2,
        extractionSchemaId: SCHEMA_D,
        revisionNumber: 2,
        stabilisedAt: null,
        definition: p.definition,
      } as T
    }
    return null as T
  }

  let controllerRef: ReturnType<typeof useDesktopSchemaRevision> | null = null
  type HarnessProps = {
    extractionSchemaId: string | null
    targetRevisionId: string | null
    targetSchemaName: string | null
    initialRevision: Parameters<typeof useDesktopSchemaRevision>[0]['initialRevision']
  }
  function Harness(props: HarnessProps) {
    controllerRef = useDesktopSchemaRevision({
      projectId: PROJECT_ID,
      extractionSchemaId: props.extractionSchemaId,
      targetRevisionId: props.targetRevisionId,
      targetSchemaName: props.targetSchemaName,
      allowSchemaSwitch: true,
      initialRevision: props.initialRevision,
      invoke,
    })
    return null
  }

  try {
    // 1. Mount directly on a template whose state.schemas definition was omitted (gated):
    //    MUST start immediately in view: 'loading' (NOT 'empty'), reject prepareUse(), surface view: 'failed' + error on failure,
    //    and recover cleanly into view: 'editing' on retryHydration()!
    const gateA = Promise.withResolvers<unknown>()
    gates.set(REV_A1, gateA)
    await React.act(async () => {
      root.render(React.createElement(Harness, {
        extractionSchemaId: SCHEMA_A,
        targetRevisionId: REV_A1,
        targetSchemaName: 'Template A',
        initialRevision: null,
      }))
    })
    assert.equal(controllerRef!.snapshot().view, 'loading', 'initial mount on omitted template MUST be loading, not empty')
    assert.equal(controllerRef!.hydration().status, 'loading')
    await assert.rejects(() => controllerRef!.prepareUse(), /finish loading/i)
    assert.deepEqual(controllerRef!.commit(n => n, 'blocked'), { ok: false, reason: 'no-draft' })

    // Fail initial fetch -> view: 'failed' (NOT 'empty'), prepareUse() rejects with error.
    await React.act(async () => {
      gateA.reject(new Error('save_failed'))
      await Promise.resolve()
      await Promise.resolve()
    })
    gates.delete(REV_A1)
    assert.equal(controllerRef!.snapshot().view, 'failed')
    assert.equal(controllerRef!.hydration().status, 'failed')
    assert.match(controllerRef!.hydration().error ?? '', /could not save|disk space/i)
    await assert.rejects(() => controllerRef!.prepareUse())

    // Retry succeeds -> transitions to view: 'editing' with A's real fields (0 listExtractionSchemas calls).
    await React.act(async () => {
      controllerRef!.retryHydration()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(listCalls, 0)
    assert.deepEqual(fetchedIds, [REV_A1, REV_A1])
    assert.equal(controllerRef!.hydration().status, 'idle')
    assert.equal(controllerRef!.snapshot().view, 'editing')
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_A)
    assert.equal(controllerRef!.snapshot().schemaName, 'Template A')
    assert.equal(controllerRef!.snapshot().draft?.schemaNodes[0]?.name, 'alpha')

    // 2. Switch from clean A (inline definition) -> B (omitted definition, gated in-flight):
    //    MUST NOT leave A editable/runnable under B's selection (view: 'loading', draft: null, prepareUse() rejects)!
    await React.act(async () => {
      root.render(React.createElement(Harness, {
        extractionSchemaId: SCHEMA_A,
        targetRevisionId: REV_A1,
        targetSchemaName: 'Template A',
        initialRevision: revAInline,
      }))
    })
    const gateB = Promise.withResolvers<unknown>()
    gates.set(REV_B1, gateB)
    await React.act(async () => {
      root.render(React.createElement(Harness, {
        extractionSchemaId: SCHEMA_B,
        targetRevisionId: REV_B1,
        targetSchemaName: 'Template B',
        initialRevision: null,
      }))
    })
    assert.equal(controllerRef!.snapshot().view, 'loading', 'clean switch to omitted B must mask A with loading')
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_B)
    assert.equal(controllerRef!.snapshot().draft, null)
    await assert.rejects(() => controllerRef!.prepareUse(), /finish loading/i)
    assert.deepEqual(controllerRef!.commit(n => n, 'must not edit A'), { ok: false, reason: 'no-draft' })

    // Fail B fetch -> MUST show failed + Retry (never leaving A active or dropping to 'empty'), then Retry loads B!
    await React.act(async () => {
      gateB.reject('provider_unavailable')
      await Promise.resolve()
      await Promise.resolve()
    })
    gates.delete(REV_B1)
    assert.equal(controllerRef!.snapshot().view, 'failed')
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_B)
    assert.equal(controllerRef!.snapshot().draft, null)
    assert.equal(controllerRef!.hydration().status, 'failed')
    await assert.rejects(() => controllerRef!.prepareUse())
    await React.act(async () => {
      controllerRef!.retryHydration()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.hydration().status, 'idle')
    assert.equal(controllerRef!.snapshot().view, 'editing')
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_B)
    assert.equal(controllerRef!.snapshot().schemaName, 'Template B')
    assert.equal(controllerRef!.snapshot().draft?.schemaNodes[0]?.name, 'beta_field')

    // 3. Stale request cancellation: switch B -> C (slow) -> D (fast); late C response MUST be discarded.
    const gateC = Promise.withResolvers<unknown>()
    gates.set(REV_C1, gateC)
    await React.act(async () => {
      root.render(React.createElement(Harness, {
        extractionSchemaId: SCHEMA_C,
        targetRevisionId: REV_C1,
        targetSchemaName: 'Template C',
        initialRevision: null,
      }))
    })
    await React.act(async () => {
      root.render(React.createElement(Harness, {
        extractionSchemaId: SCHEMA_D,
        targetRevisionId: REV_D1,
        targetSchemaName: 'Template D',
        initialRevision: null,
      }))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_D)
    assert.equal(controllerRef!.snapshot().draft?.schemaNodes[0]?.name, 'delta_field')
    await React.act(async () => {
      gateC.resolve(serverRevisions[REV_C1])
      await Promise.resolve()
      await Promise.resolve()
    })
    gates.delete(REV_C1)
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_D)
    assert.equal(controllerRef!.snapshot().draft?.schemaNodes[0]?.name, 'delta_field')

    // 4. Dirty edit deferral: edit D -> switch to E (omitted definition); E defers until D flushes, then adopts cleanly.
    await React.act(async () => {
      controllerRef!.commit(nodes => [...nodes, { id: 'd2', name: 'extra_d', type: 'string' }], 'edit D')
    })
    assert.equal(controllerRef!.snapshot().save?.status, 'dirty')
    await React.act(async () => {
      root.render(React.createElement(Harness, {
        extractionSchemaId: SCHEMA_E,
        targetRevisionId: REV_E1,
        targetSchemaName: 'Template E',
        initialRevision: null,
      }))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_D, 'must keep dirty D until saved')
    await React.act(async () => {
      await controllerRef!.flush()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().view, 'editing')
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_E)
    assert.equal(controllerRef!.snapshot().schemaName, 'Template E')
    assert.equal(controllerRef!.snapshot().draft?.schemaNodes[0]?.name, 'epsilon_field')

    // 5. True empty reset when both initialRevision and targetRevisionId are null.
    await React.act(async () => {
      root.render(React.createElement(Harness, {
        extractionSchemaId: null,
        targetRevisionId: null,
        targetSchemaName: null,
        initialRevision: null,
      }))
    })
    assert.equal(controllerRef!.snapshot().view, 'empty')
    assert.equal(controllerRef!.snapshot().extractionSchemaId, null)
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, saved)
  }
})

test('Round 11 #3 (transport): desktopProjectChatTransport sends multi-entry appends as one atomic items batch and preserves single-entry format', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
  let failNext: unknown = null
  const invoke = async <T,>(method: string, params?: object): Promise<T> => {
    calls.push({ method, params: params as Record<string, unknown> | undefined })
    if (failNext !== null) {
      const err = failNext
      failNext = null
      throw err
    }
    return null as T
  }
  const transport = desktopProjectChatTransport(invoke)

  // Empty append makes 0 IPC calls.
  await transport.append(PROJECT_ID, [])
  assert.equal(calls.length, 0)

  // Single-entry append preserves `{ projectId, id, entry }` shape and attaches `rejectedId` on error.
  await transport.append(PROJECT_ID, [
    { id: '00000000-0000-4000-8000-000000000001', entry: { kind: 'step', title: 'Extraction', choice: 'Pause' } },
  ])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    method: 'appendProjectChat',
    params: {
      projectId: PROJECT_ID,
      id: '00000000-0000-4000-8000-000000000001',
      entry: { kind: 'step', title: 'Extraction', choice: 'Pause' },
    },
  })
  failNext = 'secret_in_message'
  await assert.rejects(
    () => transport.append(PROJECT_ID, [
      { id: '00000000-0000-4000-8000-000000000002', entry: { kind: 'message', role: 'user', text: 'sk-secret' } },
    ]),
    (err: unknown) => {
      const e = err as Error & { code?: string; rejectedId?: string }
      return e.code === 'secret_in_message' && e.rejectedId === '00000000-0000-4000-8000-000000000002'
    },
  )

  // Multi-entry append sends ONE atomic `{ projectId, items }` IPC call (never splitting doc marker from its entry).
  calls.length = 0
  const batch = [
    { id: '00000000-0000-4000-8000-000000000003', entry: { kind: 'document' as const, sourceDocumentId: 'doc-B', name: 'b.pdf' } },
    { id: '00000000-0000-4000-8000-000000000004', entry: { kind: 'step' as const, title: 'Extraction', choice: 'Pause' } },
  ]
  await transport.append(PROJECT_ID, batch)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    method: 'appendProjectChat',
    params: { projectId: PROJECT_ID, items: batch },
  })

  // Atomic batch rejection propagates `code: 'secret_in_message'` without partial `rejectedId`.
  failNext = 'secret_in_message'
  await assert.rejects(
    () => transport.append(PROJECT_ID, batch),
    (err: unknown) => {
      const e = err as Error & { code?: string; rejectedId?: string }
      return e.code === 'secret_in_message' && e.rejectedId === undefined
    },
  )
})

test('Round 12 #1, #4, #5 & #12: correctionToken forwarding, Clear template after hydration, schema-ID-only hydration, and extraction-run switch guard', async () => {
  // #1: schemaChat & editSchema parse correctionToken and proposeCorrections forwards it (and surfaces connection_changed).
  const TOKEN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
  let failPropose = false
  const invoke = async <T,>(method: string, params?: object): Promise<T> => {
    calls.push({ method, params: params as Record<string, unknown> | undefined })
    if (method === 'editSchema') {
      return { status: 'requested', action: 'correct', focus: null, correctionToken: TOKEN } as T
    }
    if (method === 'schemaChat') {
      return { kind: 'requested', action: 'correct', focus: null, correctionToken: TOKEN } as T
    }
    if (method === 'proposeCorrections') {
      if (failPropose) throw 'connection_changed'
      return {
        extractionId: 'job-1',
        snapshotVersion: 1,
        corrections: [],
        reply: 'Done',
        dropped: [],
        templateChange: null,
        rerun: null,
      } as T
    }
    return null as T
  }
  const chatTransport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => ({ recordDescription: 'Letters', recordScope: 'document', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }] }),
    hasExtraction: () => true,
    invoke,
  })
  const editReply = await chatTransport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Fix record 1 title',
    new AbortController().signal,
    'op-edit-token',
    [],
    null,
    false,
    { view: 'results', results: true },
  )
  assert.equal(editReply.status, 'requested')
  if (editReply.status === 'requested') assert.equal(editReply.correctionToken, TOKEN)

  const preReply = await chatTransport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'Fix record 1 title',
    new AbortController().signal,
    'op-chat-token',
    [],
    null,
  )
  assert.equal(preReply.kind, 'requested')
  if (preReply.kind === 'requested') assert.equal(preReply.correctionToken, TOKEN)

  const corrTransport = desktopResultCorrectionsTransport({ projectId: PROJECT_ID, invoke })
  await corrTransport.propose(
    { extractionId: 'job-1', snapshotVersion: 1 },
    'Fix record 1 title',
    new AbortController().signal,
    'op-corr-token',
    [],
    'results',
    TOKEN,
  )
  const proposeCall = calls.find(c => c.method === 'proposeCorrections')
  assert.equal(proposeCall?.params?.correctionToken, TOKEN)

  failPropose = true
  await assert.rejects(
    () => corrTransport.propose(
      { extractionId: 'job-1', snapshotVersion: 1 },
      'Fix record 1 title',
      new AbortController().signal,
      'op-corr-changed',
      [],
      'results',
      TOKEN,
    ),
    /connection changed/i,
  )

  // #4 & #5: Clear template after hydrating an omitted template stays 'empty' (NOT stuck loading),
  // AND a newly created template with only extractionSchemaId (targetRevisionId: null) enters 'loading'
  // (blocking generate()), surfaces 'failed' on fetch error, and hydrates cleanly on retryHydration().
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)

  const SCHEMA_HYDRATED = '44444444-4444-4444-8444-444444444301'
  const REV_HYDRATED = '55555555-5555-4555-8555-555555555301'
  const SCHEMA_NEW = '44444444-4444-4444-8444-444444444302'
  const REV_NEW = '55555555-5555-4555-8555-555555555302'

  let listGate = Promise.withResolvers<unknown[]>()
  const hydInvoke = async <T,>(method: string, params?: object): Promise<T> => {
    const p = (params ?? {}) as Record<string, unknown>
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'listExtractionSchemas') return (await listGate.promise) as T
    if (method === 'getSchemaRevision') {
      if (p.schemaRevisionId === REV_HYDRATED) {
        return {
          id: REV_HYDRATED,
          extractionSchemaId: SCHEMA_HYDRATED,
          revisionNumber: 1,
          stabilisedAt: null,
          definition: { recordDescription: 'Hydrated', recordScope: 'document', schemaNodes: [{ id: 'h1', name: 'hydrated_field', type: 'string' }] },
        } as T
      }
      if (p.schemaRevisionId === REV_NEW) {
        return {
          id: REV_NEW,
          extractionSchemaId: SCHEMA_NEW,
          revisionNumber: 1,
          stabilisedAt: null,
          definition: { recordDescription: 'New blank template', recordScope: null, schemaNodes: [] },
        } as T
      }
    }
    return null as T
  }

  let controllerRef: ReturnType<typeof useDesktopSchemaRevision> | null = null
  function HydHarness(props: {
    extractionSchemaId: string | null
    targetRevisionId: string | null
    targetSchemaName: string | null
  }) {
    controllerRef = useDesktopSchemaRevision({
      projectId: PROJECT_ID,
      extractionSchemaId: props.extractionSchemaId,
      targetRevisionId: props.targetRevisionId,
      targetSchemaName: props.targetSchemaName,
      allowSchemaSwitch: true,
      initialRevision: null,
      invoke: hydInvoke,
    })
    return null
  }

  try {
    // #4: Hydrate omitted template -> Clear template (`reset()`) -> MUST stay 'empty' & hydration 'idle', never stuck loading!
    await React.act(async () => {
      root.render(React.createElement(HydHarness, {
        extractionSchemaId: SCHEMA_HYDRATED,
        targetRevisionId: REV_HYDRATED,
        targetSchemaName: 'Hydrated Template',
      }))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().view, 'editing')
    assert.equal(controllerRef!.hydration().status, 'idle')

    await React.act(async () => {
      await controllerRef!.reset()
    })
    assert.equal(controllerRef!.snapshot().view, 'empty', 'Clear template after hydration must stay empty, not loading')
    assert.equal(controllerRef!.hydration().status, 'idle')

    // #5: Switch to newly created template with ONLY extractionSchemaId (targetRevisionId: null, initialRevision: null):
    //     starts 'loading' (generate() rejected), failure shows 'failed' + retry, and retry hydrates cleanly into 'editing'!
    await React.act(async () => {
      root.render(React.createElement(HydHarness, {
        extractionSchemaId: SCHEMA_NEW,
        targetRevisionId: null,
        targetSchemaName: null,
      }))
    })
    assert.equal(controllerRef!.snapshot().view, 'loading', 'schema-ID-only hydration must mask with loading')
    assert.equal(controllerRef!.hydration().status, 'loading')
    await assert.rejects(() => controllerRef!.generate(async () => ({})), /finish loading/i)

    await React.act(async () => {
      listGate.reject('provider_unavailable')
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().view, 'failed')
    assert.equal(controllerRef!.hydration().status, 'failed')
    await assert.rejects(() => controllerRef!.generate(async () => ({})))

    listGate = Promise.withResolvers<unknown[]>()
    await React.act(async () => {
      controllerRef!.retryHydration()
    })
    assert.equal(controllerRef!.snapshot().view, 'loading')
    await React.act(async () => {
      listGate.resolve([{ id: SCHEMA_NEW, name: 'New Blank', latestRevisionId: REV_NEW }])
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.hydration().status, 'idle')
    assert.equal(controllerRef!.snapshot().view, 'editing')
    assert.equal(controllerRef!.snapshot().extractionSchemaId, SCHEMA_NEW)
    assert.equal(controllerRef!.snapshot().schemaName, 'New Blank')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, saved)
  }

  // #12: Switching extraction runs on the SAME document & template MUST run guardNavigation so in-flight/failed Review saves are never dropped.
  const sameDocSources: DesktopWorkspaceState['sources'] = [
    { id: SRC_REV_1, documentId: DOC_ID, name: 'doc.pdf', pages: 1, ocr: false, createdAt: '2026-12-01T00:00:00.000Z' },
  ]
  const sameDocSchemas: DesktopWorkspaceState['schemas'] = [
    { id: REV_1, extractionSchemaId: SCHEMA_ID, revisionNumber: 1, approved: false, definition: {} },
  ]
  const job2 = {
    id: 'job-run-2',
    documentId: DOC_ID,
    extractionSchemaId: SCHEMA_ID,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'doc.pdf',
      schemaRevisionId: REV_1,
      strategy: 'ARTICLE' as const,
      mode: 'single' as const,
      target: {
        id: 'conn-1',
        provider: 'openai' as const,
        model: 'gpt-4o',
        baseUrl: 'https://api.openai.com/v1',
        credential: 'session' as const,
        contextTokens: 32000,
        maxTokens: 4096,
      },
    },
  }
  let guardCalls = 0
  let committedJobId = ''
  selectHistoricalJob({
    job: job2,
    currentDocumentId: DOC_ID,
    currentSelectedSchemaId: SCHEMA_ID,
    currentJobId: 'job-run-1',
    sources: sameDocSources,
    schemas: sameDocSchemas,
    guardNavigation: () => { guardCalls += 1 /* simulate aborted flush on Review save failure */ },
    commitSelect: (_docId, nextJobId) => { committedJobId = nextJobId },
    onSelectSchema: () => {},
  })
  assert.equal(guardCalls, 1, 'same-doc same-template job switch MUST invoke guardNavigation')
  assert.equal(committedJobId, '', 'aborted guard MUST block extraction switch')

  assert.equal(shouldGuardJobViewSwitch('job-run-1', 'job-run-2', 'job-run-1'), true)
  assert.equal(shouldGuardJobViewSwitch('job-run-2', '', 'job-run-1'), true)
  assert.equal(shouldGuardJobViewSwitch('job-run-1', '', 'job-run-1'), false)
})

test('switches of decision version within an extraction preserve the guard and browser history', () => {
  const base = { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc', extractionId: 'run' }
  const first = { ...base, reviewCut: { snapshotVersion: 1, feedbackVersion: 1 } }
  const second = { ...base, reviewCut: { snapshotVersion: 1, feedbackVersion: 2 } }
  assert.equal(isLeavingDocumentRoute(first, second), true)
  assert.equal(isLeavingDocumentRoute(first, base), true)
  assert.equal(isLeavingDocumentRoute(first, { ...first }), false)
  let guarded = false
  selectHistoricalJob({
    job: { id: 'run', documentId: 'doc', inputs: { schemaRevisionId: 'schema' } },
    currentDocumentId: 'doc', currentSelectedSchemaId: null, currentJobId: 'run',
    currentCut: first.reviewCut, nextCut: second.reviewCut, sources: [{ documentId: 'doc' }], schemas: [],
    guardNavigation: () => { guarded = true }, commitSelect: assert.fail, onSelectSchema: assert.fail,
  })
  assert.equal(guarded, true)
  let commit, opened
  selectHistoricalJob({
    job: { id: 'run', documentId: 'doc', inputs: { schemaRevisionId: 'schema' } },
    currentDocumentId: 'doc', currentSelectedSchemaId: null, currentJobId: 'another',
    nextCut: first.reviewCut, sources: [{ documentId: 'doc' }], schemas: [],
    guardNavigation: navigate => { commit = navigate },
    commitSelect: (documentId, extractionId, reviewCut) => { opened = { documentId, extractionId, reviewCut } },
    onSelectSchema: assert.fail,
  })
  assert.equal(opened, undefined)
  commit()
  assert.deepEqual(opened, { documentId: 'doc', extractionId: 'run', reviewCut: first.reviewCut })
})

test('Round 13 #1, #5, #6 & #12: editToken forwarding, Regenerate after saving R2 on hydrated omitted R1, admit Review guard, and stale_schema message', async () => {
  // #12: friendly copy for stale_schema
  assert.match(explainDesktopError('stale_schema'), /newer revision.*reload/i)

  // #1: proposeCorrections parses editToken and editSchema forwards editToken (and surfaces connection_changed).
  const EDIT_TOKEN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const tokenCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
  let failEdit = false
  const tokenInvoke = async <T,>(method: string, params?: object): Promise<T> => {
    tokenCalls.push({ method, params: params as Record<string, unknown> | undefined })
    if (method === 'proposeCorrections') {
      return {
        extractionId: 'job-1',
        snapshotVersion: 1,
        corrections: [],
        reply: 'Needs new field',
        dropped: [],
        templateChange: 'Add field notes',
        rerun: null,
        editToken: EDIT_TOKEN,
      } as T
    }
    if (method === 'editSchema') {
      if (failEdit) throw 'connection_changed'
      return { status: 'declined' } as T
    }
    return null as T
  }
  const corrTransport = desktopResultCorrectionsTransport({ projectId: PROJECT_ID, invoke: tokenInvoke })
  const proposed = await corrTransport.propose(
    { extractionId: 'job-1', snapshotVersion: 1 },
    'Add field notes',
    new AbortController().signal,
    'op-corr-r13',
    [],
    'results',
  )
  assert.equal(proposed.editToken, EDIT_TOKEN)

  const chatTransport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => ({ recordDescription: 'Letters', recordScope: 'document', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }] }),
    hasExtraction: () => true,
    invoke: tokenInvoke,
  })
  await chatTransport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Add field notes',
    new AbortController().signal,
    'op-edit-r13',
    [],
    null,
    true,
    null,
    EDIT_TOKEN,
  )
  const editCall = tokenCalls.find(c => c.method === 'editSchema')
  assert.equal(editCall?.params?.editToken, EDIT_TOKEN)

  failEdit = true
  await assert.rejects(
    () => chatTransport.edit(
      { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
      'Add field notes',
      new AbortController().signal,
      'op-edit-r13-changed',
      [],
      null,
      true,
      null,
      EDIT_TOKEN,
    ),
    /connection changed/i,
  )

  // #5: Hydrate omitted R1, edit a field note, then immediately Regenerate before async workspace refresh updates R1 -> R2.
  //     prepareUse() saves R2, and generate() MUST run immediately on R2 instead of blocking on "Wait for the template to finish loading."!
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)

  const SCHEMA_R13 = '44444444-4444-4444-8444-444444444501'
  const REV_R1 = '55555555-5555-4555-8555-555555555501'
  const REV_R2 = '55555555-5555-4555-8555-555555555502'
  const REV_R3 = '55555555-5555-4555-8555-555555555503'
  const genInvocations: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
  let appendCount = 0
  const r13Invoke = async <T,>(method: string, params?: object): Promise<T> => {
    const p = (params ?? {}) as Record<string, unknown>
    genInvocations.push({ method, params: p })
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'getSchemaRevision' && p.schemaRevisionId === REV_R1) {
      return {
        id: REV_R1,
        extractionSchemaId: SCHEMA_R13,
        revisionNumber: 1,
        stabilisedAt: null,
        definition: { recordDescription: 'Letters', recordScope: 'document', schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' }] },
      } as T
    }
    if (method === 'appendSchemaRevision') {
      appendCount += 1
      return {
        id: appendCount === 1 ? REV_R2 : REV_R3,
        extractionSchemaId: SCHEMA_R13,
        revisionNumber: appendCount + 1,
        stabilisedAt: null,
        definition: p.definition,
      } as T
    }
    if (method === 'generateSchema') {
      return {
        template: {
          recordDescription: 'Letters regenerated',
          recordScope: 'document',
          schemaNodes: [{ id: 'f1', name: 'sender', type: 'string', description: 'Regenerated with note' }],
        },
        sourceCoverage: { complete: true },
        fieldDescriptions: [],
      } as T
    }
    return null as T
  }

  let controllerRef: ReturnType<typeof useDesktopSchemaRevision> | null = null
  function R13Harness() {
    // Workspace refresh intentionally stays stale at REV_R1 (rev 1) with omitted definition!
    controllerRef = useDesktopSchemaRevision({
      projectId: PROJECT_ID,
      extractionSchemaId: SCHEMA_R13,
      targetRevisionId: REV_R1,
      targetRevisionNumber: 1,
      targetSchemaName: 'Omitted Template',
      allowSchemaSwitch: true,
      initialRevision: null,
      invoke: r13Invoke,
    })
    return null
  }

  try {
    await React.act(async () => {
      root.render(React.createElement(R13Harness))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(controllerRef!.snapshot().view, 'editing')
    assert.equal(controllerRef!.hydration().status, 'idle')

    // Edit field note (dirty), then immediately Regenerate BEFORE workspace state catches up from R1 to R2.
    await React.act(async () => {
      controllerRef!.commit(nodes => nodes.map(n => ({ ...n, description: 'Researcher note' })), 'edit note')
    })
    assert.equal(controllerRef!.snapshot().save?.status, 'dirty')

    await React.act(async () => {
      await runDesktopSchemaGeneration({
        schema: controllerRef!,
        projectId: PROJECT_ID,
        sourceRevisionId: SRC_REV_1,
        instruction: 'Keep researcher note',
        invoke: r13Invoke,
      })
    })
    assert.equal(controllerRef!.hydration().status, 'idle')
    assert.equal(controllerRef!.snapshot().view, 'editing')
    const genCall = genInvocations.find(c => c.method === 'generateSchema')
    assert.equal(genCall?.params?.baseRevisionId, REV_R2, 'generateSchema must run immediately against saved R2')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, saved)
  }

  // #6: guardAdmitForActiveDocument blocks admission when active document's manual Review save failed,
  //     and allows admission when active document is NOT among the admitted sources.
  let flushCalls = 0
  const failingReviewFlush = async () => {
    flushCalls += 1
    throw new Error('Remove the API key from your message before sending.')
  }
  await assert.rejects(
    () => guardAdmitForActiveDocument({
      activeSourceRevisionId: SRC_REV_1,
      sourceRevisionIds: [SRC_REV_2, SRC_REV_1],
      ensureBeforeExit: failingReviewFlush,
    }),
    /API key/i,
  )
  assert.equal(flushCalls, 1)

  // Unrelated document admission does NOT get blocked by active doc's Review.
  await guardAdmitForActiveDocument({
    activeSourceRevisionId: SRC_REV_1,
    sourceRevisionIds: [SRC_REV_2],
    ensureBeforeExit: failingReviewFlush,
  })
  assert.equal(flushCalls, 1)
})

test('Round 14 #11, #12, #15 & #16: post-admit Review guard pins old job, active tab reselect cancels Shell.navigate, IPC sanitizes UTF-16, and no-op regen keeps researcher-edit attribution', async () => {
  const DOC_1 = 'doc-r14-1'
  // #11: If a manual Review save fails while admission was running, commitAdmittedJobSelection keeps the old
  //      Review mounted by pinning previousShownJobId (when jobId was implicit `latest`) and refuses to switch to job-2.
  const selectedAdmitted: Array<[string, string]> = []
  const pinnedPrev: Array<[string, string]> = []
  const navOrigin = { projectId: PROJECT_ID, documentId: DOC_1, navGen: 1, view: 'results' as const }
  const blockedSelection = await commitAdmittedJobSelection({
    activeSourceRevisionId: SRC_REV_1,
    documentId: DOC_1,
    sourceRevisionIds: [SRC_REV_1],
    matchedJobId: 'job-new-2',
    previousShownJobId: 'job-old-1',
    explicitJobId: '',
    origin: navOrigin,
    readLocation: () => navOrigin,
    ensureBeforeExit: async () => { throw new Error('Manual Review save failed') },
    onSelectAdmitted: (d, j) => selectedAdmitted.push([d, j]),
    onPinPreviousJob: (d, j) => pinnedPrev.push([d, j]),
  })
  assert.equal(blockedSelection, undefined)
  assert.deepEqual(selectedAdmitted, [])
  assert.deepEqual(pinnedPrev, [[DOC_1, 'job-old-1']])

  // Clean flush succeeds -> switches cleanly to job-new-2.
  const allowedSelection = await commitAdmittedJobSelection({
    activeSourceRevisionId: SRC_REV_1,
    documentId: DOC_1,
    sourceRevisionIds: [SRC_REV_1],
    matchedJobId: 'job-new-2',
    previousShownJobId: 'job-old-1',
    explicitJobId: '',
    origin: navOrigin,
    readLocation: () => navOrigin,
    ensureBeforeExit: async () => {},
    onSelectAdmitted: (d, j) => selectedAdmitted.push([d, j]),
    onPinPreviousJob: (d, j) => pinnedPrev.push([d, j]),
  })
  assert.equal(allowedSelection, 'job-new-2')
  assert.deepEqual(selectedAdmitted, [[DOC_1, 'job-new-2']])

  // #15: sanitizeForIpc replaces lone UTF-16 surrogates in strings, nested arrays, and plain-object keys/values,
  //      and desktopProjectChatTransport.append never forwards a lone high surrogate over IPC.
  const loneHigh = `prefix${'\ud83d'}suffix`
  const sanitized = sanitizeForIpc({
    [loneHigh]: ['ok', loneHigh, { nested: `${'x'.repeat(5)}\udc00` }],
    validEmoji: '📄',
  }) as Record<string, unknown>
  for (const [k, v] of Object.entries(sanitized)) {
    assert.equal(k.isWellFormed(), true)
    assert.equal(JSON.stringify(v).isWellFormed(), true)
  }
  assert.equal(sanitized.validEmoji, '📄')
  const chatAppendPayloads: unknown[] = []
  const chatTransport = desktopProjectChatTransport(async <T,>(_method: string, params?: object) => {
    chatAppendPayloads.push(params)
    return null as T
  })
  await chatTransport.append(PROJECT_ID, [
    { id: 'msg-1', entry: { kind: 'message', role: 'assistant', text: loneHigh } },
  ])
  const sentSingle = chatAppendPayloads[0] as { entry: { text: string } }
  assert.equal(sentSingle.entry.text.isWellFormed(), true)
  assert.equal(sentSingle.entry.text, 'prefix\ufffdsuffix')

  // #16: Desktop unchanged regeneration clears staged generation provenance so the next manual edit
  //      records origin: 'researcher-edit', summary: 'Edited template', and omits sourceCoverage.
  const desktopAppends: Array<{ origin: unknown; summary: unknown; sourceCoverage: unknown }> = []
  const desktopRev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T00:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Entries',
    recordScope: 'document',
    schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: 'Entry title' }],
  }
  const desktopInvoke = async <T,>(method: string, params?: object): Promise<T> => {
    const p = (params ?? {}) as Record<string, unknown>
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'generateSchema') {
      return {
        template: { _description: 'Entries', title: 'string' },
        fieldDescriptions: [{ path: ['title'], description: 'Entry title' }],
        sourceCoverage: { complete: false, sourceCharacters: 500, omitted: [{ page: 1, start: 10, end: 20 }] },
      } as T
    }
    if (method === 'appendSchemaRevision') {
      desktopAppends.push({
        origin: p.origin,
        summary: p.summary,
        sourceCoverage: p.sourceCoverage,
      })
      return {
        id: REV_2,
        extractionSchemaId: SCHEMA_ID,
        revisionNumber: 2,
        definition: p.definition,
        stabilisedAt: null,
      } as T
    }
    return null as T
  }
  const desktopCtrl = createSchemaEditorController(
    createDesktopSchemaPersistence({
      projectId: PROJECT_ID,
      initial: desktopRev1,
      debounceMs: 0,
      invoke: desktopInvoke,
    }),
    {
      initialDraft: { recordDescription: desktopRev1.recordDescription, schemaNodes: desktopRev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: REV_1,
      initialSourceCoverage: null,
    },
  )
  await runDesktopSchemaGeneration({
    schema: desktopCtrl,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Regenerate unchanged',
    invoke: desktopInvoke,
  })
  assert.equal(desktopAppends.length, 0, 'identical regeneration must short-circuit without appending')
  desktopCtrl.commit(
    nodes => [...nodes, { id: 'f2', name: 'author', type: 'string' }],
    'Add author manually',
  )
  await desktopCtrl.flush()
  assert.deepEqual(desktopAppends, [
    { origin: 'researcher-edit', summary: 'Edited template', sourceCoverage: undefined },
  ])
  desktopCtrl.dispose()

  // #12: Clicking Home in Desktop Shell sidebar while a flush is pending, then reselecting active doc A
  //      (via tab strip OR sidebar) before the flush resolves, MUST cancel pending Home navigation and keep user on A.
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    localStorage: globalThis.localStorage,
    matchMedia: globalThis.matchMedia,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  const mockMatchMedia = () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })
  Object.defineProperty(win, 'matchMedia', { value: mockMatchMedia, configurable: true, writable: true })
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    AbortController: win.AbortController,
    AbortSignal: win.AbortSignal,
    localStorage: win.localStorage,
    matchMedia: mockMatchMedia,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const navCalls: Array<{ projectId: string; documentId?: string }> = []
  let beforeNavCalls = 0
  let navGate = Promise.withResolvers<boolean>()
  const shellData = {
    projects: [{ id: PROJECT_ID, name: 'Project Alpha', summary: { sourceDocumentCount: 1, extractionSchemaCount: 0, approvedSchemaCount: 0, extractionCount: 0, pendingExtractionSourceDocumentCount: 1, reviewedExtractionCount: 0, latestExtractionStatus: null, lastActivityAt: '' } }],
    projectSources: [{ id: SRC_REV_1, projectId: PROJECT_ID, name: 'doc-a.pdf', pages: 1, documentId: DOC_1 }],
    sources: [{ id: SRC_REV_1, documentId: DOC_1, name: 'doc-a.pdf', pages: 1 }],
    schemas: [],
    extractionSchemas: [],
    jobs: [],
    connections: [],
    roles: { chat: null, schema: null, extract: null },
    active: false,
    preferences: { ocrModel: 'surya' as const },
  } as unknown as DesktopWorkspaceState

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Shell,
          {
            data: shellData,
            projectId: PROJECT_ID,
            documentId: DOC_1,
            onProject: (id: string, docId?: string) => navCalls.push({ projectId: id, documentId: docId }),
            onBeforeNavigate: () => {
              beforeNavCalls += 1
              return navGate.promise
            },
            onConfigure: () => {},
            session: null,
          },
          () => React.createElement('div', null, 'Doc A body'),
        ),
      )
      await Promise.resolve()
    })

    // (a) Click Home in sidebar -> reselect active tab doc-a.pdf in DocumentTabBar -> resolve flush -> stays on A!
    const homeBtn = container.querySelector('a[aria-label="Studio home"]') as HTMLElement | null
    const tabA = container.querySelector('[role="tab"]') as HTMLElement | null
    assert.ok(homeBtn, 'Home navigation control must render in Shell')
    assert.ok(tabA, 'Active document tab A must render in Shell')

    await React.act(async () => {
      homeBtn!.click()
      await Promise.resolve()
    })
    assert.equal(beforeNavCalls, 1, 'clicking Home must start guarded Shell navigation')
    await React.act(async () => {
      tabA!.click()
      await Promise.resolve()
    })
    await React.act(async () => {
      navGate.resolve(true)
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.deepEqual(navCalls, [], 'reselecting active tab A MUST cancel pending Shell.navigate(Home)')

    // (b) Click Home again -> reselect doc-a.pdf in sidebar tree -> resolve flush -> stays on A!
    navGate = Promise.withResolvers<boolean>()
    const sidebarDocA = [...container.querySelectorAll('aside a, aside button')].find(el => el.textContent?.includes('doc-a.pdf')) as HTMLElement | undefined
    assert.ok(sidebarDocA, 'Sidebar document link for doc-a.pdf must render')
    await React.act(async () => {
      homeBtn!.click()
      await Promise.resolve()
    })
    assert.equal(beforeNavCalls, 2, 'second Home click must start guarded Shell navigation')
    await React.act(async () => {
      sidebarDocA!.click()
      await Promise.resolve()
    })
    await React.act(async () => {
      navGate.resolve(true)
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.deepEqual(navCalls, [], 'reselecting active doc A in sidebar MUST cancel pending Shell.navigate(Home)')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, saved)
  }
})

test('Round 15 #2, #9, #12 & #13: generateToken forwarding, Review lock until admitted job arrives in state.jobs, App.guardNavigation cancellation, and deleted sole template cleanup', async () => {
  // #2: desktopSchemaChatTransport preserves generateToken on requested replies, and runDesktopSchemaGeneration
  //     forwards generateToken into generateSchema IPC ONLY when provided (omitted on manual Generate).
  const GEN_TOKEN = '34343434-3434-4343-8343-343434343434'
  const chatTransport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => null,
    hasExtraction: () => false,
    invoke: async <T,>(method: string) => {
      if (method === 'schemaChat') {
        return { kind: 'requested', action: 'confirm', focus: null, generateToken: GEN_TOKEN } as T
      }
      return null as T
    },
  })
  const chatReply = await chatTransport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'yes',
    new AbortController().signal,
    'op-r15-1',
    [],
    'Generate template',
  )
  assert.deepEqual(chatReply, { kind: 'requested', action: 'confirm', focus: null, generateToken: GEN_TOKEN })

  const genPayloads: Array<Record<string, unknown>> = []
  const genRev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T00:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Entries',
    recordScope: 'records',
    schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
  }
  const genInvoke = async <T,>(method: string, params?: object): Promise<T> => {
    const p = (params ?? {}) as Record<string, unknown>
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'generateSchema') {
      genPayloads.push(p)
      return { template: { _description: 'Entries', title: 'string' }, fieldDescriptions: [], sourceCoverage: null } as T
    }
    if (method === 'appendSchemaRevision') {
      return { id: REV_2, extractionSchemaId: SCHEMA_ID, revisionNumber: 2, definition: p.definition, stabilisedAt: null } as T
    }
    return null as T
  }
  const genCtrl = createSchemaEditorController(
    createDesktopSchemaPersistence({ projectId: PROJECT_ID, initial: genRev1, debounceMs: 0, invoke: genInvoke }),
    { initialDraft: { recordDescription: genRev1.recordDescription, schemaNodes: genRev1.schemaNodes }, initialRevisionNumber: 1, initialExtractableRevisionId: REV_1 },
  )
  await runDesktopSchemaGeneration({
    schema: genCtrl,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Generate with token',
    generateToken: GEN_TOKEN,
    invoke: genInvoke,
  })
  assert.equal(genPayloads[0]?.generateToken, GEN_TOKEN)
  await runDesktopSchemaGeneration({
    schema: genCtrl,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Manual generate without token',
    invoke: genInvoke,
  })
  assert.equal('generateToken' in (genPayloads[1] ?? {}), false)
  genCtrl.dispose()

  // #9: Review stays locked AFTER admit returns while pendingAdmittedJob is missing from state.jobs,
  //     and unlocks only once state.jobs includes the newly admitted job (or document switches).
  const DOC_1 = 'doc-r15-1'
  const DOC_2 = 'doc-r15-2'
  assert.equal(
    isReviewLockedForAdmission({
      activeSourceRevisionId: SRC_REV_1,
      activeDocumentId: DOC_1,
      admittingSources: {},
      pendingAdmittedJob: { documentId: DOC_1, jobId: 'job-new' },
      jobs: [{ id: 'job-old' }],
    }),
    true,
    'Review MUST stay locked during slow workspace refresh before job-new appears in state.jobs',
  )
  assert.equal(
    isReviewLockedForAdmission({
      activeSourceRevisionId: SRC_REV_1,
      activeDocumentId: DOC_1,
      admittingSources: {},
      pendingAdmittedJob: { documentId: DOC_1, jobId: 'job-new' },
      jobs: [{ id: 'job-new' }, { id: 'job-old' }],
    }),
    false,
    'Review unlocks once job-new arrives in state.jobs',
  )
  assert.equal(
    isReviewLockedForAdmission({
      activeSourceRevisionId: SRC_REV_2,
      activeDocumentId: DOC_2,
      admittingSources: {},
      pendingAdmittedJob: { documentId: DOC_1, jobId: 'job-new' },
      jobs: [{ id: 'job-old' }],
    }),
    false,
    'Unrelated document DOC_2 is not locked by DOC_1 pending admission',
  )

  // #12: App.guardNavigation (used by Open project page & historical extraction selection) is cancelled
  //      when active-tab reselection notifies onSupersedeNavigation before the flush settles.
  const appNavSeqRef = { current: 0 }
  const flushGate = Promise.withResolvers<void>()
  let committedOpenProject = false
  const pendingOpenProject = runGuardedNavigation({
    seqRef: appNavSeqRef,
    flushBeforeLeave: () => flushGate.promise,
    navigate: () => { committedOpenProject = true },
  })
  // Simulate active-tab reselection superseding app-level navigation while flush is in flight.
  appNavSeqRef.current += 1
  flushGate.resolve()
  assert.equal(await pendingOpenProject, false)
  assert.equal(committedOpenProject, false, 'superseded Open project page navigation MUST NOT close active document')

  // Without superseding, guarded navigation commits cleanly once flush resolves.
  const flushGate2 = Promise.withResolvers<void>()
  let committedSecond = false
  const secondNav = runGuardedNavigation({
    seqRef: appNavSeqRef,
    flushBeforeLeave: () => flushGate2.promise,
    navigate: () => { committedSecond = true },
  })
  flushGate2.resolve()
  assert.equal(await secondNav, true)
  assert.equal(committedSecond, true)

  // #13: Deleting the project's sole selected template must NEVER re-pin the deleted ID from stale summaries
  //      or preserve an obsolete ID when refreshed summaries become empty `[]`.
  const soleSummary = {
    id: 'schema-sole',
    projectContextId: PROJECT_ID,
    name: 'Sole Template',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_1,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Initial',
    latestCreatedAt: '2026-12-01T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 0,
  }
  const deletedSet = new Set(['schema-sole'])
  assert.equal(
    pinSelectedTemplateId(null, [soleSummary], null, deletedSet),
    null,
    'stale summaries containing deleted sole template must NOT re-pin it',
  )
  assert.equal(
    pinSelectedTemplateId('schema-sole', [], null, null),
    null,
    'empty refreshed summaries must clear obsolete selectedSchemaId to null',
  )
  assert.equal(
    pinSelectedTemplateId('schema-new', [], 'schema-new', null),
    'schema-new',
    'newly created pendingCreatedSchemaId is still preserved before refresh includes it',
  )
})

test('Round 16 #2, #3, #8 & #11: extractToken forwarding, pre-autosave expectedTarget capture, resilient batch stop on terminal_extraction, and template-scoped latestJob', async () => {
  const TARGET_A = {
    id: 'conn-a',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const TARGET_B = {
    id: 'conn-b',
    provider: 'openai-compatible' as const,
    model: 'llama-3.3',
    baseUrl: 'https://provider-b.example/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }

  // #2 & #3: desktopSchemaChatTransport preserves extractToken on requested replies, captures initiating chat/schema
  //          targets BEFORE slow autosave, and sends pre-autosave expectedTarget / expectedSchemaTarget even if live
  //          providers switch to TARGET_B before IPC fires.
  const EXTRACT_TOKEN_CHAT = '51515151-5151-4515-8515-515151515151'
  const EXTRACT_TOKEN_EDIT = '62626262-6262-4626-8626-626262626262'
  let liveChatTarget: typeof TARGET_A | typeof TARGET_B | undefined = TARGET_A
  let liveSchemaTarget: typeof TARGET_A | typeof TARGET_B | undefined = TARGET_A
  const chatIpcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const draftDef: SavedSchemaDefinition = {
    recordDescription: 'Letters',
    schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' }],
  }
  const transport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => draftDef,
    hasExtraction: () => true,
    getChatTarget: () => liveChatTarget,
    getSchemaTarget: () => liveSchemaTarget,
    invoke: async <T,>(method: string, params?: object): Promise<T> => {
      chatIpcCalls.push({ method, params: (params ?? {}) as Record<string, unknown> })
      if (method === 'schemaChat') {
        return { kind: 'requested', action: 'confirm', focus: null, extractToken: EXTRACT_TOKEN_CHAT } as T
      }
      if (method === 'editSchema') {
        return { status: 'requested', action: 'confirm', focus: null, extractToken: EXTRACT_TOKEN_EDIT } as T
      }
      return null as T
    },
  })

  // Capture targets BEFORE switching live providers to TARGET_B (simulating slow pre-IPC autosave).
  const capturedA = transport.captureTargets?.()
  assert.deepEqual(capturedA, { chat: TARGET_A, schema: TARGET_A })
  liveChatTarget = TARGET_B
  liveSchemaTarget = TARGET_B

  const chatRes = await transport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'yes',
    new AbortController().signal,
    'op-r16-chat',
    [],
    'Try template on a few documents',
    capturedA,
  )
  assert.deepEqual(chatRes, { kind: 'requested', action: 'confirm', focus: null, extractToken: EXTRACT_TOKEN_CHAT })
  assert.deepEqual(chatIpcCalls[0]?.params.expectedTarget, TARGET_A)

  const editRes = await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'yes',
    new AbortController().signal,
    'op-r16-edit',
    [],
    'Try template on a few documents',
    false,
    null,
    undefined,
    capturedA,
  )
  assert.deepEqual(editRes, { status: 'requested', action: 'confirm', focus: null, extractToken: EXTRACT_TOKEN_EDIT })
  assert.deepEqual(chatIpcCalls[1]?.params.expectedTarget, TARGET_A)
  assert.deepEqual(chatIpcCalls[1]?.params.expectedSchemaTarget, TARGET_A)

  // Direct edit omits expectedTarget (uses schema connection directly) and still sends pre-autosave expectedSchemaTarget.
  await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Add field',
    new AbortController().signal,
    'op-r16-direct',
    [],
    null,
    true,
    null,
    undefined,
    capturedA,
  )
  assert.equal('expectedTarget' in (chatIpcCalls[2]?.params ?? {}), false)
  assert.deepEqual(chatIpcCalls[2]?.params.expectedSchemaTarget, TARGET_A)

  // If schema target was unassigned at capture time and assigned to B during autosave, edit MUST send explicit null
  // (never omitting the key or falling back to live B) so backend rejects null -> B with connection_changed!
  liveChatTarget = TARGET_A
  liveSchemaTarget = undefined
  const capturedNoSchema = transport.captureTargets?.()
  liveSchemaTarget = TARGET_B
  await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Refine field',
    new AbortController().signal,
    'op-r16-noschema',
    [],
    null,
    false,
    null,
    undefined,
    capturedNoSchema,
  )
  assert.deepEqual(chatIpcCalls[3]?.params.expectedTarget, TARGET_A)
  assert.equal('expectedSchemaTarget' in (chatIpcCalls[3]?.params ?? {}), true)
  assert.equal(chatIpcCalls[3]?.params.expectedSchemaTarget, null)

  // #3: runDesktopSchemaGeneration captures expectedTarget BEFORE awaiting slow schema.prepareUse() autosave!
  let liveGenTarget = TARGET_A
  const genSaveGate = Promise.withResolvers<unknown>()
  const genIpcPayloads: Array<Record<string, unknown>> = []
  const genRev1: SchemaRevision = {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T00:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' }],
  }
  const genInvoke = async <T,>(method: string, params?: object): Promise<T> => {
    const p = (params ?? {}) as Record<string, unknown>
    if (method === 'listSchemaRevisions') return [] as T
    if (method === 'appendSchemaRevision') return (await genSaveGate.promise) as T
    if (method === 'generateSchema') {
      genIpcPayloads.push(p)
      return { template: { _description: 'Letters', sender: 'string' }, fieldDescriptions: [], sourceCoverage: null } as T
    }
    return null as T
  }
  const genCtrl = createSchemaEditorController(
    createDesktopSchemaPersistence({ projectId: PROJECT_ID, initial: genRev1, debounceMs: 60_000, invoke: genInvoke }),
    { initialDraft: { recordDescription: genRev1.recordDescription, schemaNodes: genRev1.schemaNodes }, initialRevisionNumber: 1, initialExtractableRevisionId: REV_1 },
  )
  genCtrl.commit(nodes => [...nodes, { id: 'f2', name: 'date', type: 'string' }], 'Dirty before regenerate')
  const genPromise = runDesktopSchemaGeneration({
    schema: genCtrl,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Regenerate',
    getExpectedTarget: () => liveGenTarget,
    invoke: genInvoke,
  })
  // Switch provider from A to B while prepareUse() is waiting on appendSchemaRevision.
  liveGenTarget = TARGET_B
  genSaveGate.resolve({
    id: REV_2,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 2,
    definition: { recordDescription: 'Letters', schemaNodes: [...genRev1.schemaNodes, { id: 'f2', name: 'date', type: 'string' }] },
    stabilisedAt: null,
  })
  await genPromise
  assert.equal(genIpcPayloads.length, 1)
  assert.deepEqual(genIpcPayloads[0]?.expectedTarget, TARGET_A)
  genCtrl.dispose()

  // #3: desktopResultCorrectionsTransport passes both expectedTarget (chat) and expectedSchemaTarget (schema).
  const corrPayloads: Array<Record<string, unknown>> = []
  const corrTransport = desktopResultCorrectionsTransport({
    projectId: PROJECT_ID,
    getChatTarget: () => TARGET_A,
    getSchemaTarget: () => TARGET_B,
    invoke: async <T,>(method: string, params?: object): Promise<T> => {
      if (method === 'proposeCorrections') {
        corrPayloads.push((params ?? {}) as Record<string, unknown>)
        return { reply: 'No changes', corrections: [], dropped: [] } as T
      }
      if (method === 'page') {
        return { version: 1, revision: 0, records: [], values: [], decisionRevisions: {} } as T
      }
      return null as T
    },
  })
  await corrTransport.propose(
    { extractionId: 'ext-r16', snapshotVersion: 1 },
    'Check record 1',
    new AbortController().signal,
    'op-r16-corr',
    [],
    'results',
  )
  assert.deepEqual(corrPayloads[0]?.expectedTarget, TARGET_A)
  assert.deepEqual(corrPayloads[0]?.expectedSchemaTarget, TARGET_B)

  // #8: stopActiveBatchJobs continues stopping doc-1 even when doc-2 (earlier in descending order)
  //     has already completed and throws 'terminal_extraction', and still attempts all jobs before surfacing a real error!
  const mkBatchJob = (id: string, docId: string): DesktopWorkspaceState['jobs'][number] => ({
    id,
    documentId: docId,
    state: 'running',
    intent: 'RUN',
    version: 0,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: `src-${docId}`,
      sourceName: `${docId}.pdf`,
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      mode: 'sample',
      batchId: 'batch-r16',
      target: TARGET_A,
    },
  })
  const pilotJobsDesc = [mkBatchJob('job-doc-2', 'doc-2'), mkBatchJob('job-doc-1', 'doc-1')]
  const stoppedIds: string[] = []
  await stopActiveBatchJobs(pilotJobsDesc, async id => {
    stoppedIds.push(id)
    if (id === 'job-doc-2') throw 'terminal_extraction'
  })
  assert.deepEqual(stoppedIds, ['job-doc-2', 'job-doc-1'])

  const stoppedIdsRealErr: string[] = []
  await assert.rejects(
    () => stopActiveBatchJobs(pilotJobsDesc, async id => {
      stoppedIdsRealErr.push(id)
      if (id === 'job-doc-2') throw new Error('ipc_timeout')
    }),
    /ipc_timeout/,
  )
  assert.deepEqual(stoppedIdsRealErr, ['job-doc-2', 'job-doc-1'])

  // #11: Multi-template project with sole document doc-1: unreviewed trial jobA (template A) + newer completed jobB
  //      (template B) -> selecting template A scopes latestJob to jobA so nextStep surfaces "Review the trial results"
  //      instead of stranding both trial-review and pilot guidance!
  const SCHEMA_A = '77777777-7777-4777-8777-777777777701'
  const SCHEMA_B = '77777777-7777-4777-8777-777777777702'
  const REV_A1 = '88888888-8888-4888-8888-888888888801'
  const REV_B1 = '88888888-8888-4888-8888-888888888802'
  const soleSource: DesktopWorkspaceState['sources'][number] = {
    id: SRC_REV_1,
    documentId: 'doc-sole',
    name: 'sole.pdf',
    pages: 2,
    ocr: false,
    createdAt: '2026-12-01T00:00:00.000Z',
  }
  const schemasAB: DesktopWorkspaceState['schemas'] = [
    { id: REV_A1, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: false, createdAt: '2026-12-01T00:00:00.000Z', definition: {} },
    { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, createdAt: '2026-12-02T00:00:00.000Z', definition: {} },
  ]
  const summaryA = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Template A',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_A1,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Initial A',
    latestCreatedAt: '2026-12-01T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 1,
  }
  const jobA: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-trial-a',
    documentId: 'doc-sole',
    state: 'complete',
    intent: 'RUN',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'sole.pdf',
      schemaRevisionId: REV_A1,
      strategy: 'CATALOG',
      mode: 'sample',
      batchId: 'batch-trial-a',
      target: TARGET_A,
    },
  }
  const jobB: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-newer-b',
    documentId: 'doc-sole',
    state: 'complete',
    intent: 'RUN',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'sole.pdf',
      schemaRevisionId: REV_B1,
      strategy: 'CATALOG',
      mode: 'single',
      target: TARGET_A,
    },
  }
  const jobsDesc = [jobB, jobA]
  const resolvedA = resolveLatestDocumentJob({
    jobs: jobsDesc,
    documentId: 'doc-sole',
    selectedSchemaId: SCHEMA_A,
    schemas: schemasAB,
    extractionSchemas: [summaryA],
  })
  assert.equal(resolvedA?.id, 'job-trial-a')

  const baseProjSummary: DesktopWorkspaceState['projects'][number]['summary'] = {
    sourceDocumentCount: 1,
    extractedSourceDocumentCount: 1,
    reviewedSourceDocumentCount: 0,
    staleSourceDocumentCount: 0,
    extractionCount: 2,
    pendingExtractionSourceDocumentCount: 0,
    currentSchemaRevisionId: REV_A1,
    schemaStabilised: false,
    currentSchemaRevisionReviewed: false,
    runningBatch: null,
    phase: 'pilot',
  }
  const projectedA = projectSummaryForTemplate(
    baseProjSummary,
    { sources: [soleSource], schemas: schemasAB, jobs: jobsDesc },
    summaryA,
  )
  const guideA = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources: [soleSource],
    jobs: jobsDesc,
    schemas: schemasAB,
    extractionSchemas: [summaryA],
    selectedSchemaId: SCHEMA_A,
    currentDocumentId: 'doc-sole',
  })
  const stepA = nextStep({
    view: 'editing',
    generationError: null,
    readOnly: false,
    canGenerate: true,
    asking: false,
    instructionCount: 0,
    sourceDocumentName: 'sole.pdf',
    proposal: null,
    recordScope: 'records',
    revision: { id: REV_A1, number: 1, fieldCount: 1 },
    run: { available: true, unavailableReason: null, restartUnavailableReason: null },
    control: null,
    latest: resolvedA ? {
      extractionId: resolvedA.id,
      schemaRevisionId: resolvedA.inputs.schemaRevisionId,
      status: 'COMPLETED',
      progress: null,
      toCheck: null,
    } : null,
    resultsShown: false,
    dismissed: new Set(),
    project: {
      summary: projectedA,
      documents: [{ id: 'doc-sole', name: 'sole.pdf' }],
      currentDocumentId: 'doc-sole',
      batches: guideA.batches,
      latest: guideA.latest,
      roundId: null,
      busy: false,
      error: null,
    },
  })
  assert.equal(stepA?.title, 'Review the trial results')
  assert.equal(stepA?.options[0]?.action, 'review')

  // Work on template B never replaces A's results, even if it is still running.
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [jobB],
      documentId: 'doc-sole',
      selectedSchemaId: SCHEMA_A,
      schemas: schemasAB,
      extractionSchemas: [summaryA],
    }),
    undefined,
  )
  const runningB = { ...jobB, id: 'job-running-b', state: 'running' as const }
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [runningB, jobA],
      documentId: 'doc-sole',
      selectedSchemaId: SCHEMA_A,
      schemas: schemasAB,
      extractionSchemas: [summaryA],
    })?.id,
    jobA.id,
  )
  assert.equal(resolveLatestDocumentJob({
    jobs: [runningB], documentId: 'doc-sole', selectedSchemaId: SCHEMA_A,
    schemas: schemasAB, extractionSchemas: [summaryA],
  }), undefined)
})

test('Round 17 #1, #3, #8, #10 & #12: capture extract target + explicit nulls, cross-template restart pin, template-scoped pendingBatchSources, Project Stop batch for all-PDF pilots, and Stop IPC failure propagation', async () => {
  const TARGET_A = {
    id: 'conn-a',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const TARGET_B = {
    id: 'conn-b',
    provider: 'openai-compatible' as const,
    model: 'llama-3.3',
    baseUrl: 'https://provider-b.example/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }

  // #1 (UI side): captureTargets captures chat, schema, AND extract synchronously before pre-IPC autosave,
  //               and transmits explicit null for any unassigned captured target so backend rejects null -> B!
  let liveChat: typeof TARGET_A | typeof TARGET_B | undefined = TARGET_A
  let liveSchema: typeof TARGET_A | typeof TARGET_B | undefined = TARGET_A
  let liveExtract: typeof TARGET_A | typeof TARGET_B | undefined = TARGET_A
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const draftDef: SavedSchemaDefinition = {
    recordDescription: 'Letters',
    schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' }],
  }
  const chatTransport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => draftDef,
    hasExtraction: () => true,
    getChatTarget: () => liveChat,
    getSchemaTarget: () => liveSchema,
    getExtractTarget: () => liveExtract,
    invoke: async <T,>(method: string, params?: object): Promise<T> => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> })
      if (method === 'schemaChat') return { kind: 'requested', action: 'confirm', focus: null } as T
      if (method === 'editSchema') return { status: 'requested', action: 'confirm', focus: null } as T
      return null as T
    },
  })

  // (a) Extraction switches A -> B while template autosave is pending (Chat & Schema stay A):
  //     editSchema and schemaChat MUST still send expectedExtractTarget: TARGET_A!
  const capturedBeforeAutosave = chatTransport.captureTargets?.()
  assert.deepEqual(capturedBeforeAutosave, { chat: TARGET_A, schema: TARGET_A, extract: TARGET_A })
  liveExtract = TARGET_B

  await chatTransport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'yes',
    new AbortController().signal,
    'op-r17-edit-ext',
    [],
    'Run extraction again',
    false,
    null,
    undefined,
    capturedBeforeAutosave,
  )
  assert.deepEqual(calls[0]?.params.expectedTarget, TARGET_A)
  assert.deepEqual(calls[0]?.params.expectedSchemaTarget, TARGET_A)
  assert.deepEqual(calls[0]?.params.expectedExtractTarget, TARGET_A)

  await chatTransport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'yes',
    new AbortController().signal,
    'op-r17-chat-ext',
    [],
    'Run extraction',
    capturedBeforeAutosave,
  )
  assert.deepEqual(calls[1]?.params.expectedTarget, TARGET_A)
  assert.deepEqual(calls[1]?.params.expectedSchemaTarget, TARGET_A)
  assert.deepEqual(calls[1]?.params.expectedExtractTarget, TARGET_A)

  // (b) Absent targets at capture time transmit explicit `null` (even after live role changes to B)!
  liveChat = TARGET_A
  liveSchema = undefined
  liveExtract = undefined
  const capturedWithNulls = chatTransport.captureTargets?.()
  assert.deepEqual(capturedWithNulls, { chat: TARGET_A, schema: null, extract: null })
  liveSchema = TARGET_B
  liveExtract = TARGET_B
  await chatTransport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'yes',
    new AbortController().signal,
    'op-r17-nulls',
    [],
    null,
    false,
    null,
    undefined,
    capturedWithNulls,
  )
  assert.equal(calls[2]?.params.expectedSchemaTarget, null)
  assert.equal(calls[2]?.params.expectedExtractTarget, null)

  // (c) proposeCorrections and runDesktopSchemaGeneration also send explicit `null` when a captured target was absent.
  const corrCalls: Array<Record<string, unknown>> = []
  const corrTransport = desktopResultCorrectionsTransport({
    projectId: PROJECT_ID,
    getChatTarget: () => TARGET_A,
    getSchemaTarget: () => undefined,
    invoke: async <T,>(method: string, params?: object): Promise<T> => {
      if (method === 'proposeCorrections') {
        corrCalls.push((params ?? {}) as Record<string, unknown>)
        return { reply: 'None', corrections: [], dropped: [] } as T
      }
      return null as T
    },
  })
  await corrTransport.propose(
    { extractionId: 'ext-r17', snapshotVersion: 1 },
    'Check',
    new AbortController().signal,
    'op-r17-corr',
    [],
    'results',
  )
  assert.deepEqual(corrCalls[0]?.expectedTarget, TARGET_A)
  assert.equal(corrCalls[0]?.expectedSchemaTarget, null)

  const genNullPayloads: Array<Record<string, unknown>> = []
  const genCtrl = createSchemaEditorController(
    createDesktopSchemaPersistence({
      projectId: PROJECT_ID,
      initial: null,
      debounceMs: 0,
      invoke: async <T,>() => null as T,
    }),
    { initialDraft: null },
  )
  await runDesktopSchemaGeneration({
    schema: genCtrl,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Generate',
    getExpectedTarget: () => undefined,
    invoke: async <T,>(method: string, params?: object): Promise<T> => {
      if (method === 'generateSchema') {
        genNullPayloads.push((params ?? {}) as Record<string, unknown>)
        return { template: { _description: 'Letters', sender: 'string' }, fieldDescriptions: [], sourceCoverage: null } as T
      }
      if (method === 'initializeSchemaRevision') {
        return { id: REV_1, extractionSchemaId: SCHEMA_ID, revisionNumber: 1, definition: draftDef, stabilisedAt: null } as T
      }
      return null as T
    },
  })
  assert.equal('expectedTarget' in (genNullPayloads[0] ?? {}), true)
  assert.equal(genNullPayloads[0]?.expectedTarget, null)
  genCtrl.dispose()

  // #3: Cross-template restart keeps paused template-A job observable when it transitions to STOPPED
  //     via pinnedJobId, whereas ordinary Stop (no pinnedJobId) immediately switches to template B!
  const SCHEMA_A = '99999999-9999-4999-8999-999999999901'
  const SCHEMA_B = '99999999-9999-4999-8999-999999999902'
  const REV_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01'
  const REV_B1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02'
  const schemasAB: DesktopWorkspaceState['schemas'] = [
    { id: REV_A1, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: true, createdAt: '2026-12-01T00:00:00.000Z', definition: {} },
    { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, createdAt: '2026-12-02T00:00:00.000Z', definition: {} },
  ]
  const pausedA: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-a-paused',
    documentId: 'doc-1',
    state: 'paused',
    intent: 'PAUSE',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'doc1.pdf',
      schemaRevisionId: REV_A1,
      strategy: 'CATALOG',
      mode: 'single',
      target: TARGET_A,
    },
  }
  const stoppedA: DesktopWorkspaceState['jobs'][number] = {
    ...pausedA,
    state: 'stopped',
    intent: 'STOP',
  }
  const olderB: DesktopWorkspaceState['jobs'][number] = {
    ...pausedA,
    id: 'job-b-old',
    state: 'complete',
    intent: 'RUN',
    inputs: { ...pausedA.inputs, schemaRevisionId: REV_B1 },
  }
  // Only an explicit restart pins a different template's job through the stop handoff.
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [pausedA, olderB],
      documentId: 'doc-1',
      selectedSchemaId: SCHEMA_B,
      schemas: schemasAB,
      pinnedJobId: 'job-a-paused',
    })?.id,
    'job-a-paused',
  )
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [stoppedA, olderB],
      documentId: 'doc-1',
      selectedSchemaId: SCHEMA_B,
      schemas: schemasAB,
      pinnedJobId: 'job-a-paused',
    })?.id,
    'job-a-paused',
  )
  // Once unpinned (ordinary Stop or after restart handoff), template B's job-b-old resolves cleanly.
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [stoppedA, olderB],
      documentId: 'doc-1',
      selectedSchemaId: SCHEMA_B,
      schemas: schemasAB,
      pinnedJobId: null,
    })?.id,
    'job-b-old',
  )

  // #8 (UI side): Completing & reviewing approved template A on PDF 1, then running template B on PDF 1,
  //               and selecting approved A again MUST NOT re-include PDF 1 as pending for A!
  const src1: DesktopWorkspaceState['sources'][number] = {
    id: SRC_REV_1,
    documentId: 'doc-1',
    name: 'pdf1.pdf',
    pages: 2,
    ocr: false,
    createdAt: '2026-12-01T00:00:00.000Z',
  }
  const src2: DesktopWorkspaceState['sources'][number] = {
    id: SRC_REV_2,
    documentId: 'doc-2',
    name: 'pdf2.pdf',
    pages: 2,
    ocr: false,
    createdAt: '2026-12-01T00:00:00.000Z',
  }
  const completedAOnPdf1: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-a-pdf1',
    documentId: 'doc-1',
    state: 'complete',
    intent: 'RUN',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: true,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'pdf1.pdf',
      schemaRevisionId: REV_A1,
      strategy: 'CATALOG',
      mode: 'sample',
      batchId: 'batch-a',
      target: TARGET_A,
    },
  }
  const newerBOnPdf1: DesktopWorkspaceState['jobs'][number] = {
    ...completedAOnPdf1,
    id: 'job-b-pdf1',
    reviewed: false,
    inputs: { ...completedAOnPdf1.inputs, schemaRevisionId: REV_B1, mode: 'single', batchId: undefined },
  }
  const approvedSummaryA = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Template A',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_A1,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Approved A',
    latestCreatedAt: '2026-12-01T00:00:00.000Z',
    latestStabilisedAt: '2026-12-01T00:00:00.000Z',
    latestFieldCount: 1,
    hasStabilisedRevision: true,
    extractionCount: 1,
  }
  const wsMulti = {
    sources: [src1, src2],
    jobs: [newerBOnPdf1, completedAOnPdf1],
    schemas: schemasAB,
    extractionSchemas: [approvedSummaryA],
  }
  const pendingForA = pendingBatchSources(wsMulti, REV_A1)
  assert.deepEqual(pendingForA.map(s => s.documentId), ['doc-2'], 'PDF 1 already completed under A must NOT be re-queued')
  const partialA = {
    ...completedAOnPdf1, state: 'paused' as const, reviewed: false, reviewedSchemaRevisionId: null,
    completedSchemaRevisionIds: [],
  }
  const pending = (jobs: DesktopWorkspaceState['jobs']) =>
    pendingBatchSources({ ...wsMulti, jobs }, REV_A1).map(s => s.documentId)
  assert.deepEqual(pending([partialA]), ['doc-1', 'doc-2'])
  assert.deepEqual(pending([{ ...partialA, state: 'failed' }, completedAOnPdf1]), ['doc-2'])
  assert.deepEqual(pending([{ ...partialA, reviewedSchemaRevisionId: REV_A1 }]), ['doc-2'])
  assert.deepEqual(pending([{ ...partialA, state: 'stopped', completedSchemaRevisionIds: [REV_A1] }]), ['doc-2'])
  assert.deepEqual(pending([{ ...partialA, completedSchemaRevisionIds: [REV_B1] }]), ['doc-1', 'doc-2'])
  const projectedApprovedA = projectSummaryForTemplate(
    {
      sourceDocumentCount: 2,
      extractedSourceDocumentCount: 1,
      reviewedSourceDocumentCount: 1,
      staleSourceDocumentCount: 0,
      extractionCount: 2,
      pendingExtractionSourceDocumentCount: 2,
      currentSchemaRevisionId: REV_A1,
      schemaStabilised: true,
      currentSchemaRevisionReviewed: true,
      runningBatch: null,
      phase: 'batch',
    },
    wsMulti,
    approvedSummaryA,
  )
  assert.equal(projectedApprovedA.pendingExtractionSourceDocumentCount, 1)
  for (const job of [{ ...partialA, reviewed: true }, { ...partialA, completedSchemaRevisionIds: [REV_A1, REV_B1] }]) {
    const projected = projectSummaryForTemplate(projectedApprovedA, { ...wsMulti, jobs: [job] }, approvedSummaryA)
    assert.equal(projected.pendingExtractionSourceDocumentCount, 1)
    assert.deepEqual(pending([job]), ['doc-2'])
  }
  const fromArchive = projectSummaryForTemplate(projectedApprovedA, {
    ...wsMulti,
    jobs: [],
    projects: [{
      id: approvedSummaryA.projectContextId, name: 'Books', sourceDocumentCount: 2, summary: projectedApprovedA,
      schemaSummaries: [{
        extractionSchemaId: approvedSummaryA.id, latestRevisionId: REV_A1, latestRevisionNumber: 1,
        approved: true, reviewed: true, stabilisedAt: approvedSummaryA.latestStabilisedAt, hasStabilisedSibling: false,
        extractedSourceDocumentCount: 2, reviewedSourceDocumentCount: 1, staleSourceDocumentCount: 1,
        pendingExtractionSourceDocumentCount: 1, phase: 'batch',
      }],
    }],
  }, approvedSummaryA)
  assert.equal(fromArchive.staleSourceDocumentCount, 1)
  assert.equal(fromArchive.extractedSourceDocumentCount, 2)
  assert.equal(fromArchive.reviewedSourceDocumentCount, 1)

  // #12: confirmStopExtraction rejects with IPC error (never pretending user clicked Cancel) and always refreshes + closes!
  let stopResolved: boolean | undefined
  let stopRejected: unknown
  let stopRefreshed = 0
  let stopClosed = 0
  await confirmStopExtraction({
    id: 'job-fail-stop',
    stopJob: async () => { throw new Error('sqlite_busy') },
    resolve: v => { stopResolved = v },
    reject: err => { stopRejected = err },
    refresh: () => { stopRefreshed += 1 },
    close: () => { stopClosed += 1 },
  })
  assert.equal(stopResolved, undefined)
  assert.match(String(stopRejected), /sqlite_busy/)
  assert.equal(stopRefreshed, 1)
  assert.equal(stopClosed, 1)

  let okResolved: boolean | undefined
  let okRefreshed = 0
  let okClosed = 0
  await confirmStopExtraction({
    id: 'job-ok-stop',
    stopJob: async () => {},
    resolve: v => { okResolved = v },
    reject: () => { assert.fail('must not reject on success') },
    refresh: () => { okRefreshed += 1 },
    close: () => { okClosed += 1 },
  })
  assert.equal(okResolved, true)
  assert.equal(okRefreshed, 1)
  assert.equal(okClosed, 1)

  const stopEvents: string[] = []
  await confirmStopExtraction({
    id: 'paused',
    restartJob: async () => { throw new Error('connection_changed') },
    stopJob: async () => { stopEvents.push('stop') },
    reject: reason => stopEvents.push(String(reason)),
    close: () => stopEvents.push('closed'),
  })
  assert.deepEqual(stopEvents, ['Error: connection_changed', 'closed'])
  stopEvents.length = 0
  await confirmStopExtraction({
    id: 'paused',
    restartJob: async () => { stopEvents.push('replace') },
    stopJob: async () => { stopEvents.push('stop') },
    close: () => stopEvents.push('closed'),
  })
  assert.deepEqual(stopEvents, ['replace', 'closed'], 'a confirmed restart never sends a separate Stop')

  // #10: Project page renders Stop batch extraction when EVERY PDF has an active pilot job (even unapproved!)
  //      and clicking it stops all unfinished jobs via stopActiveBatchJobs (continuing past terminal_extraction).
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const pilotJob2: DesktopWorkspaceState['jobs'][number] = {
    ...completedAOnPdf1,
    id: 'job-pilot-2',
    documentId: 'doc-2',
    state: 'running',
    intent: 'RUN',
    version: 0,
    reviewed: false,
    inputs: { ...completedAOnPdf1.inputs, sourceRevisionId: SRC_REV_2, sourceName: 'pdf2.pdf', batchId: 'batch-all-pdfs' },
  }
  const pilotJob1: DesktopWorkspaceState['jobs'][number] = {
    ...pilotJob2,
    id: 'job-pilot-1',
    documentId: 'doc-1',
    inputs: { ...pilotJob2.inputs, sourceRevisionId: SRC_REV_1, sourceName: 'pdf1.pdf' },
  }
  const draftSummaryA = { ...approvedSummaryA, latestStabilisedAt: null, hasStabilisedRevision: false }
  const allActivePilotData = {
    projects: [{
      id: PROJECT_ID,
      name: 'Pilot All PDFs',
      summary: {
        sourceDocumentCount: 2,
        extractedSourceDocumentCount: 0,
        reviewedSourceDocumentCount: 0,
        staleSourceDocumentCount: 0,
        extractionCount: 2,
        pendingExtractionSourceDocumentCount: 2,
        currentSchemaRevisionId: REV_A1,
        schemaStabilised: false,
        currentSchemaRevisionReviewed: false,
        runningBatch: { completedMemberCount: 0, memberCount: 2 },
        phase: 'pilot' as const,
      },
    }],
    projectSources: [
      { id: SRC_REV_1, projectId: PROJECT_ID, name: 'pdf1.pdf', pages: 2, documentId: 'doc-1' },
      { id: SRC_REV_2, projectId: PROJECT_ID, name: 'pdf2.pdf', pages: 2, documentId: 'doc-2' },
    ],
    sources: [src1, src2],
    schemas: [{ ...schemasAB[0]!, approved: false }],
    extractionSchemas: [draftSummaryA],
    jobs: [
      { ...pilotJob2, id: 'unrelated', extractionSchemaId: 'other-template',
        inputs: { ...pilotJob2.inputs, schemaRevisionId: 'other-revision', batchId: 'other-batch' } },
      pilotJob2, pilotJob1,
    ],
    connections: [],
    roles: { chat: null, schema: null, extract: null },
    sessionMissing: [],
    active: true,
    preferences: { ocrModel: 'surya' as const },
  } as unknown as DesktopWorkspaceState
  const projectStopCalls: string[] = []
  let projectRefreshes = 0
  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: allActivePilotData,
              work: async () => true,
              refresh: () => { projectRefreshes += 1 },
              connect: () => {},
            },
          },
          React.createElement(Project, {
            data: allActivePilotData,
            projectId: PROJECT_ID,
            activeDocumentId: 'doc-1',
            selectedSchemaId: SCHEMA_A,
            openDocument: () => {},
            onOpenTemplate: () => {},
            onStopJob: async id => {
              projectStopCalls.push(id)
              if (id === 'job-pilot-2') throw 'terminal_extraction'
            },
            onHome: () => {},
            onImport: () => {},
            onReprocess: () => {},
            modelControls: null,
            runs: null,
          }),
        ),
      )
      await Promise.resolve()
    })
    const stopBatchBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent?.trim() === 'Stop batch extraction',
    ) as HTMLButtonElement | undefined
    assert.ok(stopBatchBtn, 'Project page MUST expose Stop batch extraction during an all-PDF unapproved pilot')
    await React.act(async () => {
      stopBatchBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.deepEqual(projectStopCalls, ['job-pilot-2', 'job-pilot-1'])
    assert.equal(projectRefreshes, 1)
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, savedGlobals)
  }
})

test('Round 18 #1, #5, #8 & #10: assignedTarget preserves unavailable Extraction target for HTTP chat/edits, pinnedRestartJob beats older open R1 job, locked Stop dialog blocks Cancel/Escape, and default template matches Home', async () => {
  const HTTP_TARGET = {
    id: 'conn-http',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const CODEX_TARGET = {
    id: 'conn-codex',
    provider: 'codex-cli' as const,
    model: 'gpt-5-codex',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    credential: 'none' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const EXPIRED_SESSION_TARGET = {
    id: 'conn-session-expired',
    provider: 'openai-compatible' as const,
    model: 'llama-3.3',
    baseUrl: 'https://provider.example/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }

  // #1 (HIGH): Codex assigned exclusively to Extraction while Codex runtime is NOT installed (or session-only
  //            Extraction key expired): destination('extract') is undefined (blocking extraction), while
  //            assignedTarget('extract') STILL returns the saved Target matching backend Connections.effective('extract')
  //            so unrelated HTTP Chat and Template edits do NOT fail with connection_changed!
  const wsUnavailableCodex = {
    connections: [HTTP_TARGET, CODEX_TARGET],
    roles: { chat: HTTP_TARGET, schema: HTTP_TARGET, extract: CODEX_TARGET },
    effectiveRoles: { chat: HTTP_TARGET.id, schema: HTTP_TARGET.id, extract: CODEX_TARGET.id },
    sessionMissing: [],
    codexRuntime: { status: 'not_installed' as const, installedVersion: null, error: null },
  } as unknown as DesktopWorkspaceState
  assert.equal(destination(wsUnavailableCodex, 'extract'), undefined)
  assert.deepEqual(assignedTarget(wsUnavailableCodex, 'extract'), CODEX_TARGET)
  assert.deepEqual(assignedTarget(wsUnavailableCodex, 'chat'), HTTP_TARGET)
  assert.deepEqual(assignedTarget(wsUnavailableCodex, 'schema'), HTTP_TARGET)

  const wsExpiredSession = {
    connections: [HTTP_TARGET, EXPIRED_SESSION_TARGET],
    roles: { chat: HTTP_TARGET, schema: HTTP_TARGET, extract: EXPIRED_SESSION_TARGET },
    effectiveRoles: { chat: HTTP_TARGET.id, schema: HTTP_TARGET.id, extract: EXPIRED_SESSION_TARGET.id },
    sessionMissing: [EXPIRED_SESSION_TARGET.id],
  } as unknown as DesktopWorkspaceState
  assert.equal(destination(wsExpiredSession, 'extract'), undefined)
  assert.deepEqual(assignedTarget(wsExpiredSession, 'extract'), EXPIRED_SESSION_TARGET)

  const wsUnassignedExtract = {
    connections: [HTTP_TARGET],
    roles: { chat: HTTP_TARGET, schema: HTTP_TARGET, extract: undefined },
    effectiveRoles: { chat: HTTP_TARGET.id, schema: HTTP_TARGET.id, extract: null },
    sessionMissing: [],
  } as unknown as DesktopWorkspaceState
  assert.equal(assignedTarget(wsUnassignedExtract, 'extract'), null)

  // Verify desktopSchemaChatTransport wired with assignedTarget sends CODEX_TARGET (never null) for expectedExtractTarget!
  const ipcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const transport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => ({ recordDescription: 'Letters', schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' }] }),
    hasExtraction: () => false,
    getChatTarget: () => assignedTarget(wsUnavailableCodex, 'chat'),
    getSchemaTarget: () => assignedTarget(wsUnavailableCodex, 'schema'),
    getExtractTarget: () => assignedTarget(wsUnavailableCodex, 'extract'),
    invoke: async <T,>(method: string, params?: object): Promise<T> => {
      ipcCalls.push({ method, params: (params ?? {}) as Record<string, unknown> })
      return (method === 'schemaChat' ? { kind: 'answer', answer: 'ok' } : { status: 'answered', answer: 'ok' }) as T
    },
  })
  const captured = transport.captureTargets?.()
  await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'What is on page 1?',
    new AbortController().signal,
    'op-r18-1',
    [],
    null,
    false,
    null,
    undefined,
    captured,
  )
  assert.deepEqual(ipcCalls[0]?.params.expectedTarget, HTTP_TARGET)
  assert.deepEqual(ipcCalls[0]?.params.expectedSchemaTarget, HTTP_TARGET)
  assert.deepEqual(ipcCalls[0]?.params.expectedExtractTarget, CODEX_TARGET)

  // #5 (MEDIUM): Paused extraction on reprocessed PDF revision R1 + stopped extraction on R2 during
  //              cross-template restart -> pinnedJobId ('job-r2') takes precedence over older paused R1 job!
  const SCHEMA_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccc01'
  const SCHEMA_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccc02'
  const REV_A1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddd01'
  const REV_B1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddd02'
  const schemasAB: DesktopWorkspaceState['schemas'] = [
    { id: REV_A1, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: true, createdAt: '2026-12-01T00:00:00.000Z', definition: {} },
    { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, createdAt: '2026-12-02T00:00:00.000Z', definition: {} },
  ]
  const pausedR1: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-r1-paused',
    documentId: 'doc-reprocessed',
    state: 'paused',
    intent: 'PAUSE',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'doc.pdf',
      schemaRevisionId: REV_A1,
      strategy: 'CATALOG',
      mode: 'single',
      target: HTTP_TARGET,
    },
  }
  const stoppedR2: DesktopWorkspaceState['jobs'][number] = {
    ...pausedR1,
    id: 'job-r2-stopped',
    state: 'stopped',
    intent: 'STOP',
    inputs: { ...pausedR1.inputs, sourceRevisionId: SRC_REV_2, mode: 'batch', batchId: 'batch-r2' },
  }
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [stoppedR2, pausedR1],
      documentId: 'doc-reprocessed',
      selectedSchemaId: SCHEMA_B,
      schemas: schemasAB,
      pinnedJobId: 'job-r2-stopped',
    })?.id,
    'job-r2-stopped',
    'pinnedJobId MUST beat older unfinished R1 job so RailChat observes R2 STOPPED and admits template B',
  )

  // A valid project selection from Home wins. Without one, the newer draft B wins even after review of A.
  const reviewedDraftA = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Reviewed Draft A',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_A1,
    latestRevisionNumber: 1,
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'A',
    latestCreatedAt: '2026-12-01T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 1,
  }
  const newerDraftB = {
    ...reviewedDraftA,
    id: SCHEMA_B,
    name: 'Untouched Draft B',
    createdAt: '2026-12-02T00:00:00.000Z',
    latestRevisionId: REV_B1,
    latestCreatedAt: '2026-12-02T00:00:00.000Z',
    extractionCount: 0,
  }
  const reviewedJobA: DesktopWorkspaceState['jobs'][number] = {
    ...pausedR1,
    id: 'job-a-reviewed',
    state: 'complete',
    intent: 'RUN',
    reviewed: true,
    inputs: { ...pausedR1.inputs, schemaRevisionId: REV_A1 },
  }
  const hintsFromHome = defaultTemplateHintsForProject(
    {
      jobs: [reviewedJobA],
      projects: [{
        id: PROJECT_ID,
        name: 'Multi-draft',
        summary: {
          sourceDocumentCount: 1,
          extractedSourceDocumentCount: 1,
          reviewedSourceDocumentCount: 1,
          staleSourceDocumentCount: 0,
          extractionCount: 1,
          pendingExtractionSourceDocumentCount: 0,
          currentSchemaRevisionId: REV_A1,
          schemaStabilised: false,
          currentSchemaRevisionReviewed: true,
          runningBatch: null,
          phase: 'approve' as const,
        },
      }] as unknown as DesktopWorkspaceState['projects'],
    },
    PROJECT_ID,
  )
  assert.equal(resolveSelectedProjectTemplate([newerDraftB, reviewedDraftA], null, hintsFromHome)?.id, SCHEMA_A)
  assert.equal(pinSelectedTemplateId(null, [newerDraftB, reviewedDraftA], null, null, hintsFromHome), SCHEMA_A)
  assert.equal(resolveSelectedProjectTemplate([newerDraftB, reviewedDraftA], null, { jobs: [reviewedJobA] })?.id, SCHEMA_B)

  // #8 (MEDIUM): Locked Stop dialog disables Cancel AND ignores Escape/dismiss while Stopping IPC is in flight!
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  let dismissedCount = 0
  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          { value: { data: wsUnavailableCodex, work: async () => true, refresh: () => {}, connect: () => {} } },
          React.createElement(
            Dialog,
            {
              title: 'Stop extraction?',
              locked: true,
              close: () => { dismissedCount += 1 },
              confirm: { label: 'Stopping…', danger: true, disabled: true, run: () => {} },
            },
            React.createElement('p', null, 'Stopping is permanent.'),
          ),
        ),
      )
      await Promise.resolve()
    })
    const cancelBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Cancel') as HTMLButtonElement | undefined
    assert.ok(cancelBtn, 'Cancel button must render inside Stop dialog')
    assert.equal(cancelBtn!.disabled, true, 'Cancel button MUST be disabled while Stop IPC is in flight')
    const dialogEl = container.querySelector('dialog') as HTMLDialogElement | null
    assert.ok(dialogEl, 'Modal dialog element must render')
    await React.act(async () => {
      cancelBtn!.click()
      dialogEl!.dispatchEvent(new win.Event('cancel', { cancelable: true }))
      await Promise.resolve()
    })
    assert.equal(dismissedCount, 0, 'Cancel click and Escape MUST NOT dismiss locked Stop dialog during in-flight IPC')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, savedGlobals)
  }
})

test('Round 19 #3, #6 & #10: keyring_unavailable recovery guidance, current source revision R2 beats paused R1, and newest-created template fallback', async () => {
  // #3 (MEDIUM, UI side): keyring_unavailable explains unlocking the OS keychain and reopening FREE
  //                       without restoring a backup, both in archiveMessage() and the Archive recovery view!
  const keyringMsg = archiveMessage('keyring_unavailable')
  assert.match(keyringMsg, /keychain/i)
  assert.match(keyringMsg, /unlock/i)
  assert.match(keyringMsg, /reopen/i)
  const recoveryHtml = renderToStaticMarkup(
    React.createElement(Archive, {
      status: { recovery: true, previous: false, restart: false, error: 'keyring_unavailable' },
      active: false,
      close: () => {},
      refresh: () => {},
    }),
  )
  assert.match(recoveryHtml, /Archive recovery/)
  assert.match(recoveryHtml, /Unlock your OS keychain, then quit and reopen FREE/i)

  // #6 (MEDIUM): Pause extraction on R1, reprocess PDF to R2, run and complete extraction on R2 ->
  //              resolveLatestDocumentJob prefers completed R2 over paused older R1 once R2 exists,
  //              so R2 is LIVE (not historical) and chat corrections + approval stay enabled!
  const HTTP_TARGET = {
    id: 'conn-r19-http',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const SCHEMA_A = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01'
  const SCHEMA_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02'
  const SCHEMA_C = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee03'
  const REV_A1 = 'ffffffff-ffff-4fff-8fff-ffffffffff01'
  const REV_B1 = 'ffffffff-ffff-4fff-8fff-ffffffffff02'
  const REV_C1 = 'ffffffff-ffff-4fff-8fff-ffffffffff03'
  const schemasR19: DesktopWorkspaceState['schemas'] = [
    { id: REV_A1, extractionSchemaId: SCHEMA_A, revisionNumber: 1, approved: false, createdAt: '2026-12-01T00:00:00.000Z', definition: {} },
    { id: REV_B1, extractionSchemaId: SCHEMA_B, revisionNumber: 1, approved: false, createdAt: '2026-12-02T00:00:00.000Z', definition: {} },
  ]
  const pausedR1: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-r19-r1-paused',
    documentId: 'doc-r19-reproc',
    state: 'paused',
    intent: 'PAUSE',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'letter.pdf',
      schemaRevisionId: REV_A1,
      strategy: 'CATALOG',
      mode: 'single',
      target: HTTP_TARGET,
    },
  }
  const completedR2: DesktopWorkspaceState['jobs'][number] = {
    ...pausedR1,
    id: 'job-r19-r2-complete',
    state: 'complete',
    intent: 'RUN',
    inputs: { ...pausedR1.inputs, sourceRevisionId: SRC_REV_2 },
  }
  const pausedR2: DesktopWorkspaceState['jobs'][number] = {
    ...pausedR1,
    id: 'job-r19-r2-paused',
    inputs: { ...pausedR1.inputs, sourceRevisionId: SRC_REV_2 },
  }

  // With both completed R2 and paused R1: R2 takes precedence over older R1.
  const latestWithR2 = resolveLatestDocumentJob({
    jobs: [completedR2, pausedR1],
    documentId: 'doc-r19-reproc',
    selectedSchemaId: SCHEMA_A,
    schemas: schemasR19,
    currentSourceRevisionId: SRC_REV_2,
  })
  assert.equal(latestWithR2?.id, 'job-r19-r2-complete')
  assert.deepEqual(resolveCorrectionTarget(completedR2, false), {
    extractionId: 'job-r19-r2-complete',
    snapshotVersion: 1,
  })

  // A paused run on a superseded reading stays accessible through History.
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [pausedR1],
      documentId: 'doc-r19-reproc',
      selectedSchemaId: SCHEMA_A,
      schemas: schemasR19,
      currentSourceRevisionId: SRC_REV_2,
    })?.id,
    undefined,
  )
  assert.equal(resolveLatestDocumentJob({
    jobs: [completedR2, pausedR2], documentId: 'doc-r19-reproc',
    selectedSchemaId: SCHEMA_A, schemas: schemasR19, currentSourceRevisionId: SRC_REV_2,
  })?.id, completedR2.id)

  // A newer open job on R2 takes precedence over an older completed job on R2.
  assert.equal(
    resolveLatestDocumentJob({
      jobs: [pausedR2, completedR2, pausedR1],
      documentId: 'doc-r19-reproc',
      selectedSchemaId: SCHEMA_A,
      schemas: schemasR19,
      currentSourceRevisionId: SRC_REV_2,
    })?.id,
    'job-r19-r2-paused',
  )

  // Deleting C restores the most recently created draft B even when A was edited later.
  const editedDraftA = {
    id: SCHEMA_A,
    projectContextId: PROJECT_ID,
    name: 'Draft A (edited)',
    createdAt: '2026-12-01T00:00:00.000Z',
    latestRevisionId: REV_A1,
    latestRevisionNumber: 2,
    latestRevisionOrdinal: 3,
    latestRevisionCreatedAt: '2026-12-03T00:00:00.000Z',
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Edited A',
    latestCreatedAt: '2026-12-03T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 2,
    hasStabilisedRevision: false,
    extractionCount: 0,
  }
  const untouchedDraftB = {
    id: SCHEMA_B,
    projectContextId: PROJECT_ID,
    name: 'Draft B (untouched)',
    createdAt: '2026-12-02T00:00:00.000Z',
    latestRevisionId: REV_B1,
    latestRevisionNumber: 1,
    latestRevisionOrdinal: 2,
    latestRevisionCreatedAt: '2026-12-02T00:00:00.000Z',
    latestOrigin: 'researcher-edit' as const,
    latestSummary: 'Initial B',
    latestCreatedAt: '2026-12-02T00:00:00.000Z',
    latestStabilisedAt: null,
    latestFieldCount: 1,
    hasStabilisedRevision: false,
    extractionCount: 0,
  }
  const deletedDraftC = {
    ...untouchedDraftB,
    id: SCHEMA_C,
    name: 'Draft C (deleted)',
    createdAt: '2026-12-04T00:00:00.000Z',
    latestRevisionId: REV_C1,
    latestRevisionOrdinal: 4,
    latestRevisionCreatedAt: '2026-12-04T00:00:00.000Z',
    latestCreatedAt: '2026-12-04T00:00:00.000Z',
  }
  const staleHintsPointingToC = {
    defaultExtractionSchemaId: SCHEMA_C,
    currentSchemaRevisionId: REV_C1,
  }
  // Deleting C selects B. Editing A does not change its creation date.
  assert.equal(
    pinSelectedTemplateId(null, [deletedDraftC, untouchedDraftB, editedDraftA], null, new Set([SCHEMA_C]), staleHintsPointingToC),
    SCHEMA_B,
  )
  // Equal revision times and a higher revision ordinal do not affect creation order.
  assert.equal(
    resolveSelectedProjectTemplate(
      [
        { ...untouchedDraftB, latestRevisionOrdinal: 4, latestRevisionCreatedAt: '2026-12-03T00:00:00.000Z', latestCreatedAt: '2026-12-03T00:00:00.000Z' },
        { ...editedDraftA, latestRevisionOrdinal: 5, latestRevisionCreatedAt: '2026-12-03T00:00:00.000Z', latestCreatedAt: '2026-12-03T00:00:00.000Z' },
      ],
      null,
    )?.id,
    SCHEMA_B,
  )
  // Backend creation order survives a backwards clock correction even with no saved preference.
  assert.equal(resolveSelectedProjectTemplate([
    { ...untouchedDraftB, createdAt: '2026-11-01T10:00:00.000Z' }, editedDraftA,
  ], null)?.id, SCHEMA_B)
  // Older archives can omit the revision ordinal.
  assert.equal(
    resolveSelectedProjectTemplate(
      [
        { ...untouchedDraftB, latestRevisionOrdinal: null },
        { ...editedDraftA, latestRevisionOrdinal: null },
      ],
      null,
    )?.id,
    SCHEMA_B,
  )
})

test('Round 20 #8, #9 & #11: pilot eligibility scopes to current source revision, getRevision & definesSavedTemplate enforce extractionSchemaId across identical copied templates', async () => {
  const HTTP_TARGET = {
    id: 'conn-r20-http',
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }

  // A paused job on either revision leaves this document available to a new batch.
  const docAR2: DesktopWorkspaceState['sources'][number] = {
    id: SRC_REV_2,
    documentId: 'doc-r20-a',
    name: 'doc-a.pdf',
    pages: 3,
    ocr: false,
    createdAt: '2026-12-02T00:00:00.000Z',
  }
  const docB: DesktopWorkspaceState['sources'][number] = {
    id: '33333333-3333-4333-8333-333333333399',
    documentId: 'doc-r20-b',
    name: 'doc-b.pdf',
    pages: 2,
    ocr: false,
    createdAt: '2026-12-02T00:00:00.000Z',
  }
  const pausedOnR1: DesktopWorkspaceState['jobs'][number] = {
    id: 'job-r20-r1-paused',
    documentId: 'doc-r20-a',
    state: 'paused',
    intent: 'PAUSE',
    version: 1,
    epoch: 1,
    unknown: 0,
    error: null,
    reviewed: false,
    inputs: {
      projectId: PROJECT_ID,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'doc-a.pdf',
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      mode: 'single',
      target: HTTP_TARGET,
    },
  }
  assert.deepEqual(
    eligiblePilotDocuments([docAR2, docB]),
    [
      { id: 'doc-r20-a', name: 'doc-a.pdf' },
      { id: 'doc-r20-b', name: 'doc-b.pdf' },
    ],
    'Paused extraction on superseded R1 MUST NOT block current R2 from pilot selection',
  )
  assert.equal(pendingBatchSources({ sources: [docAR2, docB], jobs: [
    { ...pausedOnR1, inputs: { ...pausedOnR1.inputs, sourceRevisionId: SRC_REV_2 } },
  ] }, REV_1).length, 2, 'Paused work on the current revision does not exclude it from a new batch')

  // #11 (LOW): Identical copied JSON (same field IDs & recordScope) across two separate templates A and B:
  //            getRevision on template B MUST reject template A's revision, AND definesSavedTemplate returns false,
  //            so Chat keeps offering "Run again with the current template"!
  const SCHEMA_A = '12121212-1212-4121-8121-121212121201'
  const SCHEMA_B = '12121212-1212-4121-8121-121212121202'
  const REV_A1 = '23232323-2323-4232-8232-232323232301'
  const REV_B1 = '23232323-2323-4232-8232-232323232302'
  const identicalDef = {
    recordDescription: 'Letters',
    recordScope: 'records' as const,
    schemaNodes: [{ id: 'f-shared-id', name: 'sender', type: 'string' as const }],
  }
  const revA: SchemaRevision = {
    schemaRevisionId: REV_A1,
    extractionSchemaId: SCHEMA_A,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T00:00:00.000Z',
    stabilisedAt: null,
    ...identicalDef,
  }
  const revB: SchemaRevision = {
    schemaRevisionId: REV_B1,
    extractionSchemaId: SCHEMA_B,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-02T00:00:00.000Z',
    stabilisedAt: null,
    ...identicalDef,
  }
  const persistenceB = createDesktopSchemaPersistence({
    projectId: PROJECT_ID,
    initial: revB,
    debounceMs: 0,
    invoke: async <T,>(method: string, params?: object): Promise<T> => {
      const p = (params ?? {}) as Record<string, unknown>
      if (method === 'getSchemaRevision' && p.schemaRevisionId === REV_A1) {
        return {
          id: REV_A1,
          extractionSchemaId: SCHEMA_A,
          revisionNumber: 1,
          origin: 'researcher-edit',
          createdAt: revA.createdAt,
          stabilisedAt: null,
          definition: identicalDef,
        } as T
      }
      if (method === 'listSchemaRevisions') return [] as T
      return null as T
    },
  })
  await assert.rejects(
    () => persistenceB.getRevision(REV_A1),
    /does not belong to the selected template/i,
  )
  const ctrlB = createSchemaEditorController(persistenceB, {
    initialDraft: { recordDescription: revB.recordDescription, schemaNodes: revB.schemaNodes },
    initialRevisionNumber: 1,
    initialExtractableRevisionId: REV_B1,
  })
  assert.equal(definesSavedTemplate(revA, ctrlB.snapshot()), false)
  assert.equal(definesSavedTemplate(revB, ctrlB.snapshot()), true)
  const stepOnB = nextStep({
    view: 'editing',
    generationError: null,
    readOnly: false,
    canGenerate: true,
    asking: false,
    instructionCount: 0,
    sourceDocumentName: 'doc-a.pdf',
    proposal: null,
    recordScope: 'records',
    revision: { id: REV_B1, number: 1, fieldCount: 1 },
    run: { available: false, unavailableReason: 'Open extraction', restartUnavailableReason: null },
    control: { busy: false, continueBlocked: null, continueDescription: 'Continue', pauseDescription: 'Pause' },
    latest: { extractionId: 'job-a-paused', schemaRevisionId: REV_A1, status: 'PAUSED', progress: 'Paused', toCheck: null, sameTemplate: null },
    resultsShown: false,
    dismissed: new Set(),
    project: null,
    blocker: null,
  })
  assert.equal(stepOnB?.options[0]?.action, 'restart')
  assert.equal(stepOnB?.options[0]?.label, 'Run again with the current template')
  ctrlB.dispose()
})

test('P4R3-4: desktopSchemaChatTransport captures and forwards expectedReasoningTarget before autosave drift on chat and non-direct edit', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const chatTarget = {
    id: '11111111-1111-4111-8111-111111111101',
    provider: 'openai' as const,
    model: 'gpt-5-mini',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128_000,
    maxTokens: 16_000,
  }
  const fieldsTarget = { ...chatTarget, model: 'gpt-5-fields' }
  const reasoningB = {
    id: '22222222-2222-4222-8222-222222222202',
    provider: 'anthropic' as const,
    model: 'claude-sonnet-4-5',
    baseUrl: 'https://api.anthropic.com/v1',
    credential: 'remembered' as const,
    contextTokens: 200_000,
    maxTokens: 16_000,
  }
  const reasoningC = {
    id: '33333333-3333-4333-8333-333333333303',
    provider: 'google' as const,
    model: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    credential: 'remembered' as const,
    contextTokens: 1_000_000,
    maxTokens: 16_000,
  }
  let liveReasoning = reasoningB
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    calls.push({ method, params: params as Record<string, unknown> })
    if (method === 'schemaChat') return { kind: 'answer', answer: 'ok' } as T
    if (method === 'editSchema') return { status: 'answered', answer: 'ok' } as T
    throw new Error(`unexpected:${method}`)
  }

  const transport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => ({ recordDescription: 'Entry', recordScope: 'records', schemaNodes: [] }),
    hasExtraction: () => false,
    getChatTarget: () => chatTarget,
    getSchemaTarget: () => chatTarget,
    getExtractTarget: () => fieldsTarget,
    getReasoningTarget: () => liveReasoning,
    invoke,
  })

  // Capture targets BEFORE autosave, then simulate reasoning changing B -> C while autosave ran.
  const captured = transport.captureTargets?.()
  liveReasoning = reasoningC

  // 1. chat() forwards pre-autosave expectedReasoningTarget (B, never C!).
  await transport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'Extract this document',
    new AbortController().signal,
    'op-r3-chat',
    [],
    null,
    captured,
  )
  assert.equal(calls[0]!.method, 'schemaChat')
  assert.deepEqual(calls[0]!.params.expectedExtractTarget, fieldsTarget)
  assert.deepEqual(calls[0]!.params.expectedReasoningTarget, reasoningB)

  // 2. Non-direct edit() forwards pre-autosave expectedReasoningTarget (B, never C!).
  await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Extract now',
    new AbortController().signal,
    'op-r3-edit',
    [],
    null,
    false,
    null,
    undefined,
    captured,
  )
  assert.equal(calls[1]!.method, 'editSchema')
  assert.deepEqual(calls[1]!.params.expectedExtractTarget, fieldsTarget)
  assert.deepEqual(calls[1]!.params.expectedReasoningTarget, reasoningB)

  // 3. Direct template edit omits expectedReasoningTarget.
  await transport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Add date field',
    new AbortController().signal,
    'op-r3-direct',
    [],
    null,
    true,
    null,
    undefined,
    captured,
  )
  assert.equal(calls[2]!.params.expectedReasoningTarget, undefined)
})

test('P4R8-1 (UI): desktopSchemaChatTransport, runDesktopSchemaGeneration, and desktopResultCorrectionsTransport capture and forward pre-autosave expectedCredentialGenerations', async () => {
  const connChat = {
    id: '11111111-1111-4111-8111-111111111801',
    provider: 'openai' as const,
    model: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128000,
    maxTokens: 16384,
  }
  const connSchema = {
    id: '11111111-1111-4111-8111-111111111802',
    provider: 'anthropic' as const,
    model: 'claude-sonnet-4-5',
    baseUrl: 'https://api.anthropic.com/v1',
    credential: 'remembered' as const,
    contextTokens: 200000,
    maxTokens: 8192,
  }
  const liveGenerations: Record<string, number> = {
    [connChat.id]: 1,
    [connSchema.id]: 3,
  }
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const fakeInvoke = async <T,>(method: string, params?: object): Promise<T> => {
    calls.push({ method, params: (params ?? {}) as Record<string, unknown> })
    if (method === 'schemaChat') return { kind: 'answer', answer: 'OK' } as T
    if (method === 'editSchema') return { status: 'answered', answer: 'OK' } as T
    if (method === 'proposeCorrections') return { extractionId: 'ext-r8', snapshotVersion: 1, corrections: [], reply: 'OK', dropped: [], templateChange: null, rerun: null } as T
    if (method === 'generateSchema') {
      return {
        template: { title: 'string' },
        fieldDescriptions: [],
        sourceCoverage: null,
        summary: 'Generated',
      } as T
    }
    return {} as T
  }

  // 1. desktopSchemaChatTransport captures credentialGenerations BEFORE autosave advances generation 1 -> 2!
  const chatTransport = desktopSchemaChatTransport({
    projectId: PROJECT_ID,
    getCurrentSchema: () => ({ recordDescription: 'doc', recordScope: 'document', schemaNodes: [] }),
    hasExtraction: () => false,
    getChatTarget: () => connChat,
    getSchemaTarget: () => connSchema,
    getExtractTarget: () => connChat,
    getReasoningTarget: () => null,
    getCredentialGenerations: () => ({ ...liveGenerations }),
    invoke: fakeInvoke,
  })
  const captured = chatTransport.captureTargets!()

  // Simulate external keychain replacement observed during appendSchemaRevision autosave (gen 1 -> 2, 3 -> 4).
  liveGenerations[connChat.id] = 2
  liveGenerations[connSchema.id] = 4

  await chatTransport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Add author field',
    new AbortController().signal,
    'op-p4r8-1-edit',
    [],
    null,
    false,
    null,
    undefined,
    captured,
  )
  assert.equal(calls[0]!.method, 'editSchema')
  assert.deepEqual(
    calls[0]!.params.expectedCredentialGenerations,
    { [connChat.id]: 1, [connSchema.id]: 3 },
    'editSchema MUST carry pre-autosave credential generations (1, 3), NOT post-autosave (2, 4)',
  )

  // Direct edit pins ONLY schema target generation (3).
  await chatTransport.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, sourceRepresentationRevisionId: SRC_REV_1 },
    'Add author field',
    new AbortController().signal,
    'op-p4r8-1-direct',
    [],
    null,
    true,
    null,
    undefined,
    captured,
  )
  assert.deepEqual(calls[1]!.params.expectedCredentialGenerations, { [connSchema.id]: 3 })

  // schemaChat carries pre-captured credential generations too.
  await chatTransport.chat(
    { projectContextId: PROJECT_ID, sourceRepresentationRevisionId: SRC_REV_1 },
    'What is this document about?',
    new AbortController().signal,
    'op-p4r8-1-chat',
    [],
    null,
    captured,
  )
  assert.equal(calls[2]!.method, 'schemaChat')
  assert.deepEqual(calls[2]!.params.expectedCredentialGenerations, { [connChat.id]: 1, [connSchema.id]: 3 })

  // 2. desktopResultCorrectionsTransport forwards participating credential generations to proposeCorrections.
  const correctionsTransport = desktopResultCorrectionsTransport({
    projectId: PROJECT_ID,
    getChatTarget: () => connChat,
    getSchemaTarget: () => connSchema,
    getCredentialGenerations: () => ({ ...liveGenerations }),
    invoke: fakeInvoke,
  })
  await correctionsTransport.propose(
    { extractionId: 'ext-r8', snapshotVersion: 1 },
    'Fix date',
    new AbortController().signal,
    'op-p4r8-1-corr',
    [],
  )
  assert.equal(calls[3]!.method, 'proposeCorrections')
  assert.deepEqual(calls[3]!.params.expectedCredentialGenerations, { [connChat.id]: 2, [connSchema.id]: 4 })

  // 3. runDesktopSchemaGeneration captures expectedCredentialGenerations BEFORE awaiting slow schema.prepareUse() autosave!
  liveGenerations[connSchema.id] = 7
  const prepGate = Promise.withResolvers<void>()
  const fakeSchema = {
    snapshot: () => ({
      view: 'editing',
      extractionSchemaId: SCHEMA_ID,
      recordScope: 'document',
      draft: { recordDescription: 'doc', schemaNodes: [] },
    }),
    prepareUse: async () => {
      await prepGate.promise
      return { extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1, recordScope: 'document' as const }
    },
    generate: async (fn: (sig: AbortSignal, sc: (x: unknown) => void, fd: (x: unknown) => void) => Promise<unknown>) => {
      await fn(new AbortController().signal, () => {}, () => {})
    },
  } as unknown as Parameters<typeof runDesktopSchemaGeneration>[0]['schema']
  const genPromise = runDesktopSchemaGeneration({
    schema: fakeSchema,
    projectId: PROJECT_ID,
    sourceRevisionId: SRC_REV_1,
    instruction: 'Regenerate',
    expectedTarget: connSchema,
    getCredentialGenerations: () => ({ ...liveGenerations }),
    operationId: 'op-p4r8-1-gen',
    invoke: fakeInvoke,
  })
  // External keychain rotation occurs WHILE prepareUse() autosave is in flight (gen 7 -> 8)!
  liveGenerations[connSchema.id] = 8
  prepGate.resolve()
  await genPromise
  assert.equal(calls[4]!.method, 'generateSchema')
  assert.deepEqual(
    calls[4]!.params.expectedCredentialGenerations,
    { [connSchema.id]: 7 },
    'generateSchema MUST carry pre-autosave generation (7), NOT post-autosave (8)',
  )
})
