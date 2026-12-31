import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { BatchSchemaSuggestion } from '../../studio/shared/batchSchemaSuggestion.contract'
import type { BatchCompareProjectionsResponse } from '../../studio/shared/batchCompare.contract'
import type { SchemaRevision } from '../../studio/shared/schemaRevision.contract'
import type { SourceIngestion } from '../../studio/shared/sourceDocumentIngestion.contract'
import {
  DESKTOP_HTTP_FORBIDDEN_ERROR,
  getDefaultDurableApi,
  setDefaultDurableApiForbidden,
} from '../../studio/src/durableApi'
import { DurableApiProvider } from '../../studio/src/DurableApiProvider'
import type { DurableState } from '../../studio/src/durableExtractionApi'
import {
  getDefaultBatchApi,
  setDefaultBatchApiForbidden,
  type BatchExtraction,
  type OpenBatchExtractionResponse,
  type ProjectExtractionsResponse,
} from '../../studio/src/batchApi'
import { BatchApiProvider } from '../../studio/src/BatchApiProvider'
import {
  getDefaultProjectApi,
  setDefaultProjectApiForbidden,
} from '../../studio/src/projectApi'
import { ProjectApiProvider } from '../../studio/src/ProjectApiProvider'
import type { NavigableRoute } from '../../studio/src/projectNavigation'
import type { Target } from '../src/connections.ts'
import type { DesktopJobSummary, DesktopWorkspaceState } from '../ui/session.ts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const { default: BatchExtractionsPanel } = await import('../../studio/src/projectContexts/BatchExtractionsPanel')
const { BatchPreparation } = await import('../../studio/src/projectContexts/BatchPreparation')
const { default: ProjectExportDialog } = await import('../../studio/src/projectContexts/ProjectExportDialog')
const { useSavedMethod } = await import('../../studio/src/savedMethod')
const {
  buildDesktopSavedMethodConfig,
  createDesktopBatchApi,
  openChatBatch,
  mapDesktopExtractionSchemaToListItem,
} = await import('../ui/desktopBatchApi.ts')
const { createDesktopDurableApi } = await import('../ui/desktopDurableApi.ts')
const { createDesktopProjectApi } = await import('../ui/desktopProjectApi.ts')
const {
  canGoBack,
  canGoForward,
  createRouteHistory,
  currentRouteEntry,
  goBack,
  goForward,
  isLeavingDocumentRoute,
  pruneDeletedDocument,
  pruneDeletedProject,
  pushRoute,
  rememberComparison,
  retainDocumentOrigin,
  guideBatchId,
  routeProjectResource,
} = await import('../ui/navigation.ts')
const {
  directBatchResume,
  buildBatchConsentSummary,
  executeBatchResume,
  listSourceIngestionsChunked,
  queueTicketsInChunks,
  resolveLatestDocumentJob,
  resolveSchemaIdForExtraction,
} = await import('../ui/App.tsx')
const { buildDesktopProjectGuide } = await import('../ui/Inspector.tsx')
const { default: Project } = await import('../ui/Project.tsx')
const { default: Shell } = await import('../ui/Shell.tsx')
const { Session, explainDesktopError } = await import('../ui/session.ts')

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_2_ID = '11111111-1111-4111-8111-111111111112'
const DOC_1 = '22222222-2222-4222-8222-222222222221'
const DOC_2 = '22222222-2222-4222-8222-222222222222'
const SRC_REV_1 = '33333333-3333-4333-8333-333333333331'
const SRC_REV_2 = '33333333-3333-4333-8333-333333333332'
const SCHEMA_ID = '44444444-4444-4444-8444-444444444441'
const SCHEMA_2_ID = '44444444-4444-4444-8444-444444444442'
const REV_1 = '55555555-5555-4555-8555-555555555551'
const REV_2 = '55555555-5555-4555-8555-555555555552'
const BATCH_1 = '66666666-6666-4666-8666-666666666661'
const BATCH_2 = '66666666-6666-4666-8666-666666666662'
const JOB_1 = '77777777-7777-4777-8777-777777777771'
const JOB_2 = '77777777-7777-4777-8777-777777777772'
const JOB_3 = '77777777-7777-4777-8777-777777777773'
const SEL_1 = '88888888-8888-4888-8888-888888888881'
const TARGET_A: Target = {
  id: '99999999-9999-4999-8999-999999999991',
  provider: 'openai',
  model: 'gpt-5-mini',
  baseUrl: 'https://api.openai.com/v1',
  credential: 'remembered',
  contextTokens: 128000,
  maxTokens: 16000,
}
const TARGET_B: Target = {
  id: '99999999-9999-4999-8999-999999999992',
  provider: 'openai-compatible',
  model: 'llama-3.3-70b',
  baseUrl: 'https://alt.example.test/v1',
  credential: 'remembered',
  contextTokens: 128000,
  maxTokens: 16000,
}

const titleNode: SchemaNode = { id: 'f-title', name: 'title', type: 'string' }

const makeSchemaRevision = (overrides: Partial<SchemaRevision> = {}): SchemaRevision => ({
  schemaRevisionId: REV_1,
  extractionSchemaId: SCHEMA_ID,
  revisionNumber: 1,
  origin: 'researcher-edit',
  createdAt: '2026-12-15T10:00:00.000Z',
  stabilisedAt: '2026-12-15T10:05:00.000Z',
  recordDescription: 'Archival ledger row',
  recordScope: 'records',
  schemaNodes: [titleNode],
  ...overrides,
})

const makeJob = (overrides: Partial<DesktopJobSummary> = {}): DesktopJobSummary => ({
  id: JOB_1,
  documentId: DOC_1,
  extractionSchemaId: SCHEMA_ID,
  schemaRevisionNumber: 1,
  schemaRecordScope: 'records',
  schemaRecordDescription: 'Archival ledger row',
  schemaName: 'Ledger Template',
  state: 'complete',
  intent: 'RUN',
  version: 2,
  createdAt: '2026-12-16T09:00:00.000Z',
  error: null,
  unknown: 0,
  total: 1,
  saved: 1,
  reviewed: true,
  inputs: {
    mode: 'batch',
    batchId: BATCH_1,
    projectId: PROJECT_ID,
    schemaRevisionId: REV_1,
    sourceRevisionId: SRC_REV_1,
    sourceName: 'folio-01.pdf',
    target: TARGET_A,
  },
  ...overrides,
})

const makeWorkspace = (overrides: Partial<DesktopWorkspaceState> = {}): DesktopWorkspaceState => ({
  projectId: PROJECT_ID,
  active: false,
  projects: [
    {
      id: PROJECT_ID,
      name: 'Florence Ledgers',
      createdAt: '2026-12-10T08:00:00.000Z',
      sourceDocumentCount: 2,
      pinned: false,
      pinnedAt: null,
      summary: {
        sourceDocumentCount: 2,
        schemaRevisionCount: 1,
        schemaStabilised: true,
        currentSchemaRevisionId: REV_1,
        extractedSourceDocumentCount: 2,
        reviewedSourceDocumentCount: 1,
        runningBatchCount: 0,
        lastActivityAt: '2026-12-16T09:00:00.000Z',
      },
    },
    {
      id: PROJECT_2_ID,
      name: 'Venice Registers',
      createdAt: '2026-12-11T08:00:00.000Z',
      sourceDocumentCount: 0,
      pinned: false,
      pinnedAt: null,
      summary: {
        sourceDocumentCount: 0,
        schemaRevisionCount: 0,
        schemaStabilised: false,
        currentSchemaRevisionId: null,
        extractedSourceDocumentCount: 0,
        reviewedSourceDocumentCount: 0,
        runningBatchCount: 0,
        lastActivityAt: '2026-12-11T08:00:00.000Z',
      },
    },
  ],
  projectSources: [
    {
      id: SRC_REV_1,
      documentId: DOC_1,
      projectId: PROJECT_ID,
      name: 'folio-01.pdf',
      createdAt: '2026-12-14T08:00:00.000Z',
      pageCount: 4,
    },
    {
      id: SRC_REV_2,
      documentId: DOC_2,
      projectId: PROJECT_ID,
      name: 'folio-02.pdf',
      createdAt: '2026-12-14T09:00:00.000Z',
      pageCount: 6,
    },
  ],
  sources: [
    {
      id: SRC_REV_1,
      documentId: DOC_1,
      name: 'folio-01.pdf',
      createdAt: '2026-12-14T08:00:00.000Z',
      pageCount: 4,
      info: { pages: 4, ocr: null, incompletePages: [], layout: 'single' },
    },
    {
      id: SRC_REV_2,
      documentId: DOC_2,
      name: 'folio-02.pdf',
      createdAt: '2026-12-14T09:00:00.000Z',
      pageCount: 6,
      info: { pages: 6, ocr: null, incompletePages: [], layout: 'single' },
    },
  ],
  schemas: [
    {
      id: REV_1,
      extractionSchemaId: SCHEMA_ID,
      revisionNumber: 1,
      origin: 'researcher-edit',
      summary: 'Initial ledger template',
      createdAt: '2026-12-15T10:00:00.000Z',
      stabilisedAt: '2026-12-15T10:05:00.000Z',
      definition: { recordDescription: 'Archival ledger row', recordScope: 'records', schemaNodes: [titleNode] },
    },
  ],
  extractionSchemas: [
    {
      id: SCHEMA_ID,
      projectContextId: PROJECT_ID,
      name: 'Ledger Template',
      createdAt: '2026-12-15T10:00:00.000Z',
      latestRevisionId: REV_1,
      latestRevisionNumber: 1,
      latestOrigin: 'researcher-edit',
      latestSummary: 'Initial ledger template',
      latestCreatedAt: '2026-12-15T10:00:00.000Z',
      latestStabilisedAt: '2026-12-15T10:05:00.000Z',
      latestFieldCount: 1,
      hasStabilisedRevision: true,
      extractionCount: 2,
    },
  ],
  jobs: [makeJob()],
  connections: [TARGET_A],
  roles: { extract: TARGET_A, chat: TARGET_A, schema: TARGET_A },
  sessionMissing: [],
  preparation: null,
  cuda: false,
  modelInventory: [],
  preferences: { ocrModel: 'surya', wizardNeeded: false },
  codexRuntime: null,
  ...overrides,
} as unknown as DesktopWorkspaceState)

const makeBatchExtraction = (overrides: Partial<BatchExtraction> = {}): BatchExtraction => ({
  batchExtractionId: BATCH_1,
  projectContextId: PROJECT_ID,
  schemaRevisionId: REV_1,
  extractionSchemaId: SCHEMA_ID,
  extractionSchemaName: 'Ledger Template',
  schemaRevisionNumber: 1,
  strategy: 'CATALOG',
  executionStatus: 'COMPLETED',
  createdAt: '2026-12-16T09:00:00.000Z',
  trial: false,
  members: [
    {
      extractionId: JOB_1,
      sourceDocumentId: DOC_1,
      sourceRepresentationRevisionId: SRC_REV_1,
      executionStatus: 'COMPLETED',
      completed: true,
      reviewable: true,
      missingCount: 0,
      currentReview: {
        snapshotVersion: 1,
        feedbackVersion: 1,
        createdAt: '2026-12-16T09:30:00.000Z',
        schemaRevisionId: REV_1,
      },
    },
    {
      extractionId: JOB_2,
      sourceDocumentId: DOC_2,
      sourceRepresentationRevisionId: SRC_REV_2,
      executionStatus: 'COMPLETED',
      completed: true,
      reviewable: true,
      missingCount: 2,
      currentReview: null,
    },
  ],
  ...overrides,
})

const makeProjectExtractions = (batches: BatchExtraction[]): ProjectExtractionsResponse => ({
  batchExtractions: batches,
  latestExtractions: [
    {
      sourceDocumentId: DOC_1,
      extractionId: JOB_1,
      schemaRevisionId: REV_1,
      sourceRepresentationRevisionId: SRC_REV_1,
      batchExtractionId: BATCH_1,
      createdAt: '2026-12-16T09:00:00.000Z',
      completed: true,
      review: { snapshotVersion: 1, feedbackVersion: 1 },
    },
    {
      sourceDocumentId: DOC_2,
      extractionId: JOB_2,
      schemaRevisionId: REV_1,
      sourceRepresentationRevisionId: SRC_REV_2,
      batchExtractionId: BATCH_1,
      createdAt: '2026-12-16T09:00:00.000Z',
      completed: true,
      review: null,
    },
  ],
  reviewedExtractions: [
    {
      sourceDocumentId: DOC_1,
      extractionId: JOB_1,
      schemaRevisionId: REV_1,
      sourceRepresentationRevisionId: SRC_REV_1,
      batchExtractionId: BATCH_1,
      createdAt: '2026-12-16T09:00:00.000Z',
      completed: true,
      review: { snapshotVersion: 1, feedbackVersion: 1 },
    },
  ],
  newestExtractionIds: [JOB_1, JOB_2],
})

const makeDurableHead = (extractionId: string, sourceName: string): DurableState => ({
  projectId: PROJECT_ID,
  extractionId,
  strategy: 'CATALOG',
  status: 'COMPLETED',
  controlVersion: 2,
  pendingResume: false,
  selection: {
    id: SEL_1,
    extractionId,
    ordinal: 1,
    schemaRevisionId: REV_1,
    schemaHash: 'hash',
    schemaTree: { recordDescription: 'Archival ledger row', schemaNodes: [titleNode] },
    method: { models: null, settings: {} },
    resolved: { protocol: 1, plannerVersion: 1, promptVersion: 1, fieldPreviewVersion: 1, options: {}, startPage: null },
    digest: 'digest',
    createdAt: '2026-12-16T09:00:00.000Z',
  },
  pendingSelection: null,
  schemaRevisions: [
    { schemaRevisionId: REV_1, extractionSchemaId: SCHEMA_ID, name: 'Ledger Template', revisionNumber: 1, recordScope: 'records' },
  ],
  source: {
    sourceRevisionId: SRC_REV_1,
    generation: 'g1',
    digest: 'd1',
    sha256: 's1',
    name: sourceName,
  },
  sourceRevisionId: SRC_REV_1,
  snapshotVersion: 1,
  assessmentVersion: 0,
  assessmentAwaited: false,
  feedbackVersion: 1,
  latestFinalization: null,
  counts: { inFlight: 0, saved: 1, pending: 0 },
  failure: null,
  records: [{ ordinal: 0, page: 1 }],
  recordsFinal: true,
  reading: [],
  attempt: null,
} as unknown as DurableState)

const makeDurablePage = (extractionId: string, modelValue: string): DurablePage => ({
  extractionId,
  snapshotVersion: 1,
  assessmentVersion: 0,
  feedbackVersion: 1,
  finalization: null,
  review: null,
  reviewCounts: {
    required: 1,
    approved: 1,
    edited: 0,
    rejected: 0,
    toCheck: 0,
  },
  status: 'COMPLETED',
  coverage: null,
  schemaRevisionId: REV_1,
  schemaRevisions: [
    { schemaRevisionId: REV_1, extractionSchemaId: SCHEMA_ID, name: 'Ledger Template', revisionNumber: 1, recordScope: 'records' },
  ],
  total: 1,
  values: [
    {
      id: `val-${extractionId}`,
      recordId: `rec-${extractionId}`,
      fieldId: 'f-title',
      path: ['records', 0, 'title'],
      selectionId: SEL_1,
      schemaRevisionId: REV_1,
      node: titleNode,
      modelValue,
      evidence: [],
      links: [],
      grounding: 'ungrounded',
      processing: 'saved',
      lineage: [],
      correction: {
        revision: 1,
        decision: { action: 'APPROVED' },
        createdAt: '2026-12-16T10:00:00.000Z',
      },
      historicalCorrection: null,
    },
  ],
  next: null,
} as unknown as DurablePage)

const makeCompareProjections = (): BatchCompareProjectionsResponse => {
  const rev1 = makeSchemaRevision({ schemaRevisionId: REV_1, revisionNumber: 1 })
  const rev2 = makeSchemaRevision({ schemaRevisionId: REV_2, revisionNumber: 2 })
  const projection = (basis: 'model' | 'reviewed') => ({
    baselineBatchId: BATCH_1,
    targetBatchId: BATCH_2,
    basis,
    baselineSchema: rev1,
    targetSchema: rev2,
    columns: [
      {
        fieldId: 'f-title',
        name: 'title',
        displayName: 'title',
        document: false,
        schemaChangeKind: null,
      },
    ],
    rows: [
      {
        sourceDocumentId: DOC_1,
        name: 'folio-01.pdf',
        alignment: 'shared' as const,
        baselineExtractionId: JOB_1,
        targetExtractionId: JOB_3,
        baselineSnapshotVersion: 1,
        baselineFeedbackVersion: 1,
        targetSnapshotVersion: 1,
        targetFeedbackVersion: 0,
        cells: {
          'f-title': {
            fieldId: 'f-title',
            status: 'changed' as const,
            baselineSummary: 'Old Medici Entry',
            targetSummary: 'Updated Medici Entry',
            changedRecords: 1,
            totalRecords: 1,
            compositeEntries: null,
          },
        },
        changedCount: 1,
        missingBaseline: 0,
        missingTarget: 0,
        recordsBaseline: 1,
        recordsTarget: 1,
      },
    ],
    stats: {
      sharedDocs: 1,
      unavailableDocs: 0,
      onlyBaselineDocs: 0,
      onlyTargetDocs: 0,
      changedDocs: 1,
      changedValues: 1,
      missingBaseline: 0,
      missingTarget: 0,
      recordsBaseline: 1,
      recordsTarget: 1,
    },
    generatedAt: '2026-12-16T11:00:00.000Z',
  })
  return { model: projection('model'), reviewed: projection('reviewed') }
}

function setupJsdom() {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as {
    JSDOM: new (html: string, opts?: { url?: string; pretendToBeVisual?: boolean }) => {
      window: Window & Record<string, unknown>
    }
  }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://tauri.localhost/',
    pretendToBeVisual: true,
  })
  const win = dom.window
  const dialogProto = (
    win.HTMLDialogElement as unknown as { prototype?: { showModal?: () => void; close?: () => void } } | undefined
  )?.prototype
  if (dialogProto) {
    dialogProto.showModal ??= function (this: HTMLElement) { this.setAttribute('open', '') }
    dialogProto.close ??= function (this: HTMLElement) { this.removeAttribute('open') }
  }
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Element: globalThis.Element,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    CustomEvent: globalThis.CustomEvent,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    getComputedStyle: globalThis.getComputedStyle,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: globalThis.fetch,
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Element: win.Element,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    CustomEvent: win.CustomEvent,
    AbortController: win.AbortController,
    AbortSignal: win.AbortSignal,
    getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  return {
    win,
    container: win.document.getElementById('root')!,
    cleanup() {
      ;(dom.window as unknown as { close?: () => void }).close?.()
      Object.assign(globalThis, {
        window: saved.window,
        document: saved.document,
        HTMLElement: saved.HTMLElement,
        Node: saved.Node,
        Element: saved.Element,
        Event: saved.Event,
        KeyboardEvent: saved.KeyboardEvent,
        CustomEvent: saved.CustomEvent,
        AbortController: saved.AbortController,
        AbortSignal: saved.AbortSignal,
        getComputedStyle: saved.getComputedStyle,
        fetch: saved.fetch,
        IS_REACT_ACT_ENVIRONMENT: saved.IS_REACT_ACT_ENVIRONMENT,
      })
      if (saved.navigator) {
        Object.defineProperty(globalThis, 'navigator', saved.navigator)
      }
      if (saved.localStorage) {
        Object.defineProperty(globalThis, 'localStorage', saved.localStorage)
      }
    },
  }
}

async function flushTicks(count = 4) {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

function BatchPreparationHarness(props: {
  onOpened: (opened: OpenBatchExtractionResponse) => void
}) {
  const saved = useSavedMethod()
  return React.createElement(BatchPreparation, {
    projectContextId: PROJECT_ID,
    sourceDocuments: [
      { sourceDocumentId: DOC_1, name: 'folio-01.pdf', pageCount: 4 },
      { sourceDocumentId: DOC_2, name: 'folio-02.pdf', pageCount: 6 },
    ],
    batches: [],
    kind: 'batch',
    initialSchemaRevisionId: REV_1,
    initialSelection: [DOC_1, DOC_2],
    saved,
    onCancel: () => {},
    onOpened: props.onOpened,
  })
}

test('main.tsx seals all three Studio default HTTP APIs (DurableApi, BatchApi, ProjectApi)', () => {
  const source = readFileSync(new URL('../ui/main.tsx', import.meta.url), 'utf8')
  assert.match(source, /setDefaultDurableApiForbidden\(true\)/)
  assert.match(source, /setDefaultBatchApiForbidden\(true\)/)
  assert.match(source, /setDefaultProjectApiForbidden\(true\)/)

  setDefaultDurableApiForbidden(true)
  setDefaultBatchApiForbidden(true)
  setDefaultProjectApiForbidden(true)
  try {
    assert.throws(() => getDefaultDurableApi(), err => err instanceof Error && err.message === DESKTOP_HTTP_FORBIDDEN_ERROR)
    assert.throws(() => getDefaultBatchApi(), err => err instanceof Error && err.message === DESKTOP_HTTP_FORBIDDEN_ERROR)
    assert.throws(() => getDefaultProjectApi(), err => err instanceof Error && err.message === DESKTOP_HTTP_FORBIDDEN_ERROR)
  } finally {
    setDefaultDurableApiForbidden(false)
    setDefaultBatchApiForbidden(false)
    setDefaultProjectApiForbidden(false)
  }
})

test('desktopBatchApi mounts BatchExtractionsPanel, BatchReviewGrid, BatchCompareScreen, and ProjectExportDialog with zero fetch calls', async () => {
  const dom = setupJsdom()
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('unexpected_fetch')
  }) as unknown as typeof fetch

  setDefaultDurableApiForbidden(true)
  setDefaultBatchApiForbidden(true)
  setDefaultProjectApiForbidden(true)

  const ipcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const ws = makeWorkspace()
  const batch1 = makeBatchExtraction()
  const batch2 = makeBatchExtraction({
    batchExtractionId: BATCH_2,
    schemaRevisionId: REV_2,
    schemaRevisionNumber: 2,
    createdAt: '2026-12-16T10:30:00.000Z',
    members: [
      {
        ...batch1.members[0]!,
        extractionId: JOB_3,
      },
    ],
  })
  const batchesResponse = makeProjectExtractions([batch2, batch1])
  const compareResponse = makeCompareProjections()

  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    ipcCalls.push({ method, params: params as Record<string, unknown> })
    if (method === 'listProjectExtractions') return batchesResponse as T
    if (method === 'listExtractionSchemas') return (ws.extractionSchemas ?? []) as T
    if (method === 'getSchemaRevision') return makeSchemaRevision({ schemaRevisionId: (params as { id: string }).id }) as T
    if (method === 'durableRead') {
      const id = (params as { id: string }).id
      return makeDurableHead(id, id === JOB_2 ? 'folio-02.pdf' : 'folio-01.pdf') as T
    }
    if (method === 'durablePage') {
      const id = (params as { id: string }).id
      return makeDurablePage(id, id === JOB_2 ? 'Florentine Charter 2' : 'Florentine Charter 1') as T
    }
    if (method === 'compareBatchExtractions') return compareResponse as T
    if (method === 'exportBatch') return true as T
    if (method === 'saveExport') return true as T
    throw new Error(`unexpected_ipc:${method}`)
  }

  const durableApi = createDesktopDurableApi(invoke, { getWorkspace: () => ws })
  const batchApi = createDesktopBatchApi(invoke, { getWorkspace: () => ws, getDurableApi: () => durableApi })
  const projectApi = createDesktopProjectApi(invoke, { getWorkspace: () => ws })

  const navigations: NavigableRoute[] = []
  const root = createRoot(dom.container)
  try {
    // 1. Mount BatchExtractionsPanel directly on BatchReviewGrid view
    await act(async () => {
      root.render(
        React.createElement(
          DurableApiProvider,
          { api: durableApi },
          React.createElement(
            BatchApiProvider,
            { api: batchApi },
            React.createElement(
              ProjectApiProvider,
              { api: projectApi },
              React.createElement(BatchExtractionsPanel, {
                projectContextId: PROJECT_ID,
                sourceDocuments: [
                  { sourceDocumentId: DOC_1, name: 'folio-01.pdf', pageCount: 4 },
                  { sourceDocumentId: DOC_2, name: 'folio-02.pdf', pageCount: 6 },
                ],
                openBatchExtractionId: BATCH_1,
                openBatchExtractionView: 'grid',
                onNavigate: (next: NavigableRoute) => navigations.push(next),
              }),
            ),
          ),
        ),
      )
    })
    await flushTicks(8)
    assert.equal(fetchCalls, 0)
    assert.ok(ipcCalls.some(c => c.method === 'listProjectExtractions'))
    assert.ok(ipcCalls.some(c => c.method === 'durableRead'))
    assert.ok(ipcCalls.some(c => c.method === 'durablePage'))
    assert.match(dom.container.textContent ?? '', /Florentine Charter 1/)

    // 2. Mount BatchCompareScreen through BatchExtractionsPanel
    await act(async () => {
      root.render(
        React.createElement(
          DurableApiProvider,
          { api: durableApi },
          React.createElement(
            BatchApiProvider,
            { api: batchApi },
            React.createElement(
              ProjectApiProvider,
              { api: projectApi },
              React.createElement(BatchExtractionsPanel, {
                projectContextId: PROJECT_ID,
                sourceDocuments: [
                  { sourceDocumentId: DOC_1, name: 'folio-01.pdf', pageCount: 4 },
                  { sourceDocumentId: DOC_2, name: 'folio-02.pdf', pageCount: 6 },
                ],
                openBatchCompare: { baselineBatchId: BATCH_1, targetBatchId: BATCH_2 },
                onNavigate: (next: NavigableRoute) => navigations.push(next),
              }),
            ),
          ),
        ),
      )
    })
    await flushTicks(8)
    assert.equal(fetchCalls, 0)
    assert.ok(ipcCalls.some(c => c.method === 'compareBatchExtractions'))
    assert.match(dom.container.textContent ?? '', /folio-01\.pdf/)

    // Trigger Batch Compare export directly from the mounted BatchCompareScreen -> Rust saveExport
    const openCompareExport = Array.from(dom.container.querySelectorAll('button')).find(
      b => /^Export$/i.test((b.textContent ?? '').trim()),
    )
    assert.ok(openCompareExport, 'BatchCompareScreen should render Export button')
    await act(async () => {
      openCompareExport.click()
    })
    await flushTicks(4)
    const confirmCompareExport = dom.win.document.querySelector<HTMLButtonElement>('button[aria-label="CSV file"]')
    assert.ok(confirmCompareExport, 'Compare export dialog should render CSV file button')
    await act(async () => {
      confirmCompareExport.click()
    })
    await flushTicks(6)
    assert.ok(ipcCalls.some(c => c.method === 'saveExport' && c.params.format === 'csv'))

    // 3. Test Batch UUID export (Rust exportBatch) + ProjectExportDialog (Rust saveExport)
    const batchExported = await batchApi.exportBatch(
      { batchExtractionId: BATCH_1, name: 'Ledger Template' },
      batch1.members.map(m => ({
        extractionId: m.extractionId,
        name: m.sourceDocumentId === DOC_1 ? 'folio-01.pdf' : 'folio-02.pdf',
        review: m.currentReview
          ? { snapshotVersion: m.currentReview.snapshotVersion, feedbackVersion: m.currentReview.feedbackVersion }
          : undefined,
      })),
      'csv',
      undefined,
      undefined,
      durableApi,
    )
    assert.equal(batchExported, true)
    const rustBatchExport = ipcCalls.find(c => c.method === 'exportBatch')
    assert.ok(rustBatchExport)
    assert.equal(rustBatchExport.params.batchExtractionId, BATCH_1)
    assert.equal(rustBatchExport.params.format, 'csv')

    // Mount ProjectExportDialog and trigger CSV export over desktopBatchApi + desktopDurableApi
    ipcCalls.length = 0
    await act(async () => {
      root.render(
        React.createElement(
          DurableApiProvider,
          { api: durableApi },
          React.createElement(
            BatchApiProvider,
            { api: batchApi },
            React.createElement(ProjectExportDialog, {
              projectContextId: PROJECT_ID,
              currentSchemaRevisionId: REV_1,
              documents: [
                { id: DOC_1, name: 'folio-01.pdf' },
                { id: DOC_2, name: 'folio-02.pdf' },
              ],
              name: 'Florence Ledgers',
              onDismiss: () => {},
            }),
          ),
        ),
      )
    })
    await flushTicks(6)
    const buttons = Array.from(dom.win.document.querySelectorAll('button'))
    const exportBtn = buttons.find(b => /CSV|Export|Download/i.test(b.textContent ?? '') && !/Cancel|Close|Dismiss/i.test(b.textContent ?? ''))
    assert.ok(exportBtn, 'ProjectExportDialog should render an export trigger button')
    await act(async () => {
      exportBtn.click()
    })
    await flushTicks(8)
    assert.equal(fetchCalls, 0)
    const projectSave = ipcCalls.find(c => c.method === 'saveExport')
    assert.ok(projectSave, 'Project-wide export should save via native Rust saveExport IPC')
    assert.equal(typeof projectSave.params.data, 'string')
    assert.ok((projectSave.params.data as string).length > 0)
  } finally {
    await act(async () => { root.unmount() })
    setDefaultDurableApiForbidden(false)
    setDefaultBatchApiForbidden(false)
    setDefaultProjectApiForbidden(false)
    dom.cleanup()
  }
})

test('BatchPreparation pins its live extract target before opening a batch', async () => {
  const dom = setupJsdom()
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('unexpected_fetch')
  }) as unknown as typeof fetch

  setDefaultDurableApiForbidden(true)
  setDefaultBatchApiForbidden(true)
  setDefaultProjectApiForbidden(true)

  let ws = makeWorkspace({ credentialGenerations: { [TARGET_A.id]: 1, [TARGET_B.id]: 7 } })
  const savedConfig = buildDesktopSavedMethodConfig(ws)
  assert.equal(savedConfig.extractionModels.fields, TARGET_A.id)
  assert.equal(savedConfig.extractionModels.reasoning, TARGET_A.id)

  const mapped = mapDesktopExtractionSchemaToListItem(ws.extractionSchemas![0]!)
  assert.equal(mapped.extractionSchemaId, SCHEMA_ID)
  assert.equal(mapped.currentRevision?.schemaRevisionId, REV_1)

  let allowOpen = false
  let consentCalls = 0
  const openCalls: Record<string, unknown>[] = []
  const openedBatch = makeBatchExtraction()
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'listExtractionSchemas') return (ws.extractionSchemas ?? []) as T
    if (method === 'getSchemaRevision') return makeSchemaRevision() as T
    if (method === 'openBatchExtraction') {
      openCalls.push(params as Record<string, unknown>)
      return { batchExtraction: openedBatch, disposition: 'created' } satisfies OpenBatchExtractionResponse as T
    }
    throw new Error(`unexpected_ipc:${method}`)
  }

  const durableApi = createDesktopDurableApi(invoke, { getWorkspace: () => ws })
  const batchApi = createDesktopBatchApi(invoke, {
    getWorkspace: () => ws,
    confirmBatchAction: async action => {
      consentCalls += 1
      assert.equal(action.kind, 'open')
      assert.equal(action.schemaRevisionId, REV_1)
      return allowOpen
    },
  })

  const opened: OpenBatchExtractionResponse[] = []
  const root = createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          DurableApiProvider,
          { api: durableApi },
          React.createElement(
            BatchApiProvider,
            { api: batchApi },
            React.createElement(BatchPreparationHarness, {
              onOpened: result => opened.push(result),
            }),
          ),
        ),
      )
    })
    await flushTicks(8)
    assert.equal(fetchCalls, 0)

    const findRunBtn = () =>
      Array.from(dom.container.querySelectorAll('button')).find(
        b => /Extract|Run/i.test(b.textContent ?? '') && !b.disabled,
      )
    const runBtn = findRunBtn()
    assert.ok(runBtn, 'BatchPreparation should render an enabled launch button')
    assert.match(dom.container.textContent ?? '', /gpt-5-mini \(openai\) · Reasoning: same as field values/)
    assert.doesNotMatch(dom.container.textContent ?? '', /Reasoning: deployment default/)

    // A rejected preflight cancels the open.
    allowOpen = false
    await act(async () => {
      runBtn.click()
    })
    await flushTicks(4)
    assert.equal(consentCalls, 1)
    assert.equal(openCalls.length, 0)

    // Saving the template yields before the adapter starts confirmation. A change to
    // the reasoning route in that interval invalidates the displayed assignment.
    allowOpen = true
    await act(async () => {
      findRunBtn()!.click()
      ws = { ...ws, connections: [TARGET_A, TARGET_B], roles: { ...ws.roles, reasoning: TARGET_B } }
    })
    await flushTicks()
    assert.equal(consentCalls, 1)
    assert.equal(openCalls.length, 0)
    assert.match(dom.container.textContent ?? '', /The extraction models changed/)
    assert.match(dom.container.textContent ?? '', /Reasoning: .*llama-3\.3-70b/)

    // A fresh decision dispatches directly to the displayed pair.
    const runBtn2 = findRunBtn()
    assert.ok(runBtn2)
    await act(async () => {
      runBtn2.click()
    })
    await flushTicks(8)
    assert.equal(consentCalls, 2)
    assert.equal(openCalls.length, 1)
    assert.equal(openCalls[0]!.projectId, PROJECT_ID)
    assert.equal(openCalls[0]!.schemaRevisionId, REV_1)
    assert.deepEqual(openCalls[0]!.target, TARGET_A)
    assert.deepEqual(openCalls[0]!.reasoningTarget, TARGET_B)
    assert.deepEqual(openCalls[0]!.expectedCredentialGenerations, { [TARGET_A.id]: 1, [TARGET_B.id]: 7 })
    assert.equal(opened.length, 1)
    assert.equal(opened[0]!.batchExtraction.batchExtractionId, BATCH_1)
    assert.equal(fetchCalls, 0)
  } finally {
    await act(async () => { root.unmount() })
    setDefaultDurableApiForbidden(false)
    setDefaultBatchApiForbidden(false)
    setDefaultProjectApiForbidden(false)
    dom.cleanup()
  }
})

const suggestionWorkspace = () => makeWorkspace({
  roles: { extract: TARGET_A, schema: TARGET_B, chat: TARGET_A },
  connections: [TARGET_A, TARGET_B],
  credentialGenerations: { [TARGET_A.id]: 1, [TARGET_B.id]: 7 },
})

const makeSuggestion = (overrides: Partial<BatchSchemaSuggestion> = {}): BatchSchemaSuggestion => ({
  projectContextId: PROJECT_ID, batchSchemaSuggestionId: BATCH_1, selectionKey: 'a'.repeat(64), attempt: 1,
  sourceKind: 'DOCUMENTS', columnFieldMapping: null, projectSpreadsheetVersionId: null,
  createdAt: '2026-12-17T10:00:00.000Z', executionStatus: 'COMPLETED', phase: 'READY', failure: null,
  proposal: { recordDescription: 'One entry', schemaNodes: [titleNode] }, savedSchema: null,
  sources: [
    { sourceDocumentId: DOC_1, sourceRepresentationRevisionId: SRC_REV_1 },
    { sourceDocumentId: DOC_2, sourceRepresentationRevisionId: SRC_REV_2 },
  ],
  sourceCoverage: [DOC_1, DOC_2].map(sourceDocumentId => ({ sourceDocumentId, combined: true, sourceCoverage: { complete: true } })),
  ...overrides,
})

test('direct common fields and retry reject stale credentials, routes and revisions', async () => {
  const calls: { method: string; params: object }[] = []
  const original = makeSuggestion()
  const invoke = async <T,>(method: string, params: object): Promise<T> => {
    if (method === 'listSchemaSuggestions') return [original] as T
    calls.push({ method, params })
    return original as T
  }
  let ws = suggestionWorkspace()
  let beforeDispatch: (() => void) | undefined
  const api = createDesktopBatchApi(invoke, { getWorkspace: () => {
    const change = beforeDispatch
    beforeDispatch = undefined
    if (change) {
      const snapshot = structuredClone(ws)
      change()
      return snapshot
    }
    return ws
  } })
  const displayed = api.getChatRecipients!().binding
  const create = () => api.createSchemaSuggestion(PROJECT_ID, [DOC_1, DOC_2], displayed)
  const retry = () => api.retrySchemaSuggestion(PROJECT_ID, BATCH_1, 1, displayed)
  await assert.rejects(() => api.createSchemaSuggestion(PROJECT_ID, [DOC_1, DOC_1], displayed), { code: 'invalid_batch_selection' })
  await assert.rejects(() => api.createSchemaSuggestion(PROJECT_2_ID, [DOC_1], displayed), { code: 'invalid_batch_selection' })
  await assert.rejects(() => api.retrySchemaSuggestion(PROJECT_ID, BATCH_1, 2, displayed), { code: 'control_conflict' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => api.createSchemaSuggestion(PROJECT_ID, [DOC_1], displayed, controller.signal), { name: 'AbortError' })
  ws.sources.pop()
  await assert.rejects(retry, { code: 'invalid_batch_selection' })
  const editor = api.schemaChatTransport!(displayed)
  ws = suggestionWorkspace()
  ws.roles.schema = TARGET_A
  await assert.rejects(create, { code: 'connection_changed' })
  await assert.rejects(retry, { code: 'connection_changed' })
  assert.equal(editor.captureTargets!(), null)
  await assert.rejects(() => editor.edit(
    { projectContextId: PROJECT_ID, extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1 },
    'Add a field', new AbortController().signal, crypto.randomUUID(), [], null, false, null, undefined, editor.captureTargets!(),
  ), { code: 'connection_changed' })
  for (const run of [create, retry]) {
    ws = suggestionWorkspace()
    beforeDispatch = () => { ws.roles.schema = TARGET_A }
    await assert.rejects(run, { code: 'connection_changed' })
    ws = suggestionWorkspace()
    beforeDispatch = () => { ws.credentialGenerations![TARGET_B.id]++ }
    await assert.rejects(run, { code: 'connection_changed' })
    ws = suggestionWorkspace()
    beforeDispatch = () => { ws.sources[0]!.id = SEL_1 }
    await assert.rejects(run, { code: 'stale_source' })
  }
  assert.equal(calls.length, 0)
  // An explicit retry uses the pinned revisions. A new request uses the latest ones.
  await retry()
  await create()
  await api.stopSchemaSuggestion(PROJECT_ID, BATCH_1)
  const expected = { projectId: PROJECT_ID, expectedTarget: TARGET_B, expectedCredentialGenerations: { [TARGET_B.id]: 7 } }
  assert.deepEqual(calls, [
    { method: 'retrySchemaSuggestion', params: { ...expected, batchSchemaSuggestionId: BATCH_1, expectedAttempt: 1, expectedSourceRevisionIds: [SRC_REV_1, SRC_REV_2] } },
    { method: 'createSchemaSuggestion', params: { ...expected, sourceRevisionIds: [SEL_1, SRC_REV_2] } },
    { method: 'stopSchemaSuggestion', params: { projectId: PROJECT_ID, batchSchemaSuggestionId: BATCH_1 } },
  ])
})

test('Common fields accept 1–50 PDFs independently of the five-document extraction pilot', async () => {
  const ws = suggestionWorkspace()
  ws.sources = Array.from({ length: 51 }, () => ({ ...ws.sources[0]!, id: crypto.randomUUID(), documentId: crypto.randomUUID() }))
  const counts: number[] = []
  const api = createDesktopBatchApi(async <T,>(method: string, params: object) => {
    assert.equal(method, 'createSchemaSuggestion')
    counts.push((params as { sourceRevisionIds: string[] }).sourceRevisionIds.length)
    return makeSuggestion() as T
  }, { getWorkspace: () => ws })
  const displayed = api.getChatRecipients!().binding
  const suggest = (n: number) => api.createSchemaSuggestion(PROJECT_ID, ws.sources.slice(0, n).map(source => source.documentId), displayed)
  await suggest(1)
  await suggest(50)
  await assert.rejects(() => suggest(0), { code: 'invalid_batch_selection' })
  await assert.rejects(() => suggest(51), { code: 'invalid_batch_selection' })
  assert.deepEqual(counts, [1, 50])
})

test('Common fields open without a template, skip a reprocessed PDF’s old proposal, and save through the local editor', async () => {
  const dom = setupJsdom()
  const root = createRoot(dom.container)
  const ws = suggestionWorkspace()
  ws.sources[0]!.id = SEL_1
  const latest = makeSuggestion({ batchSchemaSuggestionId: BATCH_2, sources: [
    { sourceDocumentId: DOC_1, sourceRepresentationRevisionId: SEL_1 },
    { sourceDocumentId: DOC_2, sourceRepresentationRevisionId: SRC_REV_2 },
  ] })
  const actions: string[] = []
  let applied = false
  let fetchCalls = 0
  globalThis.fetch = async () => { fetchCalls++; throw Error('unexpected_fetch') }
  const invoke = async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    if (method === 'listProjectExtractions') return makeProjectExtractions([]) as T
    if (method === 'listExtractionSchemas') return (applied ? ws.extractionSchemas : []) as T
    if (method === 'listSchemaSuggestions') return [makeSuggestion()] as T
    if (method === 'listSchemaRevisions') return [makeSchemaRevision({ origin: 'suggestion', recordScope: null, stabilisedAt: null })] as T
    if (method === 'getSchemaRevision') return makeSchemaRevision({ origin: 'suggestion', recordScope: null, stabilisedAt: null }) as T
    actions.push(method)
    if (method === 'createSchemaSuggestion') return latest as T
    if (method === 'applySchemaSuggestion') {
      assert.equal(params.batchSchemaSuggestionId, BATCH_2)
      applied = true
      return { ...latest, savedSchema: { extractionSchemaId: SCHEMA_ID, schemaRevisionId: REV_1 } } as T
    }
    throw Error('unexpected_ipc:' + method)
  }
  const durable = createDesktopDurableApi(invoke, { getWorkspace: () => ws })
  function Harness() {
    const api = React.useMemo(() => createDesktopBatchApi(invoke, { getWorkspace: () => ws }), [])
    return React.createElement(Session.Provider, { value: { data: ws, busy: '', work: async () => true, connect() {}, refresh() {} } },
      React.createElement(DurableApiProvider, { api: durable },
        React.createElement(BatchApiProvider, { api },
          React.createElement(BatchExtractionsPanel, {
            projectContextId: PROJECT_ID, openBatchExtractionId: null, pilotSchemaRevisionId: null,
            sourceDocuments: ws.sources.map(s => ({
              sourceDocumentId: s.documentId, sourceRepresentationRevisionId: s.id, name: s.name, pageCount: s.pageCount,
            })),
            onNavigate: () => assert.fail('Unexpected navigation'),
          }),
        )))
  }
  const click = async (label: string) => {
    const button = Array.from(dom.win.document.querySelectorAll('button')).find(b => b.textContent === label)
    assert.ok(button && !button.disabled, label)
    await act(async () => { button.click() })
    await flushTicks()
  }
  try {
    await act(async () => { root.render(React.createElement(Harness)) })
    await flushTicks()
    await click('Custom Batch Extraction')
    const option = Array.from(dom.container.querySelectorAll('option')).find(o => o.textContent === 'Suggest fields from selected sources')
    assert.ok(option)
    const select = option.closest('select')!
    assert.equal(select.disabled, false)
    await act(async () => {
      select.value = option.value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flushTicks()
    assert.deepEqual(actions, [])
    assert.match(dom.container.textContent!, /Template · .*llama-3\.3-70b \(openai-compatible\)/)
    await click('Suggest common fields')
    assert.equal(dom.win.document.querySelector('dialog'), null)
    assert.deepEqual(actions, ['createSchemaSuggestion', 'applySchemaSuggestion'])
    const template = Array.from(dom.container.querySelectorAll('select')).find(s => s.value === SCHEMA_ID)
    assert.ok(template?.selectedOptions[0]?.textContent?.includes('Ledger Template'))
    assert.match(dom.container.textContent!, /Suggest again from these Source Documents/)
    assert.match(dom.container.textContent!, /Assistant · .*gpt-5-mini \(openai\)/)
    assert.equal(fetchCalls, 0)
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})

test('one batch Resume retries only assigned jobs and skips removed destinations', async () => {
  const pausedBatch = makeBatchExtraction({ executionStatus: 'RUNNING' })
  const job1 = makeJob({
    id: JOB_1,
    state: 'paused',
    unknown: 2,
    inputs: {
      mode: 'batch',
      batchId: BATCH_1,
      projectId: PROJECT_ID,
      schemaRevisionId: REV_1,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'folio-01.pdf',
      target: TARGET_B,
    },
  })
  const job2 = makeJob({
    id: JOB_2,
    documentId: DOC_2,
    state: 'interrupted',
    unknown: 1,
    inputs: {
      mode: 'batch',
      batchId: BATCH_1,
      projectId: PROJECT_ID,
      schemaRevisionId: REV_1,
      sourceRevisionId: SRC_REV_2,
      sourceName: 'folio-02.pdf',
      target: TARGET_A,
    },
  })

  // Case A: TARGET_B was removed/forgotten, so original target is unrecoverable until switched to TARGET_A
  const wsUnrecoverable = makeWorkspace({
    connections: [TARGET_A],
    roles: { extract: TARGET_A, chat: TARGET_A, schema: TARGET_A },
    jobs: [job1, job2],
  })
  const summary = buildBatchConsentSummary(
    {
      kind: 'resume',
      projectContextId: PROJECT_ID,
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1, DOC_2],
      batch: pausedBatch,
    },
    wsUnrecoverable,
  )
  assert.equal(summary.totalUnknown, 3)
  assert.equal(summary.mismatchedCount, 1)
  assert.equal(summary.unrecoverableOriginalCount, 1)
  assert.deepEqual(summary.resumableJobIds, [JOB_1, JOB_2])
  assert.equal(summary.target?.id, TARGET_B.id)

  const submitted: string[] = []
  const result = await executeBatchResume({
    workspace: wsUnrecoverable, decision: directBatchResume(summary),
    callResumeBatch: async ({ items }) => {
      for (const item of items) {
        submitted.push(item.id)
        assert.equal(item.confirmedUnknown, true)
        assert.equal(item.confirmedOriginalTarget, undefined)
        assert.equal(item.target, undefined)
      }
      return { results: [{ id: JOB_2, documentId: DOC_2, ok: true }] }
    },
  })
  assert.deepEqual(submitted, [JOB_2])
  assert.deepEqual(result.skippedChanged, ['folio-01.pdf'])
  assert.deepEqual(result.resumed, [JOB_2])

  const wsNoExtract = makeWorkspace({ connections: [], roles: {} })
  const openSummary = buildBatchConsentSummary(
    {
      kind: 'open',
      projectContextId: PROJECT_ID,
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1],
    },
    wsNoExtract,
  )
  assert.equal(openSummary.target, undefined)
  assert.deepEqual(openSummary.names, ['folio-01.pdf'])
})

test('a panel visit keeps the batch, inspected review and comparison through Back and Forward', () => {
  const inspected = {
    kind: 'document' as const, projectContextId: PROJECT_ID, sourceDocumentId: DOC_1, extractionId: JOB_1,
    reviewCut: { snapshotVersion: 4, feedbackVersion: 2 },
  }
  const route = { ...inspected, fromBatchExtractionId: BATCH_1,
    fromBatchCompare: { baselineBatchId: BATCH_1, targetBatchId: BATCH_2 } }
  assert.deepEqual(retainDocumentOrigin(route, inspected), route)
  const changed = retainDocumentOrigin(route, { ...inspected, extractionId: JOB_2 })
  assert.equal(changed.kind === 'document' && changed.fromBatchExtractionId, BATCH_1)
  const otherJob = makeJob({ id: JOB_2, inputs: { ...makeJob().inputs, batchId: BATCH_2 } })
  // A just-admitted result can be routed before the refreshed local state arrives.
  assert.equal(guideBatchId(changed, undefined), undefined)
  assert.equal(guideBatchId(changed, makeJob({ id: JOB_1 })), undefined)
  assert.equal(guideBatchId(changed, otherJob), BATCH_2)
  assert.equal(guideBatchId(changed, makeJob({ id: JOB_2,
    inputs: { ...otherJob.inputs, mode: 'single', batchId: undefined } })), null)
  assert.equal(guideBatchId(changed, makeJob({ id: JOB_2,
    inputs: { ...otherJob.inputs, mode: 'sample', batchId: undefined } })), JOB_2)
  assert.equal(guideBatchId({ kind: 'document', projectContextId: PROJECT_ID, sourceDocumentId: DOC_1 }, otherJob), null)
  const elsewhere = { ...inspected, sourceDocumentId: DOC_2 }
  assert.equal(retainDocumentOrigin(route, elsewhere), elsewhere)
  const opened = createRouteHistory({ route })
  assert.equal(pushRoute(opened, { route, panel: 'results' }), opened)
  const current = pushRoute(opened, { route, panel: 'compare' })
  const compare = { mode: 'runs' as const, baselineExtractionId: JOB_1, targetExtractionId: JOB_2,
    baselineCut: inspected.reviewCut, targetCut: { snapshotVersion: 2, feedbackVersion: 1 }, basis: 'reviewed' as const }
  const pinned = rememberComparison(current, currentRouteEntry(current), compare)
  assert.equal(pinned.entries.length, 2)
  const other = pushRoute(pinned, { route: elsewhere })
  assert.equal(rememberComparison(other, currentRouteEntry(pinned), compare), other)
  const previous = goBack(other)
  assert.deepEqual(currentRouteEntry(previous), { route: { ...route, compare }, panel: 'compare' })
  assert.deepEqual(currentRouteEntry(goForward(previous)).route, elsewhere)
  assert.deepEqual(currentRouteEntry(goBack(previous)).route, route)
})

test('in-memory NavigableRoute history stack and Shell Back/Forward buttons + Alt+Arrow shortcuts', async () => {
  // 1. Pure history reducer tests across all Desktop routes
  let history = createRouteHistory()
  assert.equal(canGoBack(history), false)
  assert.equal(canGoForward(history), false)

  const projectSources: NavigableRoute = { kind: 'project', projectContextId: PROJECT_ID, tab: 'sources' }
  const batchGrid: NavigableRoute = {
    kind: 'project',
    projectContextId: PROJECT_ID,
    tab: 'extractions',
    batchExtractionId: BATCH_1,
    view: 'grid',
  }
  const batchCompare: NavigableRoute = {
    kind: 'project',
    projectContextId: PROJECT_ID,
    tab: 'extractions',
    compare: { baselineBatchId: BATCH_1, targetBatchId: BATCH_2 },
  }
  const docFromBatch: NavigableRoute = {
    kind: 'document',
    projectContextId: PROJECT_ID,
    sourceDocumentId: DOC_1,
    extractionId: JOB_1,
    fromBatchExtractionId: BATCH_1,
  }

  history = pushRoute(history, { route: projectSources })
  history = pushRoute(history, { route: projectSources }) // dedup consecutive identical entry
  assert.equal(history.entries.length, 2)
  history = pushRoute(history, { route: batchGrid })
  history = pushRoute(history, { route: batchCompare })
  history = pushRoute(history, { route: docFromBatch, panel: 'results' })
  assert.equal(history.entries.length, 5)
  assert.equal(canGoBack(history), true)
  assert.equal(canGoForward(history), false)
  assert.equal(isLeavingDocumentRoute(docFromBatch, batchCompare), true)
  assert.equal(isLeavingDocumentRoute(batchGrid, batchCompare), false)

  const resource = routeProjectResource(batchCompare)
  assert.equal(resource.tab, 'extractions')
  assert.deepEqual(resource.tab === 'extractions' ? resource.compare : null, {
    baselineBatchId: BATCH_1,
    targetBatchId: BATCH_2,
  })

  history = goBack(history)
  assert.deepEqual(currentRouteEntry(history).route, batchCompare)
  assert.equal(canGoForward(history), true)

  history = goBack(history)
  assert.deepEqual(currentRouteEntry(history).route, batchGrid)

  history = goForward(history)
  assert.deepEqual(currentRouteEntry(history).route, batchCompare)

  // Pruning a deleted document removes document entries and redirects away cleanly
  const withDeletedDoc = pushRoute(history, { route: docFromBatch, panel: 'results' })
  const prunedDoc = pruneDeletedDocument(withDeletedDoc, PROJECT_ID, DOC_1)
  assert.deepEqual(currentRouteEntry(prunedDoc).route, {
    kind: 'project',
    projectContextId: PROJECT_ID,
    tab: 'sources',
  })

  // Pruning a deleted project drops its history entries and falls back to root
  const prunedProject = pruneDeletedProject(withDeletedDoc, new Set([PROJECT_2_ID]))
  assert.deepEqual(currentRouteEntry(prunedProject).route, { kind: 'root' })

  // 2. Mount Shell to test Back/Forward buttons, Alt+Left/Alt+Right shortcuts, and SQLite project pins (zero localStorage)
  const dom = setupJsdom()
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('unexpected_fetch')
  }) as unknown as typeof fetch

  let localStorageTouched = false
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      localStorageTouched = true
      throw new Error('unexpected_localStorage')
    },
  })

  setDefaultProjectApiForbidden(true)
  const pinnedIds = new Set<string>([PROJECT_ID])
  const pinCalls: Array<{ method: string; params: unknown }> = []
  const ws = makeWorkspace()
  const projectApi = createDesktopProjectApi(
    async <T,>(method: string, params: object = {}): Promise<T> => {
      pinCalls.push({ method, params })
      if (method === 'listProjectPins') return { projectIds: [...pinnedIds] } as T
      if (method === 'toggleProjectPin') {
        const id = (params as { projectId: string }).projectId
        if (pinnedIds.has(id)) pinnedIds.delete(id)
        else pinnedIds.add(id)
        return { projectIds: [...pinnedIds] } as T
      }
      throw new Error(`unexpected_ipc:${method}`)
    },
    { getWorkspace: () => ws },
  )

  let backClicks = 0
  let forwardClicks = 0
  const root = createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ProjectApiProvider,
          { api: projectApi },
          React.createElement(
            Session.Provider,
            {
              value: {
                data: ws,
                busy: '',
                work: async () => true,
                connect: () => {},
                refresh: () => {},
              },
            },
            React.createElement(
              Shell,
              {
                data: ws,
                projectId: PROJECT_ID,
                documentId: '',
                route: projectSources,
                choose: () => {},
                canBack: true,
                canForward: true,
                onBack: () => { backClicks += 1 },
                onForward: () => { forwardClicks += 1 },
                settings: React.createElement('div', null, 'settings'),
                children: () => React.createElement('div', null, 'content'),
              },
            ),
          ),
        ),
      )
    })
    await flushTicks(4)
    assert.equal(fetchCalls, 0)
    assert.equal(localStorageTouched, false)
    assert.ok(pinCalls.some(c => c.method === 'listProjectPins'), 'Shell pins should load from SQLite listProjectPins')

    const backBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="Go back"]')
    const forwardBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="Go forward"]')
    assert.ok(backBtn && !backBtn.disabled)
    assert.ok(forwardBtn && !forwardBtn.disabled)

    await act(async () => {
      backBtn.click()
      forwardBtn.click()
    })
    assert.equal(backClicks, 1)
    assert.equal(forwardClicks, 1)

    // Keyboard Alt+ArrowLeft / Alt+ArrowRight
    await act(async () => {
      dom.win.dispatchEvent(new dom.win.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }))
      dom.win.dispatchEvent(new dom.win.KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }))
    })
    assert.equal(backClicks, 2)
    assert.equal(forwardClicks, 2)

    // Keyboard shortcuts must be ignored when a modal dialog is open
    const modal = dom.win.document.createElement('dialog')
    modal.setAttribute('open', '')
    dom.win.document.body.appendChild(modal)
    await act(async () => {
      dom.win.dispatchEvent(new dom.win.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }))
    })
    modal.remove()
    assert.equal(backClicks, 2, 'Alt+ArrowLeft must not fire while a modal dialog is open')
  } finally {
    await act(async () => { root.unmount() })
    setDefaultProjectApiForbidden(false)
    dom.cleanup()
  }
})

test('Project renders async ingestion queue (Retry/Dismiss), spread layout controls, per-PDF Download and Delete with document_busy handling', async () => {
  const dom = setupJsdom()
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('unexpected_fetch')
  }) as unknown as typeof fetch

  setDefaultProjectApiForbidden(true)
  const ws = makeWorkspace()
  const ipcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  let busyOnDelete = true

  const projectApi = createDesktopProjectApi(
    async <T,>(method: string, params: object = {}): Promise<T> => {
      ipcCalls.push({ method, params: params as Record<string, unknown> })
      if (method === 'saveSourcePdf') return true as T
      if (method === 'deleteSourceDocument') {
        if (busyOnDelete) throw 'document_busy'
        return undefined as T
      }
      if (method === 'retrySourceIngestion') return { kind: 'admitted', workflowId: 'wf-retry-1' } as T
      if (method === 'dismissSourceIngestion') return undefined as T
      throw new Error(`unexpected_ipc:${method}`)
    },
    { getWorkspace: () => ws },
  )

  const ingestions: SourceIngestion[] = [
    {
      workflowId: 'wf-queued',
      name: 'queued-scan.pdf',
      status: 'queued',
      createdAt: '2026-12-16T12:00:00.000Z',
      pageCount: 22,
      estimatedCompletionAt: new Date(Date.now() + 390_000).toISOString(),
    },
    {
      workflowId: 'wf-parsing',
      name: 'current-scan.pdf',
      status: 'parsing',
      createdAt: '2026-12-16T11:59:00.000Z',
      pageCount: 1,
      estimatedCompletionAt: new Date(Date.now() - 6_000).toISOString(),
    },
    {
      workflowId: 'wf-failed',
      projectContextId: PROJECT_ID,
      name: 'broken-scan.pdf',
      layout: 'pages',
      status: 'failed',
      createdAt: '2026-12-16T12:01:00.000Z',
      retryable: true,
      retryWithSettings: true,
      failure: {
        kind: 'conversion',
        code: 'conversion_failed',
        message: 'Could not read scan pages.',
      },
    },
  ]

  const retried: string[] = []
  const dismissed: string[] = []
  const root = createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ProjectApiProvider,
          { api: projectApi },
          React.createElement(
            Session.Provider,
            {
              value: {
                data: ws,
                busy: '',
                work: async () => true,
                connect: () => {},
                refresh: () => {},
              },
            },
            React.createElement(Project, {
              data: ws,
              projectId: PROJECT_ID,
              activeDocumentId: null,
              openDocument: () => {},
              onHome: () => {},
              onImport: () => {},
              onReprocess: () => {},
              runs: null,
              resource: { tab: 'sources' },
              ingestions,
              onRetryIngestion: async (id, current) => { retried.push(id + (current ? '-current' : '-saved')) },
              onDismissIngestion: async id => { dismissed.push(id) },
              modelControls: React.createElement(
                'select',
                { 'aria-label': 'PDF page layout', defaultValue: 'single' },
                React.createElement('option', { value: 'single' }, 'Single page'),
                React.createElement('option', { value: 'spread' }, 'Two-page spread'),
              ),
            }),
          ),
        ),
      )
    })
    await flushTicks(4)
    assert.equal(fetchCalls, 0)

    const text = dom.container.textContent ?? ''
    assert.match(text, /queued-scan\.pdf/)
    assert.match(text, /Queued · 22 pages · done in about 7 min/)
    assert.match(text, /Parsing · 1 page · taking longer than estimated/)
    assert.match(text, /About 7 min left/)
    assert.match(text, /broken-scan\.pdf/)
    assert.match(text, /Could not read scan pages\./)
    assert.match(text, /Two-page spread/)

    // Retry and Dismiss buttons on failed ingestion row
    const retryBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="Retry broken-scan.pdf with the same settings"]')
    const retryCurrent = dom.container.querySelector<HTMLButtonElement>('button[aria-label="Retry broken-scan.pdf with current settings"]')
    const dismissBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss broken-scan.pdf"]')
    assert.ok(retryBtn)
    assert.ok(retryCurrent)
    assert.ok(dismissBtn)
    await act(async () => { retryBtn.click() })
    await act(async () => { retryCurrent.click() })
    await act(async () => { dismissBtn.click() })
    assert.deepEqual(retried, ['wf-failed-saved', 'wf-failed-current'])
    assert.deepEqual(dismissed, ['wf-failed'])

    // Per-PDF Download button -> native Rust saveSourcePdf
    const downloadBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="Download folio-01.pdf"]')
    assert.ok(downloadBtn, 'Sources row should expose per-PDF Download button')
    await act(async () => {
      downloadBtn.click()
    })
    await flushTicks(2)
    assert.ok(
      ipcCalls.some(
        c => c.method === 'saveSourcePdf' && c.params.projectId === PROJECT_ID && c.params.sourceDocumentId === DOC_1,
      ),
    )

    // Per-PDF Delete button -> confirmation dialog -> document_busy shows friendly refusal, then succeeds once idle
    const deleteBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="Delete Source Document folio-01.pdf"]')
    assert.ok(deleteBtn, 'Sources row should expose per-PDF Delete button')
    await act(async () => {
      deleteBtn.click()
    })
    await flushTicks(2)
    const confirmDelete = Array.from(dom.container.querySelectorAll('button')).find(
      b => /Delete permanently/i.test((b.textContent ?? '').trim()),
    )
    assert.ok(confirmDelete, 'DeleteDialog should render confirm button')
    assert.match(dom.container.textContent ?? '', /stops unfinished extractions and template suggestions using this PDF/)
    assert.match(dom.container.textContent ?? '', /Requests already sent may still be billed/)
    assert.match(dom.container.textContent ?? '', /Requests already sent may still be billed/)

    await act(async () => {
      confirmDelete.click()
    })
    await flushTicks(4)
    assert.match(
      dom.container.textContent ?? '',
      new RegExp(explainDesktopError('document_busy').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    )

    busyOnDelete = false
    await act(async () => {
      confirmDelete.click()
    })
    await flushTicks(4)
    assert.ok(
      ipcCalls.some(
        c => c.method === 'deleteSourceDocument' && c.params.stopExtractions === true && c.params.projectId === PROJECT_ID && c.params.sourceDocumentId === DOC_1,
      ),
    )
    assert.equal(fetchCalls, 0)
  } finally {
    await act(async () => { root.unmount() })
    setDefaultProjectApiForbidden(false)
    dom.cleanup()
  }
})

test('buildDesktopProjectGuide uses real SQLite batch summaries (createdAt, missingCount, batchExtractionId) over synthetic fallback', () => {
  const ws = makeWorkspace({
    jobs: [
      makeJob({ id: JOB_1, documentId: DOC_1, state: 'complete' }),
      makeJob({
        id: JOB_2,
        documentId: DOC_2,
        state: 'running',
        inputs: { ...makeJob().inputs, sourceRevisionId: SRC_REV_2, sourceName: 'folio-02.pdf', batchId: BATCH_2 },
      }),
    ],
  })
  const b1Input = makeBatchExtraction({
    batchExtractionId: BATCH_1,
    extractionSchemaId: SCHEMA_ID,
    createdAt: '2026-12-16T09:12:34.000Z',
    executionStatus: 'COMPLETED',
    members: [
      {
        extractionId: JOB_1,
        sourceDocumentId: DOC_1,
        sourceRepresentationRevisionId: SRC_REV_1,
        executionStatus: 'COMPLETED',
        completed: true,
        reviewable: true,
        missingCount: 3,
        currentReview: null,
      },
    ],
  })
  const b2Input = makeBatchExtraction({
    batchExtractionId: BATCH_2,
    extractionSchemaId: SCHEMA_2_ID,
    schemaRevisionId: REV_2,
    createdAt: '2026-12-16T11:45:00.000Z',
    executionStatus: 'RUNNING',
    members: [
      {
        extractionId: JOB_2,
        sourceDocumentId: DOC_2,
        sourceRepresentationRevisionId: SRC_REV_2,
        executionStatus: 'RUNNING',
        completed: false,
        reviewable: false,
        missingCount: 2,
        currentReview: null,
      },
    ],
  })
  const persisted = makeProjectExtractions([b1Input, b2Input])

  const guide = buildDesktopProjectGuide({
    projectId: PROJECT_ID,
    sources: ws.sources,
    jobs: ws.jobs,
    schemas: ws.schemas,
    extractionSchemas: ws.extractionSchemas,
    selectedSchemaId: SCHEMA_ID,
    currentDocumentId: DOC_1,
    persisted,
  })
  // Includes SCHEMA_ID batch AND keeps cross-template active RUNNING batch visible
  assert.equal(guide.batches.length, 2)
  const b1 = guide.batches.find(b => b.batchExtractionId === BATCH_1)
  const b2 = guide.batches.find(b => b.batchExtractionId === BATCH_2)
  assert.ok(b1 && b2)
  assert.equal(b1.createdAt, '2026-12-16T09:12:34.000Z')
  assert.equal(b1.members[0]!.missingCount, 3)
  assert.equal(b2.createdAt, '2026-12-16T11:45:00.000Z')
  assert.equal(b2.members[0]!.missingCount, 2)
  assert.equal(b2.executionStatus, 'RUNNING')
})

test('Codex P3 R1 #1: opening Runs & exports in Project never triggers an unbounded refresh loop', async () => {
  const dom = setupJsdom()
  setDefaultDurableApiForbidden(true)
  setDefaultBatchApiForbidden(true)
  setDefaultProjectApiForbidden(true)

  const ws = makeWorkspace()
  let batchesToReturn: BatchExtraction[] = []
  let listCalls = 0
  const invoke = async <T,>(method: string): Promise<T> => {
    if (method === 'listProjectExtractions') {
      listCalls += 1
      return makeProjectExtractions(batchesToReturn) as T
    }
    if (method === 'listExtractionSchemas') return (ws.extractionSchemas ?? []) as T
    if (method === 'getSchemaRevision') return makeSchemaRevision() as T
    throw new Error(`unexpected_ipc:${method}`)
  }
  const durableApi = createDesktopDurableApi(invoke, { getWorkspace: () => ws })
  const batchApi = createDesktopBatchApi(invoke, { getWorkspace: () => ws, getDurableApi: () => durableApi })
  const projectApi = createDesktopProjectApi(invoke, { getWorkspace: () => ws })

  let refreshCalls = 0
  function Harness() {
    const [, setTick] = React.useState(0)
    // Intentionally pass a fresh refresh function every render to verify BatchExtractionsPanel never loops!
    const refresh = () => {
      refreshCalls += 1
      setTick(t => t + 1)
    }
    return React.createElement(
      DurableApiProvider,
      { api: durableApi },
      React.createElement(
        BatchApiProvider,
        { api: batchApi },
        React.createElement(
          ProjectApiProvider,
          { api: projectApi },
          React.createElement(
            Session.Provider,
            {
              value: {
                data: ws,
                busy: '',
                work: async () => true,
                connect: () => {},
                refresh,
              },
            },
            React.createElement(Project, {
              data: ws,
              projectId: PROJECT_ID,
              activeDocumentId: null,
              resource: { tab: 'extractions' },
              openDocument: () => {},
              onHome: () => {},
              onImport: () => {},
              onReprocess: () => {},
            }),
          ),
        ),
      ),
    )
  }

  const root = createRoot(dom.container)
  try {
    // 1. Empty history: zero parent refresh calls!
    await act(async () => {
      root.render(React.createElement(Harness))
    })
    await flushTicks(10)
    assert.equal(refreshCalls, 0, 'Empty Runs & exports history must trigger zero parent refreshes')
    assert.equal(listCalls, 1)

    // 2. Non-empty history: fires refresh at most once despite parent re-rendering with fresh callback!
    await act(async () => { root.unmount() })
    batchesToReturn = [makeBatchExtraction()]
    listCalls = 0
    refreshCalls = 0
    const root2 = createRoot(dom.container)
    try {
      await act(async () => {
        root2.render(React.createElement(Harness))
      })
      await flushTicks(10)
      assert.equal(refreshCalls, 1, 'Non-empty Runs & exports history must trigger at most one initial refresh')
      assert.equal(listCalls, 1)
    } finally {
      await act(async () => { root2.unmount() })
    }
  } finally {
    setDefaultDurableApiForbidden(false)
    setDefaultBatchApiForbidden(false)
    setDefaultProjectApiForbidden(false)
    dom.cleanup()
  }
})

test('batch resume pins job identities, unknown counts and both destinations', async () => {
  const batch = makeBatchExtraction({ executionStatus: 'RUNNING' })
  const jobA = makeJob({
    id: JOB_1,
    state: 'paused',
    unknown: 1,
    inputs: {
      mode: 'batch',
      batchId: BATCH_1,
      projectId: PROJECT_ID,
      schemaRevisionId: REV_1,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'folio-01.pdf',
      target: TARGET_A,
    },
  })
  const jobBRunning = makeJob({
    id: JOB_2,
    documentId: DOC_2,
    state: 'running',
    unknown: 0,
    inputs: {
      mode: 'batch',
      batchId: BATCH_1,
      projectId: PROJECT_ID,
      schemaRevisionId: REV_1,
      sourceRevisionId: SRC_REV_2,
      sourceName: 'folio-02.pdf',
      target: TARGET_B,
    },
  })

  // #2: While dialog is open for jobA (unknown: 1), jobB fails with unknown: 1 — confirming must ONLY resume jobA!
  const wsAtOpen = makeWorkspace({
    connections: [TARGET_A, TARGET_B],
    roles: { extract: TARGET_A, chat: TARGET_A, schema: TARGET_A },
    jobs: [jobA, jobBRunning],
  })
  const summaryAtOpen = buildBatchConsentSummary(
    {
      kind: 'resume',
      projectContextId: PROJECT_ID,
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1, DOC_2],
      batch,
    },
    wsAtOpen,
  )
  assert.deepEqual(summaryAtOpen.resumableJobIds, [JOB_1])
  assert.equal(summaryAtOpen.resumableJobs.length, 1)

  const wsAtConfirm = makeWorkspace({
    connections: [TARGET_A, TARGET_B],
    roles: { extract: TARGET_A, chat: TARGET_A, schema: TARGET_A },
    jobs: [
      jobA,
      { ...jobBRunning, state: 'failed', unknown: 1 },
    ],
  })
  const resumeCalls: unknown[] = []
  const result = await executeBatchResume({
    workspace: wsAtConfirm,
    decision: {
      batchId: BATCH_1,
      confirmedUnknown: true,
      switchToCurrentTarget: false,
      consentedJobs: summaryAtOpen.resumableJobs,
    },
    callResume: async params => { resumeCalls.push(params) },
  })
  assert.deepEqual(result.resumed, [JOB_1])
  assert.deepEqual(result.skippedChanged, [])
  assert.equal(resumeCalls.length, 1)
  assert.equal((resumeCalls[0] as { id: string }).id, JOB_1)

  // An additional unknown outcome after the click invalidates the request.
  const wsIncreasedUnknown = makeWorkspace({
    connections: [TARGET_A, TARGET_B],
    roles: { extract: TARGET_A, chat: TARGET_A, schema: TARGET_A },
    jobs: [{ ...jobA, unknown: 2 }],
  })
  resumeCalls.length = 0
  const resultChanged = await executeBatchResume({
    workspace: wsIncreasedUnknown,
    decision: {
      batchId: BATCH_1,
      confirmedUnknown: true,
      switchToCurrentTarget: false,
      consentedJobs: summaryAtOpen.resumableJobs,
    },
    callResume: async params => { resumeCalls.push(params) },
  })
  assert.deepEqual(resultChanged.resumed, [])
  assert.deepEqual(resultChanged.skippedChanged, ['folio-01.pdf'])
  assert.equal(resumeCalls.length, 0)

  // Mixed batches retain distinct destinations.
  const wsMixed = makeWorkspace({
    connections: [TARGET_A, TARGET_B],
    roles: { extract: TARGET_A, chat: TARGET_A, schema: TARGET_A },
    jobs: [jobA, { ...jobBRunning, state: 'paused', unknown: 0 }],
  })
  const mixedSummary = buildBatchConsentSummary(
    {
      kind: 'resume',
      projectContextId: PROJECT_ID,
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1, DOC_2],
      batch,
    },
    wsMixed,
  )
  assert.equal(mixedSummary.destinations.length, 2)

  assert.deepEqual(mixedSummary.destinations.map(dest => dest.target.id), [TARGET_A.id, TARGET_B.id])
})

test('chat reopens a pilot through the batch API, preserving selection order, revision pins and both destinations', async () => {
  const calls: object[] = []
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    assert.equal(method, 'openBatchExtraction')
    calls.push(params)
    return { disposition: 'replayed', batchExtraction: makeBatchExtraction({ trial: true }) } as T
  }
  const input = {
    projectId: PROJECT_ID, schemaRevisionId: REV_1, strategy: 'CATALOG' as const, trial: true,
    target: TARGET_A, reasoningTarget: TARGET_B, extractToken: SEL_1,
  }
  const reopened = await openChatBatch({
    ...input, sources: makeWorkspace().sources, sourceRevisionIds: [SRC_REV_2, SRC_REV_1],
  }, invoke)
  assert.equal(reopened.disposition, 'replayed')
  assert.deepEqual(reopened.jobIds, [JOB_2, JOB_1])
  assert.deepEqual(calls, [{ ...input, sourceDocumentIds: [DOC_2, DOC_1], expectedSourceRevisionIds: [SRC_REV_2, SRC_REV_1] }])
  await assert.rejects(openChatBatch({
    ...input, sources: makeWorkspace().sources.slice(0, 1), sourceRevisionIds: [SRC_REV_1, SRC_REV_2],
  }, invoke), /stale_source/)
  assert.equal(calls.length, 1)
})

for (const state of [null, 'running', 'paused'] as const) {
test(`the project can select up to 50 pending PDFs and waits for Run (${state ?? 'no batch'})`, async () => {
  const dom = setupJsdom()
  const sources55 = Array.from({ length: 55 }, (_, i) => ({
    id: `33333333-3333-4333-8333-${String(i + 1).padStart(12, '0')}`,
    documentId: `22222222-2222-4222-8222-${String(i + 1).padStart(12, '0')}`,
    name: `doc-${String(i + 1).padStart(2, '0')}.pdf`,
    createdAt: '2026-12-14T08:00:00.000Z',
    pageCount: 2,
    info: { pages: 2, ocr: null, incompletePages: [], layout: 'single' as const },
  }))

  const ws55 = makeWorkspace({
    sources: sources55,
    projectSources: sources55.map(s => ({ ...s, projectId: PROJECT_ID })),
    jobs: state ? [makeJob({
      state, intent: state === 'running' ? 'RUN' : 'PAUSE', reviewed: false, version: 0, saved: 0,
      documentId: sources55[0]!.documentId, inputs: { ...makeJob().inputs, sourceRevisionId: sources55[0]!.id },
    })] : [],
    projects: [
      {
        id: PROJECT_ID,
        name: 'Large Archive',
        createdAt: '2026-12-10T08:00:00.000Z',
        sourceDocumentCount: 55,
        pinned: false,
        pinnedAt: null,
        summary: {
          sourceDocumentCount: 55,
          schemaRevisionCount: 1,
          schemaStabilised: true,
          currentSchemaRevisionId: REV_1,
          extractedSourceDocumentCount: 0,
          reviewedSourceDocumentCount: 0,
          runningBatchCount: 0,
          lastActivityAt: '2026-12-16T09:00:00.000Z',
        },
      },
    ],
  })

  const starts: Array<{ sourceDocumentIds: string[] }> = []
  const estimates: string[][] = []
  const invoke = async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    if (method === 'listProjectExtractions') return makeProjectExtractions([]) as T
    if (method === 'listExtractionSchemas') return ws55.extractionSchemas as T
    if (method === 'listSchemaSuggestions') return [] as T
    if (method === 'listSchemaRevisions') return [makeSchemaRevision()] as T
    if (method === 'getSchemaRevision') return makeSchemaRevision() as T
    if (method === 'estimateBatchExtraction') {
      estimates.push(params.sourceDocumentIds as string[])
      return { available: true, estimatedMs: 120000, estimatedQueueWaitMs: null, documentCount: 50, sampleCount: 1, totalPages: 100, calibrationSource: 'project' } as T
    }
    if (method === 'openBatchExtraction') {
      starts.push(params as { sourceDocumentIds: string[] })
      return { disposition: 'created', batchExtraction: makeBatchExtraction() } as T
    }
    throw Error('unexpected_ipc:' + method)
  }
  const api = createDesktopBatchApi(invoke, { getWorkspace: () => ws55 })
  const durable = createDesktopDurableApi(invoke, { getWorkspace: () => ws55 })
  const root = createRoot(dom.container)
  try {
    await act(async () => {
      root.render(React.createElement(Session.Provider,
        { value: { data: ws55, busy: '', work: async () => true, connect() {}, refresh() {} } },
        React.createElement(DurableApiProvider, { api: durable },
          React.createElement(BatchApiProvider, { api },
            React.createElement(Project, {
              data: ws55, projectId: PROJECT_ID, activeDocumentId: null,
              openDocument() {}, onOpenTemplate() {}, onHome() {}, onImport() {}, onReprocess() {}, modelControls: null,
            }),
          ),
        ),
      ))
    })
    await flushTicks()
    const button = (label: string) => Array.from(dom.container.querySelectorAll('button')).find(b => b.textContent === label)
    if (state) assert.match(dom.container.textContent ?? '', new RegExp(`Extraction ${state} · 0/1`))
    const prepare = button('Select first 50 of 55 pending PDFs')
    assert.ok(prepare)
    await act(async () => { prepare.click() })
    await flushTicks()
    const boxes = Array.from(dom.container.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
      .filter(box => box.closest('label')?.textContent?.includes('.pdf'))
    assert.equal(boxes.length, 55)
    assert.equal(boxes.filter(box => box.checked).length, 50)
    assert.equal(boxes[50]!.checked, false)
    assert.match(dom.container.textContent ?? '', /Left out: doc-51\.pdf/)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
    assert.deepEqual(estimates[0], sources55.slice(0, 50).map(s => s.documentId))
    assert.equal(starts.length, 0)
    await act(async () => { boxes[0]!.click() })
    const run = button('Run 49 Source Documents')
    assert.ok(run && !run.disabled)
    await act(async () => { run.click() })
    await flushTicks()
    assert.equal(starts.length, 1)
    assert.deepEqual(starts[0]!.sourceDocumentIds, sources55.slice(1, 50).map(s => s.documentId))
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})
}

test('Codex P3 R1 #8 & #9: queueTicketsInChunks and listSourceIngestionsChunked split >50 PDFs cleanly into <=50 batches', async () => {
  const tickets = Array.from({ length: 105 }, (_, i) => ({ ticket: i + 1, name: `scan-${i + 1}.pdf` }))
  const enqueueSizes: number[] = []
  const chunkNotifications: number[] = []
  const queued = await queueTicketsInChunks({
    projectId: PROJECT_ID,
    ocr: false,
    ocrModel: 'surya',
    layout: 'spread',
    files: tickets,
    enqueue: async params => {
      assert.ok(params.files.length <= 50)
      enqueueSizes.push(params.files.length)
      const workflowIds = params.files.map(f => `wf-${f.ticket}`)
      const ingestions: SourceIngestion[] = params.files.map(f => ({
        workflowId: `wf-${f.ticket}`,
        projectContextId: PROJECT_ID,
        name: `scan-${f.ticket}.pdf`,
        layout: 'spreads',
        status: 'queued',
        createdAt: '2026-12-16T12:00:00.000Z',
      }))
      return { ingestions, workflowIds }
    },
    onChunkQueued: part => chunkNotifications.push(part.workflowIds.length),
  })
  assert.deepEqual(enqueueSizes, [50, 50, 5])
  assert.deepEqual(chunkNotifications, [50, 50, 5])
  assert.equal(queued.workflowIds.length, 105)
  assert.equal(queued.ingestions.length, 105)

  const listSizes: number[] = []
  const listed = await listSourceIngestionsChunked({
    projectId: PROJECT_ID,
    workflowIds: queued.workflowIds,
    list: async params => {
      const ids = params.workflowIds ?? []
      assert.ok(ids.length <= 50)
      listSizes.push(ids.length)
      return {
        ingestions: ids.map(id => ({
          workflowId: id,
          projectContextId: PROJECT_ID,
          name: `${id}.pdf`,
          layout: 'spreads' as const,
          status: 'parsing' as const,
          createdAt: '2026-12-16T12:00:00.000Z',
        })),
        absent: [],
      }
    },
  })
  assert.deepEqual(listSizes, [50, 50, 5])
  assert.equal(listed.ingestions.length, 105)
})

test('Codex P3 R1 #11: opening a template-B batch member syncs selectedSchemaId so B stays live/editable instead of read-only under A', () => {
  const jobA = makeJob({
    id: JOB_1,
    documentId: DOC_1,
    extractionSchemaId: SCHEMA_ID,
    inputs: { ...makeJob().inputs, schemaRevisionId: REV_1, sourceRevisionId: SRC_REV_1 },
  })
  const jobB = makeJob({
    id: JOB_2,
    documentId: DOC_1,
    extractionSchemaId: SCHEMA_2_ID,
    inputs: { ...makeJob().inputs, schemaRevisionId: REV_2, sourceRevisionId: SRC_REV_1, batchId: BATCH_2 },
  })
  const schemas = [
    { id: REV_1, extractionSchemaId: SCHEMA_ID },
    { id: REV_2, extractionSchemaId: SCHEMA_2_ID },
  ]
  const resolvedSchema = resolveSchemaIdForExtraction(JOB_2, [jobB, jobA], schemas)
  assert.equal(resolvedSchema, SCHEMA_2_ID)

  // Before syncing (template A active): latestJob resolves to A (making B read-only!).
  const latestUnderA = resolveLatestDocumentJob({
    jobs: [jobB, jobA],
    documentId: DOC_1,
    selectedSchemaId: SCHEMA_ID,
    schemas,
    currentSourceRevisionId: SRC_REV_1,
  })
  assert.equal(latestUnderA?.id, JOB_1)

  // After syncing selectedSchemaId to resolvedSchema (B): latestJob resolves to B so B is live/editable!
  const latestUnderB = resolveLatestDocumentJob({
    jobs: [jobB, jobA],
    documentId: DOC_1,
    selectedSchemaId: resolvedSchema,
    schemas,
    currentSourceRevisionId: SRC_REV_1,
  })
  assert.equal(latestUnderB?.id, JOB_2)
})

test('Codex P3 R1 #16: cancelling native Project Export save dialog dismisses cleanly without showing missing-reviews message', async () => {
  const dom = setupJsdom()
  setDefaultDurableApiForbidden(true)
  setDefaultBatchApiForbidden(true)

  const ws = makeWorkspace()
  const batch1 = makeBatchExtraction()
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'listProjectExtractions') return makeProjectExtractions([batch1]) as T
    if (method === 'listExtractionSchemas') return (ws.extractionSchemas ?? []) as T
    if (method === 'getSchemaRevision') return makeSchemaRevision() as T
    if (method === 'durableRead') return makeDurableHead((params as { id: string }).id, 'folio-01.pdf') as T
    if (method === 'durablePage') return makeDurablePage((params as { id: string }).id, 'Florentine Charter 1') as T
    if (method === 'saveExport') return false as T // User clicked Cancel in OS file save dialog!
    throw new Error(`unexpected_ipc:${method}`)
  }
  const durableApi = createDesktopDurableApi(invoke, { getWorkspace: () => ws })
  const batchApi = createDesktopBatchApi(invoke, { getWorkspace: () => ws, getDurableApi: () => durableApi })

  let dismissed = 0
  const root = createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          DurableApiProvider,
          { api: durableApi },
          React.createElement(
            BatchApiProvider,
            { api: batchApi },
            React.createElement(ProjectExportDialog, {
              projectContextId: PROJECT_ID,
              currentSchemaRevisionId: REV_1,
              documents: [{ id: DOC_1, name: 'folio-01.pdf' }],
              name: 'Florence Ledgers',
              onDismiss: () => { dismissed += 1 },
            }),
          ),
        ),
      )
    })
    await flushTicks(6)
    const exportBtn = Array.from(dom.win.document.querySelectorAll('button')).find(
      b => /CSV/i.test(b.textContent ?? '') && !/Cancel|Close|Dismiss/i.test(b.textContent ?? ''),
    )
    assert.ok(exportBtn, 'ProjectExportDialog should render CSV export button')
    await act(async () => {
      exportBtn.click()
    })
    await flushTicks(6)
    assert.equal(dismissed, 1, 'Cancelling native save dialog should dismiss ProjectExportDialog cleanly')
    assert.doesNotMatch(
      dom.container.textContent ?? '',
      /No document has reviewed results/i,
      'Cancelled native save dialog must never report missing reviews',
    )
  } finally {
    await act(async () => { root.unmount() })
    setDefaultDurableApiForbidden(false)
    setDefaultBatchApiForbidden(false)
    dom.cleanup()
  }
})

test('changing only the reasoning credential invalidates a batch confirmation', async () => {
  const ws = makeWorkspace({ connections: [TARGET_A, TARGET_B], roles: { fields: TARGET_A, reasoning: TARGET_B },
    credentialGenerations: { [TARGET_A.id]: 1, [TARGET_B.id]: 7 } })
  const api = createDesktopBatchApi(async () => { throw Error('unexpected_ipc') }, {
    getWorkspace: () => ws,
    confirmBatchAction: async () => {
      ws.credentialGenerations![TARGET_B.id]++
      return true
    },
  })
  const input = { projectContextId: PROJECT_ID, schemaRevisionId: REV_1, strategy: 'CATALOG' as const, sourceDocumentIds: [DOC_1] }
  for (const kind of ['open', 'rerun'] as const) {
    await api.capabilities!.confirmBatchAction!({ ...input, kind })
    await assert.rejects(api.openBatchExtraction({ ...input, force: kind === 'rerun', method: { models: null, settings: { unified: {} } } }),
      (error: unknown) => (error as { code?: string }).code === 'connection_changed')
  }
})

test('P4R3-6: batch confirmation pins exact confirmed target/reasoningTarget and rejects destination drift on open and Run again', async () => {
  const targetB: Target = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    baseUrl: 'https://api.anthropic.com/v1',
    credential: 'remembered',
    contextTokens: 200_000,
    maxTokens: 16_000,
  }
  const wsA = makeWorkspace({ connections: [TARGET_A], roles: { extract: TARGET_A, fields: TARGET_A } })
  const wsB = makeWorkspace({ connections: [targetB], roles: { extract: targetB, fields: targetB } })

  // Reject assignment changes between pinning and dispatch, for both open and rerun.
  let currentWs = wsA
  const openCalls: Record<string, unknown>[] = []
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'openBatchExtraction') {
      openCalls.push(params as Record<string, unknown>)
      return { batchExtraction: makeBatchExtraction(), disposition: 'created' } as T
    }
    throw new Error(`unexpected:${method}`)
  }
  const batchApi = createDesktopBatchApi(invoke, {
    getWorkspace: () => currentWs,
    confirmBatchAction: async () => {
      // Simulate async workspace refresh delivering B while dialog displayed A!
      currentWs = wsB
      return { confirmed: true, target: TARGET_A, reasoningTarget: null }
    },
  })

  for (const kind of ['open', 'rerun'] as const) {
    currentWs = wsA
    const confirmed = await batchApi.capabilities!.confirmBatchAction!({
      kind,
      projectContextId: PROJECT_ID,
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1],
    })
    assert.equal(confirmed, true)
    await assert.rejects(
      () =>
        batchApi.openBatchExtraction({
          projectContextId: PROJECT_ID,
          schemaRevisionId: REV_1,
          strategy: 'CATALOG',
          sourceDocumentIds: [DOC_1],
          ...(kind === 'rerun' ? { force: true } : {}),
          method: { models: null, settings: { unified: {} } },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'connection_changed',
      `${kind} must reject with connection_changed instead of silently submitting B`,
    )
  }
  assert.equal(openCalls.length, 0, 'Backend openBatchExtraction must never receive drifted destination B')
})

test('R27-1 + R28-6: Desktop Inspector preserves shownCut and resets Results for editable intermediate snapshots', async () => {
  const { resolveShownCut, shouldResetDisplayedResults } = await import('../ui/Inspector.tsx')
  // Editable intermediate snapshot 1 opened from History (`historical: false, readOnly: false, pinnedCut: true`)
  // while snapshot 2 is latest -> History's "Compare with shown" MUST target snapshot 1 (`shownCut`) AND
  // requesting live (`requestedCut: undefined`) MUST reset Results!
  const editableIntermediate = {
    extractionId: 'job-1',
    snapshotVersion: 1,
    feedbackVersion: 0,
    readOnly: false,
    historical: false,
    pinnedCut: true,
  }
  const shownCut = resolveShownCut(editableIntermediate, null)
  assert.deepEqual(shownCut, { snapshotVersion: 1, feedbackVersion: 0 })
  assert.equal(
    shouldResetDisplayedResults({
      targetExtractionId: 'job-1',
      shownExtractionId: 'job-1',
      requestedCut: undefined,
      shownCut,
      localHistoricalCutReadOnly: false,
      activeDisplayedCut: editableIntermediate,
      latestSnapshotVersion: 2,
    }),
    true,
  )
  // R30-7: Opening an explicit pinned historical cut (`s1/f0`) over an editable intermediate snapshot
  // with identical numeric versions (`s1/f0, historical: false`) MUST also reset into read-only mode.
  assert.equal(
    shouldResetDisplayedResults({
      targetExtractionId: 'job-1',
      shownExtractionId: 'job-1',
      requestedCut: { snapshotVersion: 1, feedbackVersion: 0 },
      shownCut,
      localHistoricalCutReadOnly: false,
      activeDisplayedCut: editableIntermediate,
      latestSnapshotVersion: 2,
    }),
    true,
  )
  // Already on live snapshot 2 (`pinnedCut: false`) -> shownCut is null and no unnecessary remount.
  const liveCut = {
    extractionId: 'job-1',
    snapshotVersion: 2,
    feedbackVersion: 0,
    readOnly: false,
    historical: false,
    pinnedCut: false,
  }
  assert.equal(resolveShownCut(liveCut, null), null)
  assert.equal(
    shouldResetDisplayedResults({
      targetExtractionId: 'job-1',
      shownExtractionId: 'job-1',
      requestedCut: undefined,
      shownCut: null,
      localHistoricalCutReadOnly: false,
      activeDisplayedCut: liveCut,
      latestSnapshotVersion: 2,
    }),
    false,
  )
})
