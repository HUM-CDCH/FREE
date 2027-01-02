import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import type { DurablePage } from 'extraction/durable-types'
import { evidenceAnchorIdOf } from 'extraction/kei-evidence'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import type { SchemaNode } from 'extraction/schema'
import { evidenceLinkForBasis } from '../../studio/shared/compareValueHelpers.ts'
import type { DocumentHistory as DocumentHistoryPayload, ValueHistory as ValueHistoryPayload } from '../../studio/shared/documentHistory.contract'
import type { SchemaRevision, SchemaRevisionSummary } from '../../studio/shared/schemaRevision.contract'
import { createSelectionChannel } from '../../studio/src/selectionChannel'
import {
  DESKTOP_HTTP_FORBIDDEN_ERROR,
  getDefaultDurableApi,
  setDefaultDurableApiForbidden,
} from '../../studio/src/durableApi'
import { DurableApiProvider } from '../../studio/src/DurableApiProvider'
import type { DurableState } from '../../studio/src/durableExtractionApi'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'
import type { CompareEvidenceDispatchDeps, CompareSourceState } from '../ui/App.tsx'
import type { DisplayedCutInfo, ReviewFlushHandle } from '../ui/Review.tsx'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { validator } from '../src/evidence.ts'
import { render } from '../src/export.ts'
import { fingerprint } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { Workspace } from '../src/workspace.ts'
import { definition, fixture } from './archive.mts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const { default: DocumentHistory } = await import('../../studio/src/DocumentHistory')
const { default: ValueHistory } = await import('../../studio/src/ValueHistory')
const { default: ExtractionCompareView } = await import('../../studio/src/ExtractionCompareView')
const { explain, hasOpenJob, incompleteSourceHelp, Session, sourceFailureHelp } = await import('../ui/session.ts')
const {
  dispatchCompareEvidence,
  navigateWithFlush,
  resolveInspectorView,
  resolveViewSelection,
  resolveViewerSource,
  workflowActionsState,
} = await import('../ui/App.tsx')
const {
  flushInspectorBeforeExit,
  isResumeBlockedByPendingSelection,
  resolveShownCut,
} = await import('../ui/Inspector.tsx')
const { pendingExtractSource } = await import('../ui/Project.tsx')
const {
  buildDesktopExtractionModelListing,
  createDesktopDurableApi,
  encodeDesktopTargetDescriptorKey,
  isDesktopTransientReadError,
  readDesktopParsedDocument,
} = await import('../ui/desktopDurableApi.ts')
const { default: Review, jobToExtractionAttempt } = await import('../ui/Review.tsx')

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const DOC_ID = '22222222-2222-4222-8222-222222222222'
const SRC_REV_1 = '33333333-3333-4333-8333-333333333333'
const SRC_REV_2 = '33333333-3333-4333-8333-333333333334'
const SCHEMA_ID = '44444444-4444-4444-8444-444444444444'
const SCHEMA_REV_1 = '55555555-5555-4555-8555-555555555551'
const SCHEMA_REV_2 = '55555555-5555-4555-8555-555555555552'
const JOB_1 = '66666666-6666-4666-8666-666666666661'
const JOB_2 = '66666666-6666-4666-8666-666666666662'
const SEL_1 = '77777777-7777-4777-8777-777777777771'

const titleNode: SchemaNode = { id: 'f-title', name: 'title', type: 'string' }

const makeJob = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  id: JOB_1,
  documentId: DOC_ID,
  extractionSchemaId: SCHEMA_ID,
  schemaRevisionNumber: 1,
  schemaRecordScope: 'records',
  schemaRecordDescription: 'Catalogue item',
  schemaName: 'Catalogue',
  state: 'complete',
  intent: 'RUN',
  version: 1,
  epoch: 1,
  unknown: 0,
  reviewed: false,
  error: null,
  inputs: {
    sourceRevisionId: SRC_REV_1,
    schemaRevisionId: SCHEMA_REV_1,
    selectionId: SEL_1,
    sourceName: 'catalog.pdf',
    strategy: 'CATALOG',
    mode: 'single',
    incompletePages: [],
    target: {
      id: 'conn-1',
      provider: 'codex-cli',
      model: 'gpt-6.3-astra',
      baseUrl: 'codex://local',
      credential: 'none',
      contextTokens: 128000,
      maxTokens: 8192,
    },
  },
  ...overrides,
})

function makeDurableState(overrides: Partial<DurableState> = {}): DurableState {
  return {
    protocol: 1,
    projectId: PROJECT_ID,
    extractionId: JOB_1,
    strategy: 'CATALOG',
    status: 'COMPLETED',
    controlVersion: 2,
    pendingResume: false,
    selection: {
      id: SEL_1,
      extractionId: JOB_1,
      ordinal: 1,
      schemaRevisionId: SCHEMA_REV_1,
      schemaHash: 'h',
      schemaTree: { recordDescription: 'Catalogue item', schemaNodes: [titleNode] },
      method: { models: null, settings: {} },
      resolved: { protocol: 1, plannerVersion: 1, promptVersion: 1, fieldPreviewVersion: 1, options: {}, startPage: null },
      digest: 'd',
      createdAt: '2026-12-10T10:00:00.000Z',
    },
    pendingSelection: null,
    schemaRevisions: [
      { schemaRevisionId: SCHEMA_REV_1, extractionSchemaId: SCHEMA_ID, name: 'Catalogue', revisionNumber: 1, recordScope: 'records' },
    ],
    source: {
      sourceRevisionId: SRC_REV_1,
      generation: 'g1',
      digest: 'd1',
      sha256: 's1',
      name: 'catalog.pdf',
    },
    sourceRevisionId: SRC_REV_1,
    snapshotVersion: 1,
    assessmentVersion: 0,
    assessmentAwaited: false,
    feedbackVersion: 0,
    latestFinalization: null,
    counts: { inFlight: 0, saved: 1, pending: 0 },
    failure: null,
    records: [{ ordinal: 0, page: 1 }],
    recordsFinal: true,
    reading: [],
    attempt: null,
    ...overrides,
  } as unknown as DurableState
}

function makeDurableValue(overrides: Record<string, unknown> = {}): DurablePage['values'][number] {
  return {
    id: 'val-1',
    recordId: 'rec-1',
    fieldId: 'f-title',
    path: ['records', 0, 'title'],
    selectionId: SEL_1,
    schemaRevisionId: SCHEMA_REV_1,
    node: titleNode,
    modelValue: 'Old Title',
    evidence: [],
    links: [],
    grounding: 'ungrounded',
    processing: 'saved',
    lineage: [],
    correction: null,
    historicalCorrection: null,
    ...overrides,
  } as unknown as DurablePage['values'][number]
}

function makeDurablePage(values = [makeDurableValue()], overrides: Partial<DurablePage> = {}): DurablePage {
  const approved = values.filter(v => v.correction?.decision.action === 'APPROVED').length
  const edited = values.filter(v => v.correction?.decision.action === 'EDITED').length
  const rejected = values.filter(v => v.correction?.decision.action === 'REJECTED').length
  const toCheck = values.length - approved - edited - rejected
  return {
    extractionId: JOB_1,
    snapshotVersion: 1,
    assessmentVersion: 0,
    feedbackVersion: 0,
    finalization: null,
    review: null,
    reviewCounts: { required: values.length, approved, edited, rejected, toCheck },
    status: 'COMPLETED',
    coverage: null,
    schemaRevisionId: SCHEMA_REV_1,
    schemaRevisions: [
      { schemaRevisionId: SCHEMA_REV_1, extractionSchemaId: SCHEMA_ID, name: 'Catalogue', revisionNumber: 1, recordScope: 'records' },
    ],
    total: values.length,
    values,
    next: null,
    ...overrides,
  } as unknown as DurablePage
}

function makeParsedDocument(): ParsedDocument {
  return JSON.parse(
    readFileSync(new URL('../../studio/src/assets/parsed_document.v2.json', import.meta.url), 'utf8'),
  ) as ParsedDocument
}

function setupJsdom() {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as {
    JSDOM: new (html: string, opts?: { url?: string; pretendToBeVisual?: boolean }) => { window: Window & Record<string, unknown> }
  }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://tauri.localhost/',
    pretendToBeVisual: true,
  })
  const win = dom.window
  const dialogProto = (win.HTMLDialogElement as unknown as { prototype?: { showModal?: () => void; close?: () => void } } | undefined)?.prototype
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
    CustomEvent: globalThis.CustomEvent,
    getComputedStyle: globalThis.getComputedStyle,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Element: win.Element,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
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
        CustomEvent: saved.CustomEvent,
        getComputedStyle: saved.getComputedStyle,
        fetch: saved.fetch,
        IS_REACT_ACT_ENVIRONMENT: saved.IS_REACT_ACT_ENVIRONMENT,
      })
      if (saved.navigator) {
        Object.defineProperty(globalThis, 'navigator', saved.navigator)
      }
    },
  }
}

test('hasOpenJob and workflowActionsState share one non-terminal admission guard and allow single-doc runs before approval', () => {
  for (const state of ['queued', 'running', 'paused', 'failed', 'interrupted'] as const) {
    const open = [makeJob({ state, intent: state === 'paused' ? 'PAUSE' : 'RUN' })]
    assert.equal(hasOpenJob(open, SRC_REV_1), true, state)
    assert.equal(hasOpenJob(open, 'src-other'), false, state)

    const draft = workflowActionsState({
      schema: { id: SCHEMA_REV_1, approved: false, definition: {} } as WorkspaceState['schemas'][number],
      sourceId: SRC_REV_1,
      jobs: open,
    })
    assert.equal(draft.showRun, false, `draft blocked when ${state}`)

    const approved = workflowActionsState({
      schema: { id: SCHEMA_REV_1, approved: true, definition: {} } as WorkspaceState['schemas'][number],
      sourceId: SRC_REV_1,
      jobs: open,
    })
    assert.equal(approved.showRun, false, `approved blocked when ${state}`)
  }

  const draftReady = workflowActionsState({
    schema: { id: SCHEMA_REV_1, approved: false, definition: {} } as WorkspaceState['schemas'][number],
    sourceId: SRC_REV_1,
    jobs: [],
  })
  assert.equal(draftReady.showRun, true)
  assert.equal(draftReady.showRerun, false)

  const draftRerun = workflowActionsState({
    schema: { id: SCHEMA_REV_1, approved: false, definition: {} } as WorkspaceState['schemas'][number],
    sourceId: SRC_REV_1,
    jobs: [makeJob({ state: 'complete' })],
  })
  assert.equal(draftRerun.showRun, false)
  assert.equal(draftRerun.showRerun, true)

  for (const state of ['complete', 'stopped'] as const) {
    const ended = [makeJob({ state, intent: state === 'stopped' ? 'STOP' : 'RUN' })]
    assert.equal(hasOpenJob(ended, SRC_REV_1), false, state)
  }
})

test('pendingExtractSource targets the first unextracted, stale-source, or stale-schema PDF', () => {
  const sources = [
    { id: 'src-1', documentId: 'doc-1', name: 'a.pdf' },
    { id: 'src-2', documentId: 'doc-2', name: 'b.pdf' },
  ] as WorkspaceState['sources']
  const schemas = [{ id: 'schema-2', approved: true, definition: {} }] as WorkspaceState['schemas']

  const firstPending = pendingExtractSource({
    sources,
    schemas,
    jobs: [makeJob({ documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } })],
  }, 'src-1')
  assert.equal(firstPending?.id, 'src-2')

  const staleSchema = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-1' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-2')
  assert.equal(staleSchema?.id, 'src-1')

  const skipsBlocked = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'paused', intent: 'PAUSE', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-1')
  assert.equal(skipsBlocked?.id, 'src-2')

  const allDone = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'doc-2')
  assert.equal(allDone?.id, 'src-2')

  const allBlocked = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'paused', intent: 'PAUSE', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'failed', intent: 'RUN', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-2')
  assert.equal(allBlocked, undefined)
})

test('desktopDurableApi enforces fail-closed HTTP guard and maps every DurableApi call to sidecar IPCs', async () => {
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('unexpected_fetch')
  }) as typeof fetch

  try {
    setDefaultDurableApiForbidden(true)
    assert.throws(() => getDefaultDurableApi(), new RegExp(DESKTOP_HTTP_FORBIDDEN_ERROR))

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const parsedDoc = makeParsedDocument()
    const v1 = makeDurableValue({ id: 'val-1', modelValue: 'First' })
    const v2 = makeDurableValue({ id: 'val-2', modelValue: 'Second' })

    const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
      const rec = params as Record<string, unknown>
      calls.push({ method, params: rec })
      if (method === 'durableRead') return makeDurableState() as T
      if (method === 'durablePage') {
        if (rec.offset === 1) return makeDurablePage([v2], { total: 2, next: null }) as T
        if (rec.valueId) return makeDurablePage([v1], { total: 1, next: null }) as T
        return makeDurablePage([v1], { total: 2, next: { snapshotVersion: 1, feedbackVersion: 0, offset: 1, limit: 1 } }) as T
      }
      if (method === 'durableSaveCorrection') return { id: 'c1', revision: 1, feedbackVersion: 1, included: true } as T
      if (method === 'durableSaveCellApproval') return { id: 'c2', revision: 2, feedbackVersion: 2, included: false } as T
      if (method === 'parsedDocument') {
        if (rec.id === 'missing-doc') throw 'parsed_document_unavailable'
        return { document: parsedDoc, markdown: 'Old Title' } as T
      }
      if (method === 'durableCommand') return { controlVersion: 3, status: 'PAUSED', pendingResume: false } as T
      if (method === 'durableFinalize') return { id: 'fin-1' } as T
      if (method === 'durableSaveSelection') return { selectionId: SEL_1, controlVersion: 4 } as T
      if (method === 'durableAdoptSelection') return { selectionId: SEL_1, controlVersion: 5 } as T
      if (method === 'durableHistory') return { selections: [], snapshots: [], finalizations: [], corrections: [] } as T
      if (method === 'documentHistory') return { truncated: false, extractions: [] } as T
      if (method === 'valueHistory') return { readings: [], unmatched: 0, untraceableRevisions: 0, truncated: false } as T
      if (method === 'listSchemaRevisions') {
        return [{ schemaRevisionId: SCHEMA_REV_1, extractionSchemaId: SCHEMA_ID, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-12-10T00:00:00Z', stabilisedAt: null, recordScope: 'records', schemaNodes: [titleNode] }] as T
      }
      if (method === 'getSchemaRevision') {
        return { schemaRevisionId: SCHEMA_REV_1, extractionSchemaId: SCHEMA_ID, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-12-10T00:00:00Z', stabilisedAt: null, recordScope: 'records', recordDescription: 'Item', schemaNodes: [titleNode] } as T
      }
      if (method === 'export' || method === 'saveExport') return true as T
      throw new Error(`unexpected method ${method}`)
    }

    let mutations = 0
    const api = createDesktopDurableApi(invoke, { onMutate: () => { mutations += 1 } })
    assert.equal(api.capabilities?.localSelectionControls, true)
    assert.equal(api.capabilities?.exportCompleteMessage, 'Export saved.')
    assert.equal(await api.readExtractionModels(), null)

    const head = await api.readHead(JOB_1)
    assert.equal(head.extractionId, JOB_1)

    // Paginated readValues stitches pages cleanly.
    const fullPage = await api.readValues(JOB_1, { snapshotVersion: 1 })
    assert.deepEqual(fullPage.values.map(v => v.id), ['val-1', 'val-2'])

    await api.readValue(JOB_1, 'val-1', { snapshotVersion: 1, feedbackVersion: 0 })
    assert.equal(mutations, 0, 'reads must not trigger onMutate')
    await api.saveCorrection(JOB_1, 'val-1', {
      expectedRevision: 0,
      snapshotVersion: 1,
      action: 'EDITED',
      value: 'New Title',
      included: true,
      evidence: [],
    })
    await api.saveCell(JOB_1, 'val-1', {
      snapshotVersion: 1,
      expectedRevision: 1,
      path: ['records', 0, 'items', 0, 'label'],
      approved: true,
    })

    // control maps body.id -> commandId.
    await api.control(JOB_1, { id: 'cmd-uuid', expectedVersion: 2, action: 'editing' })
    const cmdCall = calls.find(c => c.method === 'durableCommand')
    assert.deepEqual(cmdCall?.params, { id: JOB_1, commandId: 'cmd-uuid', expectedVersion: 2, action: 'editing' })

    await api.finalize(JOB_1, { snapshotVersion: 1, feedbackVersion: 1 })
    await api.saveSelection(JOB_1, { expectedVersion: 3, schemaRevisionId: SCHEMA_REV_1, method: { settings: {} }, startPage: 2, catalogConcurrency: 3 })
    await api.adoptSelection(JOB_1, { expectedVersion: 4, selectionId: SEL_1, reprocessValueIds: ['val-1'] })
    assert.equal(mutations, 6, 'saveCorrection, saveCell, control, finalize, saveSelection, and adoptSelection must notify onMutate')
    await api.readHistory(JOB_1)
    await api.readHistory(JOB_1, undefined, { valueId: 'val-1', includeSnapshots: false })
    const compactHistoryCall = calls.filter(c => c.method === 'durableHistory').at(-1)
    assert.deepEqual(compactHistoryCall?.params, { id: JOB_1, valueId: 'val-1', includeSnapshots: false })
    await api.readHistorySummary(JOB_1)
    await api.readDocumentHistory(PROJECT_ID, DOC_ID)
    await api.readValueHistory(PROJECT_ID, DOC_ID, JOB_1, 'val-1')
    await api.listSchemaRevisions(PROJECT_ID, SCHEMA_ID, 30)
    await api.getSchemaRevision(PROJECT_ID, SCHEMA_ID, SCHEMA_REV_1)

    // exportResult sends strict durable branch ({ id, snapshotVersion, feedbackVersion, format, choices, filename }) without legacy version/revision.
    const saved = await api.exportResult(
      { state: head, page: makeDurablePage([v1]) },
      'csv',
      { rowsRepresent: '$', otherRepeatedFields: 'preserve' },
      'catalog.pdf',
    )
    assert.equal(saved, true)
    const exportCall = calls.find(c => c.method === 'export')
    assert.ok(exportCall)
    assert.equal(exportCall.params.snapshotVersion, 1)
    assert.equal(exportCall.params.feedbackVersion, 0)
    assert.equal('version' in exportCall.params, false)
    assert.equal('revision' in exportCall.params, false)
    assert.equal(exportCall.params.format, 'csv')

    // parsedDocument decodes valid docs and returns null on parsed_document_unavailable.
    const decoded = await readDesktopParsedDocument(SRC_REV_1, undefined, invoke)
    assert.equal(decoded?.markdown, 'Old Title')
    assert.equal(await readDesktopParsedDocument('missing-doc', undefined, invoke), null)

    // Transient error classifier separates retryable vs terminal desktop codes.
    assert.equal(isDesktopTransientReadError('project_busy'), true)
    assert.equal(isDesktopTransientReadError('service_unavailable'), true)
    assert.equal(isDesktopTransientReadError(new TypeError('stream dropped')), true)
    assert.equal(isDesktopTransientReadError('invalid_request'), false)
    assert.equal(isDesktopTransientReadError(DESKTOP_HTTP_FORBIDDEN_ERROR), false)
    assert.equal(fetchCalls, 0)
  } finally {
    setDefaultDurableApiForbidden(false)
    globalThis.fetch = originalFetch
  }
})

test('Review explains an incomplete source using the pages pinned to the failed extraction', async () => {
  const env = setupJsdom()
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(env.container)
  const job = makeJob({ state: 'failed', error: 'source_incomplete' })
  job.inputs.incompletePages = [1, 3, 4, 6, 7, 8]
  const state = makeDurableState({ status: 'FAILED', failure: { code: 'source_incomplete' } })
  const page = makeDurablePage(undefined, { status: 'FAILED' })
  const api = createDesktopDurableApi(async <T,>(method: string): Promise<T> => {
    if (method === 'durableRead') return state as T
    if (method === 'durablePage') return page as T
    if (method === 'parsedDocument') return { document: makeParsedDocument(), markdown: 'Old Title' } as T
    return null as T
  })
  const selection = createSelectionChannel()
  const review = (documentRevisionId: string, currentIncompletePages: number[]) =>
    React.createElement(DurableApiProvider, { api },
      React.createElement(Review, { job, selection, documentRevisionId, currentIncompletePages }))
  try {
    await React.act(async () => {
      root.render(review(SRC_REV_1, job.inputs.incompletePages))
    })
    assert.match(env.container.textContent, /pages 1, 3, 4, 6, 7, 8.*Reprocess.*Local OCR.*new extraction/)
    assert.doesNotMatch(env.container.textContent, /Retry continues/)
    const details = env.container.querySelector<HTMLButtonElement>('[aria-label="Run details"]')
    assert.ok(details)
    await React.act(async () => { details.click() })
    assert.match(env.container.textContent, /Retry and Resume use the same incomplete PDF revision/)
    assert.match(env.container.textContent, /source_incomplete/)

    // Reprocess published a complete revision while this failed extraction stayed open.
    await React.act(async () => { root.render(review(SRC_REV_2, [])) })
    assert.match(env.container.textContent, /earlier PDF revision.*pages 1, 3, 4, 6, 7, 8.*new extraction.*current PDF revision/)
    assert.match(env.container.textContent, /Retry and Resume use the same incomplete PDF revision/)
    assert.doesNotMatch(env.container.textContent, /Reprocess|Local OCR/)
  } finally {
    await React.act(async () => { root.unmount() })
    env.cleanup()
  }
})

test('A newer revision can still need OCR without changing the pages reported for the failed extraction', () => {
  const job = makeJob({ state: 'failed', error: 'source_incomplete' })
  job.inputs.incompletePages = [7]
  const help = sourceFailureHelp(job, SRC_REV_2, [12])
  assert.ok(help)
  assert.match(help.summary, /earlier PDF revision.*page 7.*current PDF revision also.*Reprocess.*Local OCR/)
  assert.doesNotMatch(help.summary, /page 12/)
  assert.match(sourceFailureHelp(job, SRC_REV_2)!.summary, /Check the current PDF revision/)
  assert.equal(sourceFailureHelp({ ...job, error: 'reader_failed' }, SRC_REV_2, []), undefined)
})

test('Incomplete PDF guidance stays short for long page lists and includes every page in details', () => {
  const pages = Array.from({ length: 20 }, (_, i) => 2 * i + 1)
  const { summary, detail } = incompleteSourceHelp(pages)
  assert.match(summary, /20 pages/)
  assert.ok(detail.includes(pages.join(', ')))
  assert.match(incompleteSourceHelp([7]).summary, /page 7\./)
  assert.match(explain('source_incomplete'), /Reprocess.*Local OCR/)
})

test('Review (Studio DurableResults host): flush guard, secret rejection, admission lock preserving drafts, onDisplayedCut, and onOpenSavedCorrection', async () => {
  const env = setupJsdom()
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('unexpected_fetch')
  }) as typeof fetch
  setDefaultDurableApiForbidden(true)

  const state = makeDurableState()
  const historicalCorrection = {
    extractionId: JOB_2,
    valueId: 'val-1',
    snapshotVersion: 1,
    feedbackVersion: 2,
  }
  const value = makeDurableValue({ historicalCorrection })
  const page = makeDurablePage([value])
  let saveGate = Promise.withResolvers<{ id: string; revision: number; feedbackVersion: number; included: boolean }>()
  let saveCalls = 0
  let exportAnswer = false

  const api = createDesktopDurableApi(async <T,>(method: string): Promise<T> => {
    if (method === 'durableRead') return state as T
    if (method === 'durablePage') return page as T
    if (method === 'durableSaveCorrection') {
      saveCalls += 1
      return saveGate.promise as Promise<T>
    }
    if (method === 'export') return exportAnswer as T
    return null as T
  })

  const { createRoot } = await import('react-dom/client')
  const root = createRoot(env.container)
  const selection = createSelectionChannel()
  const job = makeJob()
  const displayedCuts: Array<DisplayedCutInfo | null> = []
  const openedCorrections: unknown[] = []
  let flushHandle: ReviewFlushHandle | null = null

  const cleanSchema = {
    snapshot: () => ({ view: 'editing' as const, input: null, draft: null, save: null, useBlockedReason: null }),
    prepareUse: async () => { throw new Error('unused') },
    flush: async () => null,
  } as unknown as Parameters<typeof flushInspectorBeforeExit>[0]

  const renderReview = (locked = false) =>
    React.createElement(
      DurableApiProvider,
      { api },
      React.createElement(
        Session.Provider,
        {
          value: {
            data: {} as unknown as WorkspaceState,
            busy: '',
            error: '',
            notice: '',
            work: async () => true,
            connect: () => {},
            refresh: () => {},
          },
        },
        React.createElement(Review, {
          job,
          projectId: PROJECT_ID,
          selection,
          visible: true,
          locked,
          onDisplayedCut: cut => displayedCuts.push(cut),
          onOpenSavedCorrection: corr => openedCorrections.push(corr),
          onRegisterFlush: handle => { flushHandle = handle },
        }),
      ),
    )

  try {
    assert.equal(jobToExtractionAttempt(job).extractionId, JOB_1)

    await React.act(async () => {
      root.render(renderReview(false))
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    // 1. Bounded flex layout + live onDisplayedCut reported.
    const rootPanel = env.container.querySelector('[data-results-panel]') as HTMLElement | null
    assert.ok(rootPanel)
    assert.match(rootPanel.className, /\bflex\b/)
    assert.match(rootPanel.className, /\bh-full\b/)
    assert.match(rootPanel.className, /\bmin-h-0\b/)
    assert.match(rootPanel.className, /\bflex-col\b/)
    assert.deepEqual(displayedCuts.at(-1), {
      extractionId: JOB_1,
      snapshotVersion: 1,
      feedbackVersion: 0,
      readOnly: false,
      historical: false,
      pinnedCut: false,
    })
    assert.ok(flushHandle?.setLocked)

    // 2. Native export Cancel (returns false) suppresses "Export saved.", while Save (returns true) shows "Export saved.".
    const moreBtn = env.container.querySelector('button[aria-label="More result actions"]') as HTMLButtonElement | null
    assert.ok(moreBtn)
    await React.act(async () => { moreBtn.click() })
    const exportMenuItem = [...env.container.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('Export')) as HTMLElement | undefined
    assert.ok(exportMenuItem)
    await React.act(async () => { exportMenuItem.click() })
    const csvBtn = env.container.querySelector('button[aria-label="CSV file"]') as HTMLButtonElement | null
    assert.ok(csvBtn)
    await React.act(async () => {
      csvBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(env.container.textContent?.includes('Export saved.'), false, 'cancelled save dialog must not claim Export saved.')

    exportAnswer = true
    await React.act(async () => { moreBtn.click() })
    const exportMenuItem2 = [...env.container.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('Export')) as HTMLElement | undefined
    await React.act(async () => { exportMenuItem2!.click() })
    const csvBtn2 = env.container.querySelector('button[aria-label="CSV file"]') as HTMLButtonElement | null
    await React.act(async () => {
      csvBtn2!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(env.container.textContent?.includes('Export saved.'), true)

    // 3. Open row: earlier correction renders as <button> calling onOpenSavedCorrection (never <a href>).
    const valueRow = env.container.querySelector('button[data-review-value="val-1"]') as HTMLButtonElement | null
    assert.ok(valueRow)
    await React.act(async () => { valueRow.click() })
    const corrBtn = [...env.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Open the earlier correction') as HTMLButtonElement | undefined
    assert.ok(corrBtn, 'earlier correction must render as a button in Desktop')
    assert.equal(env.container.querySelector('a[href*="snapshotVersion"]'), null)
    await React.act(async () => { corrBtn.click() })
    assert.deepEqual(openedCorrections, [historicalCorrection])

    // 4. Synchronous setLocked(true) immediately blocks Approve click; locked={true} preserves open edit draft!
    const approveBtn = [...env.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Approve') as HTMLButtonElement | undefined
    assert.ok(approveBtn)
    await React.act(async () => {
      flushHandle!.setLocked(true)
      approveBtn.click()
      await Promise.resolve()
    })
    assert.equal(saveCalls, 0, 'imperative setLocked(true) must block durableSaveCorrection immediately')
    await React.act(async () => { flushHandle!.setLocked(false) })

    const editBtn = [...env.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Edit') as HTMLButtonElement | undefined
    assert.ok(editBtn)
    await React.act(async () => { editBtn.click() })
    const input = env.container.querySelector('input[type="text"], textarea') as HTMLInputElement | HTMLTextAreaElement | null
    assert.ok(input)
    const setVal = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
    await React.act(async () => {
      setVal?.call(input, 'Draft Kept Under Lock')
      input.dispatchEvent(new env.win.Event('input', { bubbles: true }))
    })
    await React.act(async () => { root.render(renderReview(true)) })
    const lockedInput = env.container.querySelector('input[type="text"], textarea') as HTMLInputElement | HTMLTextAreaElement | null
    assert.ok(lockedInput, 'open edit draft must stay mounted while locked={true}')
    assert.equal(lockedInput.value, 'Draft Kept Under Lock')
    assert.equal(lockedInput.closest('fieldset')?.disabled, true, 'locked={true} must disable the enclosing edit fieldset')

    await React.act(async () => { root.render(renderReview(false)) })

    // 5. Save in flight delays navigation; secret_in_message rejects flush and aborts navigation!
    const saveBtn = [...env.container.querySelectorAll('button')].find(b => /Save edit/i.test(b.textContent ?? '')) as HTMLButtonElement | undefined
    assert.ok(saveBtn)
    await React.act(async () => { saveBtn.click() })
    assert.equal(saveCalls, 1)
    assert.equal(flushHandle!.hasPending(), true)

    let navigated = false
    const navAttempt1 = navigateWithFlush(
      () => flushInspectorBeforeExit(cleanSchema, null, null, flushHandle),
      () => { navigated = true },
    ).then(
      () => 'ok',
      (error: Error) => `err:${error.message}`,
    )
    await Promise.resolve()
    assert.equal(navigated, false, 'navigation must wait for in-flight save')

    await React.act(async () => {
      saveGate.reject('secret_in_message')
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.match(await navAttempt1, /err:.*API key/i)
    assert.equal(navigated, false)
    assert.equal(flushHandle!.hasPending(), true)

    // 6. Retry save and succeed -> navigation proceeds!
    saveGate = Promise.withResolvers()
    await React.act(async () => { saveBtn.click() })
    let navigatedAfterSave = false
    const navAttempt2 = navigateWithFlush(
      () => flushInspectorBeforeExit(cleanSchema, null, null, flushHandle),
      () => { navigatedAfterSave = true },
    )
    await Promise.resolve()
    assert.equal(navigatedAfterSave, false)
    await React.act(async () => {
      saveGate.resolve({ id: 'c-ok', revision: 1, feedbackVersion: 1, included: true })
      await navAttempt2
    })
    assert.equal(navigatedAfterSave, true)
    assert.equal(fetchCalls, 0)
  } finally {
    await React.act(async () => { root.unmount() })
    setDefaultDurableApiForbidden(false)
    env.cleanup()
  }
})

test('Desktop saves the selected PDF box from its own Snapshot value and Compare follows it across source revisions', async t => {
  const { q, lib, root, file } = fixture(t)
  const projectId = lib.create('Box review').id
  const source = await lib.importPDF(projectId, file)
  const fields = [titleNode, { id: 'f-note', name: 'note', type: 'string' as const }]
  const schemaId = lib.saveSchema(projectId, { ...definition, schemaNodes: fields }).id
  const recordId = fingerprint(['record', source.id, 'document'])
  const valueId = fingerprint([recordId, titleNode.id])
  const engine = new Engine(q, lib, async (job, pinned) => {
    const check = validator(pinned, q)
    for (const version of [1, 2]) {
      const final = version === 2
      const record: Record<string, string> = { title: 'Alpine Flora', note: 'Second edition' }
      const values = fields.map(node => {
        const path = ['records', 0, node.name]
        const modelValue = record[node.name]
        const top = version * 100 + (node.id === titleNode.id ? 0 : 50)
        const producer = {
          kind: 'box' as const, page: 2, path, text: modelValue, support: 'literal', source: 'pdf',
          boxes_pt: [[10, top, 90, top + 12], [10, top + 15, 60, top + 27]] as [number, number, number, number][],
        }
        const anchorId = evidenceAnchorIdOf(producer)
        const occurrenceIds = producer.boxes_pt.map((_, i) => `${anchorId}_${i}`)
        return {
          id: fingerprint([recordId, node.id]), recordId, fieldId: node.id, node, path, modelValue,
          selectionId: job.inputs.selectionId, schemaRevisionId: schemaId, processing: 'saved', grounding: 'grounded',
          evidence: [{ anchorId, occurrenceIds, producer }], lineage: [],
        }
      })
      const packet = { answers: {}, snapshot: {
        records: [record], recordScopes: { 0: 'document' }, values,
        coverage: { recordScope: 'document', sourceGeneration: pinned.generation, processingComplete: final, incompletePages: [] },
      } }
      check(job, packet)
      q.publish(q.get(job.id), version, packet, final)
    }
    return { finished: Promise.resolve(), control() {} }
  })
  const ws = new Workspace(q, lib, new Connections(q, root), engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))
  const [{ id }] = engine.admit({
    request: randomUUID(), mode: 'single', projectId, sourceIds: [source.id], schemaId,
    target: { ...makeJob().inputs.target, id: randomUUID() },
  })
  await engine.idle()
  const api = createDesktopDurableApi((method, params) => ws.call(method, params))
  const original = await api.readSource(id)
  const first = await api.readValues(id, { snapshotVersion: 1 })
  const latest = await api.readValues(id, {})
  const [{ anchorId, occurrenceIds }] = latest.values[0].evidence
  const selected = { anchorId, occurrenceIds: [occurrenceIds[1]] }
  assert.equal(latest.snapshotVersion, 2)
  const sourceAnchors = structuredClone(original.document.evidence_index.anchors)
  assert.ok(sourceAnchors.length > 0)
  assert.ok(!sourceAnchors.some(anchor => anchor.anchor_id === anchorId))
  const edit = { id, valueId, snapshotVersion: 2, expectedRevision: 0, action: 'EDITED', value: 'Flora' }
  for (const invalid of [
    first.values[0].evidence[0], latest.values[1].evidence[0],
    { anchorId, occurrenceIds: [occurrenceIds[1], `${anchorId}_2`] },
    { anchorId, occurrenceIds: [occurrenceIds[1], occurrenceIds[1]] },
    { anchorId, occurrenceIds: latest.values[1].evidence[0].occurrenceIds },
    { anchorId: 'p2', occurrenceIds: ['p2_0'] },
  ]) {
    await assert.rejects(() => ws.call('durableSaveCorrection', {
      ...edit, evidence: [{ anchorId: invalid.anchorId, occurrenceIds: invalid.occurrenceIds }],
    }), /invalid_request/)
  }
  assert.equal((await api.readHead(id)).feedbackVersion, 0)

  type SelectEvidence = NonNullable<React.ComponentProps<typeof ExtractionCompareView>['onSelectEvidence']>
  const requests: Parameters<SelectEvidence>[] = []
  const env = setupJsdom()
  const { createRoot } = await import('react-dom/client')
  const view = createRoot(env.container)
  try {
    const job = (await ws.call('state', { projectId })).jobs.find(job => job.id === id)
    await React.act(async () => {
      view.render(React.createElement(DurableApiProvider, { api }, React.createElement(Review, {
        job, projectId, parsedDocument: original.document, selection: createSelectionChannel(),
      })))
    })
    const click = async (button: HTMLElement | null | undefined) => {
      assert.ok(button)
      await React.act(async () => { button.click() })
    }
    const button = (text: string) => [...env.container.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
    await click(env.container.querySelector(`button[data-review-value="${valueId}"]`))
    await click(button('Edit'))
    const input = env.container.querySelector('input[type="text"], textarea')
    const picker = env.container.querySelector('details select') as HTMLSelectElement
    assert.ok(input && picker)
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, edit.value)
      input.dispatchEvent(new env.win.Event('input', { bubbles: true }))
      picker.value = JSON.stringify([anchorId, occurrenceIds[1]])
      assert.ok(picker.value)
      picker.dispatchEvent(new env.win.Event('change', { bubbles: true }))
    })
    await click(button('Save edit'))
    await React.act(async () => {
      view.render(React.createElement(DurableApiProvider, { api }, React.createElement(ExtractionCompareView, {
        projectContextId: projectId, sourceDocumentId: source.documentId, sourceDocumentName: source.name,
        extractionSchemaId: job.extractionSchemaId, shownExtractionId: id,
        request: {
          mode: 'runs', basis: 'reviewed', baselineExtractionId: id, targetExtractionId: id,
          baselineCut: { snapshotVersion: 1, feedbackVersion: 0 }, targetCut: { snapshotVersion: 2, feedbackVersion: 1 },
        },
        onSelectEvidence: (...args) => { requests.push(args) },
      })))
    })
    await click(env.container.querySelector('button[aria-label="Highlight title evidence in document"]'))
  } finally {
    await React.act(async () => { view.unmount() })
    env.cleanup()
  }

  const reviewed = (await api.readValues(id, {})).values[0]
  assert.deepEqual(reviewed.correction?.decision.evidence, [selected])
  assert.equal(reviewed.correction?.decision.value, edit.value)
  const [feedback] = await ws.call('durableFeedback', { projectId })
  assert.deepEqual(JSON.parse(feedback.candidate.sourceContext).source.excerpts, [{ ...selected, text: 'Alpine Flora' }])
  const [request] = requests
  assert.equal(request[0], anchorId)
  assert.deepEqual(request[1], selected.occurrenceIds)
  const link = request[2]!
  const model = evidenceLinkForBasis(reviewed, 'model')!
  const exported = await ws.call('export', { id, snapshotVersion: 2, feedbackVersion: 1, format: 'json', filename: 'review.json' })
  assert.equal(JSON.parse(Buffer.from(exported, 'base64').toString('utf8')).records[0].title, edit.value)
  let current = source
  let displayed = original
  let cached: CompareSourceState | null = null
  let reads = 0
  const jumps: Array<{ anchor: ParsedEvidenceAnchor; revision?: string | null }> = []
  const deps: CompareEvidenceDispatchDeps = {
    getCurrentDocumentId: () => current.documentId, getCurrentSourceId: () => current.id,
    getCurrentSource: () => displayed, getInspectedSourceId: () => current.id,
    getJobSourceRevisionId: job => q.get(job).inputs.sourceRevisionId,
    getCachedCompareSource: () => cached, setCompareSource: value => { cached = value },
    onJump: (anchor, _link, revision) => jumps.push({ anchor, revision }),
    readPinnedSource: (job, signal) => { reads++; return api.readSource(job, signal) },
    abortRef: { current: null },
  }
  const jump = () => dispatchCompareEvidence(deps, ...request)
  dispatchCompareEvidence(deps, anchorId, [occurrenceIds[0]], link)
  dispatchCompareEvidence(deps, anchorId, [occurrenceIds[0], 'unknown'], model)
  dispatchCompareEvidence(deps, anchorId, undefined, { ...model, page: 1 })
  dispatchCompareEvidence(deps, anchorId, undefined, { ...model, valueBoxes: [...model.valueBoxes!].reverse() })
  dispatchCompareEvidence(deps, anchorId, undefined, latest.values[1].links[0])
  assert.equal(jumps.length, 0)
  jump()
  assert.equal(reads, 0)
  assert.equal(jumps.length, 1)
  // A reprocess can finish while the same Compare button is still visible.
  current = await lib.reprocess(source.id, false)
  displayed = await api.readSource(current.id)
  jump()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cached?.sourceRevisionId, source.id)
  jump()
  assert.equal(reads, 1)
  assert.equal(jumps.length, 3)
  for (const { anchor, revision } of jumps) {
    assert.equal(revision, source.id)
    assert.equal(anchor.preprocess_id, original.document.preprocessing.preprocess_id)
    assert.deepEqual(anchor.producer_observations.map(o => [o.occurrence_id, o.page_number, o.bbox]),
      [[occurrenceIds[1], 2, { x0: 10, y0: 215, x1: 60, y1: 227 }]])
  }
  dispatchCompareEvidence(deps, anchorId, undefined, model, { extractionId: id, currentSource: false })
  assert.deepEqual(jumps.at(-1)?.anchor.producer_observations.map(o => o.occurrence_id), occurrenceIds)
  assert.deepEqual(original.document.evidence_index.anchors, sourceAnchors)

  const earlier = first.values[0].evidence[0]
  const pinned = { anchorId: earlier.anchorId, occurrenceIds: [earlier.occurrenceIds[1]] }
  await ws.call('durableSaveCorrection', { ...edit, snapshotVersion: 1, expectedRevision: 1, evidence: [pinned] })
  const saved = await api.readValues(id, { snapshotVersion: 1, feedbackVersion: 2 })
  assert.deepEqual(saved.values[0].correction?.decision.evidence, [pinned])
  const carried = (await api.readValues(id, { snapshotVersion: 2, feedbackVersion: 2 })).values[0]
  assert.deepEqual(carried.links, latest.values[0].links)
  assert.deepEqual(evidenceLinkForBasis(carried, 'model'), model)
  const restored = evidenceLinkForBasis(carried, 'reviewed')
  assert.deepEqual(restored, evidenceLinkForBasis(saved.values[0], 'reviewed'))
  const before = jumps.length
  dispatchCompareEvidence(deps, earlier.anchorId, undefined, restored!, { extractionId: id, currentSource: false })
  assert.equal(jumps.length, before + 1)
  assert.equal(jumps.at(-1)?.revision, source.id)
  assert.deepEqual(jumps.at(-1)?.anchor.producer_observations.map(o => [o.occurrence_id, o.page_number, o.bbox]),
    [[earlier.occurrenceIds[1], 2, { x0: 10, y0: 115, x1: 60, y1: 127 }]])
  const carriedExport = await ws.call('export', { id, snapshotVersion: 2, feedbackVersion: 2, format: 'json', filename: 'review.json' })
  assert.equal(JSON.parse(Buffer.from(carriedExport, 'base64').toString('utf8')).records[0].title, edit.value)
})

test('DocumentHistory, ValueHistory, and ExtractionCompareView run end-to-end over desktopDurableApi with native saveExport and zero fetch', async () => {
  const env = setupJsdom()
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('unexpected_fetch')
  }) as typeof fetch
  setDefaultDurableApiForbidden(true)

  const savedExports: Array<{ format: string; filename?: string; data: string }> = []
  const page1 = makeDurablePage([makeDurableValue({ modelValue: 'Bronze Pin', schemaRevisionId: SCHEMA_REV_1 })], {
    extractionId: JOB_1,
    schemaRevisionId: SCHEMA_REV_1,
  })
  const page2 = makeDurablePage([makeDurableValue({ modelValue: 'Silver Pin', schemaRevisionId: SCHEMA_REV_2 })], {
    extractionId: JOB_2,
    schemaRevisionId: SCHEMA_REV_2,
  })
  const docHistoryPayload: DocumentHistoryPayload = {
    truncated: false,
    extractions: [
      {
        extractionId: JOB_2,
        createdAt: '2026-12-10T10:00:00Z',
        status: 'COMPLETED',
        strategy: 'CATALOG',
        sourceRevisionNumber: 1,
        currentSource: true,
        batchExtractionId: null,
        schemaRevisions: [{ schemaRevisionId: SCHEMA_REV_2, revisionNumber: 2 }],
        pendingSchemaRevision: null,
        finalizations: [],
      },
      {
        extractionId: JOB_1,
        createdAt: '2026-12-09T10:00:00Z',
        status: 'COMPLETED',
        strategy: 'CATALOG',
        sourceRevisionNumber: 1,
        currentSource: true,
        batchExtractionId: null,
        schemaRevisions: [{ schemaRevisionId: SCHEMA_REV_1, revisionNumber: 1 }],
        pendingSchemaRevision: null,
        finalizations: [],
      },
    ],
  }
  const valueHistoryPayload: ValueHistoryPayload = {
    readings: [
      {
        extractionId: JOB_2,
        createdAt: '2026-12-10T10:00:00Z',
        status: 'COMPLETED',
        snapshotVersion: 1,
        processing: 'saved',
        node: titleNode,
        modelValue: 'Silver Pin',
        decision: null,
        decisionIncompatible: false,
        disagreement: null,
        schemaRevision: { schemaRevisionId: SCHEMA_REV_2, revisionNumber: 2 },
      },
    ],
    unmatched: 0,
    untraceableRevisions: 0,
    truncated: false,
  }
  const revSummaries: SchemaRevisionSummary[] = [
    { schemaRevisionId: SCHEMA_REV_2, extractionSchemaId: SCHEMA_ID, revisionNumber: 2, origin: 'researcher-edit', createdAt: '2026-12-10T10:00:00Z', stabilisedAt: null, recordScope: 'records', summary: 'Updated note' },
    { schemaRevisionId: SCHEMA_REV_1, extractionSchemaId: SCHEMA_ID, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-12-09T10:00:00Z', stabilisedAt: null, recordScope: 'records', summary: 'Initial' },
  ]
  const rev1: SchemaRevision = {
    schemaRevisionId: SCHEMA_REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-09T10:00:00Z',
    stabilisedAt: null,
    recordDescription: 'Item',
    recordScope: 'records',
    schemaNodes: [titleNode],
  }
  const rev2: SchemaRevision = {
    ...rev1,
    schemaRevisionId: SCHEMA_REV_2,
    revisionNumber: 2,
    createdAt: '2026-12-10T10:00:00Z',
    schemaNodes: [{ ...titleNode, description: 'Include material' }],
  }

  const api = createDesktopDurableApi(async <T,>(method: string, params: object = {}): Promise<T> => {
    const rec = params as Record<string, unknown>
    if (method === 'documentHistory') return docHistoryPayload as T
    if (method === 'valueHistory') return valueHistoryPayload as T
    if (method === 'durableHistory') return { selections: [], snapshots: [{ id: 's1', version: 1, valueCount: 1 }], finalizations: [] } as T
    if (method === 'durablePage') return (rec.id === JOB_1 ? page1 : page2) as T
    if (method === 'listSchemaRevisions') return revSummaries as T
    if (method === 'getSchemaRevision') return (rec.schemaRevisionId === SCHEMA_REV_1 ? rev1 : rev2) as T
    if (method === 'saveExport') {
      savedExports.push(rec as { format: string; filename?: string; data: string })
      return true as T
    }
    throw new Error(`unexpected method ${method}`)
  })

  const { createRoot } = await import('react-dom/client')
  const root = createRoot(env.container)
  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          DurableApiProvider,
          { api },
          React.createElement(DocumentHistory, {
            projectContextId: PROJECT_ID,
            sourceDocumentId: DOC_ID,
            visible: true,
            refreshKey: 'r1',
            shown: { extractionId: JOB_2, cut: null },
            currentSchemaRevision: { schemaRevisionId: SCHEMA_REV_2, revisionNumber: 2 },
            onOpen: () => {},
          }),
          React.createElement(ValueHistory, {
            projectContextId: PROJECT_ID,
            sourceDocumentId: DOC_ID,
            extractionId: JOB_2,
            valueId: 'val-1',
            name: 'title',
            visible: true,
            refreshKey: 'r1',
            shownExtractionId: JOB_2,
            onOpen: () => {},
            onBack: () => {},
          }),
          React.createElement(ExtractionCompareView, {
            projectContextId: PROJECT_ID,
            sourceDocumentId: DOC_ID,
            sourceDocumentName: 'catalog.pdf',
            extractionSchemaId: SCHEMA_ID,
            shownExtractionId: JOB_2,
          }),
        ),
      )
      await new Promise(resolve => setTimeout(resolve, 30))
    })

    assert.ok(env.container.textContent?.includes('This document'))
    assert.ok(env.container.textContent?.includes('History of title'))
    assert.ok(env.container.textContent?.includes('Silver'))

    // Export comparison via native Rust saveExport IPC (base64 CSV, zero browser downloadBlob).
    const exportCompareBtn = env.container.querySelector('button[aria-label="Export comparison"]') as HTMLButtonElement | null
    assert.ok(exportCompareBtn)
    await React.act(async () => { exportCompareBtn.click() })
    const csvExportBtn = env.container.querySelector('button[aria-label="CSV file"]') as HTMLButtonElement | null
    assert.ok(csvExportBtn)
    await React.act(async () => {
      csvExportBtn.click()
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    assert.equal(savedExports.length, 1)
    assert.equal(savedExports[0]!.format, 'csv')
    assert.match(savedExports[0]!.filename ?? '', /compare-runs\.csv$/)
    const decodedCsv = Buffer.from(savedExports[0]!.data, 'base64').toString('utf8')
    assert.ok(decodedCsv.includes('Bronze Pin'))
    assert.ok(decodedCsv.includes('Silver Pin'))
    assert.equal(fetchCalls, 0)
  } finally {
    await React.act(async () => { root.unmount() })
    setDefaultDurableApiForbidden(false)
    env.cleanup()
  }
})

test('P2 Round 1 regressions (#3, #5, #14, #15, #16): pendingSelection resume guard, historical source isolation, model target picker, Compare Markdown race, and live cut reset', async () => {
  // #3: Staged pendingSelection disables Desktop Resume and session.ts explains selection_pending clearly.
  assert.equal(isResumeBlockedByPendingSelection(null), false)
  assert.equal(isResumeBlockedByPendingSelection({ pendingSelection: null }), false)
  assert.equal(isResumeBlockedByPendingSelection({ pendingSelection: { id: SEL_1 } }), true)
  assert.match(explain('selection_pending'), /Apply or discard staged input changes/i)

  // #14: readExtractionModels exposes saved Desktop connections & saveSelection forwards full pinned target + advanced method options.
  const conn1 = {
    id: 'conn-1',
    provider: 'codex-cli' as const,
    model: 'gpt-6.3-astra',
    baseUrl: 'codex://local',
    credential: 'none' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  const conn2 = {
    id: 'conn-2',
    provider: 'openai' as const,
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  const workspace = {
    connections: [conn1, conn2],
    roles: { extract: conn1, chat: null, schema: null },
    effectiveRoles: { extract: 'conn-1', chat: 'conn-1', schema: 'conn-1' },
    sessionMissing: ['conn-2'],
    codexRuntime: { state: 'ready' as const },
  }
  const listing = buildDesktopExtractionModelListing(workspace as never)
  assert.ok(listing)
  const conn1Key = encodeDesktopTargetDescriptorKey(conn1)
  const conn2Key = encodeDesktopTargetDescriptorKey(conn2)
  assert.equal(listing.defaults.fields, conn1Key)
  assert.equal(listing.models.find(m => m.key === conn1Key)?.serving, true)
  assert.equal(listing.models.find(m => m.key === conn2Key)?.serving, false)

  const saveCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const api = createDesktopDurableApi(
    async <T,>(method: string, params: object = {}): Promise<T> => {
      saveCalls.push({ method, params: params as Record<string, unknown> })
      return { selectionId: SEL_1, controlVersion: 5 } as T
    },
    { getWorkspace: () => ({ ...workspace, sessionMissing: [] }) as never },
  )
  const listedViaApi = await api.readExtractionModels()
  assert.equal(listedViaApi?.models.length, 2)
  assert.equal(listedViaApi?.models.find(m => m.key === conn2Key)?.serving, true)

  const advancedMethod = { models: null, settings: { unified: { overlap: 300, input_tokens: 16000 } } }
  await api.saveSelection(JOB_1, {
    expectedVersion: 4,
    schemaRevisionId: SCHEMA_REV_1,
    method: advancedMethod,
    targetId: 'conn-2',
    startPage: 2,
    catalogConcurrency: 3,
  })
  assert.deepEqual(saveCalls.at(-1)?.params, {
    id: JOB_1,
    expectedVersion: 4,
    schemaRevisionId: SCHEMA_REV_1,
    method: advancedMethod,
    target: conn2,
    startPage: 2,
    catalogConcurrency: 3,
  })
  await assert.rejects(
    () => api.saveSelection(JOB_1, {
      expectedVersion: 5,
      schemaRevisionId: SCHEMA_REV_1,
      method: advancedMethod,
      targetId: 'deleted-conn',
    }),
    /connection changed/i,
  )

  // #5: Viewing a historical extraction from an older source revision NEVER exposes the newer revision's ParsedDocument/Markdown.
  const currentDoc = makeParsedDocument()
  const historicalDoc = {
    ...currentDoc,
    evidence_index: {
      anchors: [
        {
          ...currentDoc.evidence_index.anchors[0]!,
          anchor_id: 'hist-anchor',
        },
      ],
    },
  } as ParsedDocument
  const whileLoadingHistorical = resolveViewerSource({
    view: 'results',
    currentSourceId: 'src-rev-2',
    displayedPdfId: 'src-rev-1',
    shownJobId: JOB_1,
    baseSource: { id: 'src-rev-2', source: { document: currentDoc, markdown: 'Current R2 Markdown' } },
    pinnedSource: null,
    compareSource: null,
  })
  assert.equal(whileLoadingHistorical.pdfId, 'src-rev-1')
  assert.equal(whileLoadingHistorical.parsedDocument, null, 'must never show R2 ParsedDocument on an R1 extraction')
  assert.equal(whileLoadingHistorical.markdown, null, 'must never show R2 Markdown on an R1 extraction')

  const afterHistoricalLoaded = resolveViewerSource({
    view: 'results',
    currentSourceId: 'src-rev-2',
    displayedPdfId: 'src-rev-1',
    shownJobId: JOB_1,
    baseSource: { id: 'src-rev-2', source: { document: currentDoc, markdown: 'Current R2 Markdown' } },
    pinnedSource: { extractionId: JOB_1, source: { document: historicalDoc, markdown: 'Historical R1 Markdown' } },
    compareSource: null,
  })
  assert.equal(afterHistoricalLoaded.pdfId, 'src-rev-1')
  assert.equal(afterHistoricalLoaded.parsedDocument, historicalDoc)
  assert.equal(afterHistoricalLoaded.markdown, 'Historical R1 Markdown')
  assert.ok(afterHistoricalLoaded.historicalBanner)
  for (const view of ['chat', 'history', 'schema'] as const) {
    const inspected = resolveViewerSource({
      view, currentSourceId: 'src-rev-2', displayedPdfId: 'src-rev-1', shownJobId: JOB_1,
      baseSource: { id: 'src-rev-2', source: { document: currentDoc, markdown: 'Current R2 Markdown' } },
      pinnedSource: { extractionId: JOB_1, source: { document: historicalDoc, markdown: 'Historical R1 Markdown' } },
      compareSource: null,
    })
    assert.deepEqual(inspected, afterHistoricalLoaded)
  }

  // #15: Compare switches Markdown + PDF to the historical source revision AND aborts an in-flight historical fetch before taking the current-source fast path.
  let activeCompareSource: { extractionId: string; sourceRevisionId: string | null; source: { document: ParsedDocument; markdown: string } } | null = null
  const jumps: string[] = []
  const abortRef: { current: AbortController | null } = { current: null }
  let slowHistoricalGate = Promise.withResolvers<{ document: ParsedDocument; markdown: string } | null>()
  let abortedSignals = 0

  const deps = {
    getCurrentSource: () => ({ document: currentDoc, markdown: 'Current R2 Markdown' }),
    getInspectedSourceId: () => 'src-rev-2',
    getCurrentSourceId: () => 'src-rev-2',
    getJobSourceRevisionId: (id: string) => (id === JOB_1 ? 'src-rev-1' : 'src-rev-2'),
    getCachedCompareSource: () => activeCompareSource,
    setCompareSource: (next: typeof activeCompareSource) => { activeCompareSource = next },
    onJump: (anchor: { anchor_id: string }) => { jumps.push(anchor.anchor_id) },
    readPinnedSource: async (_id: string, signal: AbortSignal) => {
      signal.addEventListener('abort', () => { abortedSignals += 1 })
      return slowHistoricalGate.promise
    },
    abortRef,
  }

  // Click 1: start slow historical Compare fetch.
  dispatchCompareEvidence(deps, 'hist-anchor', undefined, undefined, { extractionId: JOB_1, currentSource: false })
  assert.equal(jumps.length, 0)
  // Click 2: immediately click current-source Compare anchor -> must abort slow fetch BEFORE fast path!
  dispatchCompareEvidence(deps, 'bundled-anchor', undefined, undefined, { extractionId: JOB_2, currentSource: true })
  assert.equal(abortedSignals, 1, 'in-flight historical fetch must abort before synchronous current-source fast path')
  assert.deepEqual(jumps, ['bundled-anchor'])
  assert.equal(activeCompareSource, null)

  // Resolving the aborted historical promise late MUST NOT override the current-source jump!
  slowHistoricalGate.resolve({ document: historicalDoc, markdown: 'Historical R1 Markdown' })
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(jumps, ['bundled-anchor'])
  assert.equal(activeCompareSource, null)

  // Now perform a clean historical Compare click and confirm viewer switches to historical R1 Markdown & PDF!
  slowHistoricalGate = Promise.withResolvers()
  dispatchCompareEvidence(deps, 'hist-anchor', undefined, undefined, { extractionId: JOB_1, currentSource: false })
  slowHistoricalGate.resolve({ document: historicalDoc, markdown: 'Historical R1 Markdown' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(jumps, ['bundled-anchor', 'hist-anchor'])
  assert.equal(activeCompareSource?.sourceRevisionId, 'src-rev-1')
  const compareViewer = resolveViewerSource({
    view: 'compare',
    currentSourceId: 'src-rev-2',
    displayedPdfId: 'src-rev-2',
    shownJobId: JOB_2,
    baseSource: { id: 'src-rev-2', source: { document: currentDoc, markdown: 'Current R2 Markdown' } },
    pinnedSource: null,
    compareSource: activeCompareSource,
  })
  assert.equal(compareViewer.pdfId, 'src-rev-1')
  assert.equal(compareViewer.markdown, 'Historical R1 Markdown')
  assert.equal(compareViewer.parsedDocument, historicalDoc)
  assert.ok(compareViewer.historicalBanner)

  // #16: resolveShownCut returns null once Results switches back to live (historical: false), even if initialCut was set or run is read-only.
  const initialCut = { snapshotVersion: 1, feedbackVersion: 2 }
  assert.deepEqual(resolveShownCut(null, initialCut), initialCut, 'uses initialCut while loading')
  assert.deepEqual(
    resolveShownCut({ extractionId: JOB_1, snapshotVersion: 1, feedbackVersion: 2, readOnly: true, historical: true }, initialCut),
    initialCut,
  )
  assert.equal(
    resolveShownCut({ extractionId: JOB_1, snapshotVersion: 1, feedbackVersion: 3, readOnly: false, historical: false }, initialCut),
    null,
    'live cut after Show the latest results clears stale finalized cut',
  )
  assert.equal(
    resolveShownCut({ extractionId: JOB_1, snapshotVersion: 1, feedbackVersion: 3, readOnly: true, historical: false }, initialCut),
    null,
    'older read-only run returning to its own latest snapshot also clears stale finalized cut',
  )
})

test('Compare opened from an earlier reading can show either source despite shared anchor IDs and late loads', async () => {
  const earlier = { document: makeParsedDocument(), markdown: 'Earlier reading' }
  const later = { document: makeParsedDocument(), markdown: 'Current reading' }
  const load = Promise.withResolvers<typeof earlier>()
  let override: CompareSourceState | null = null
  const viewer = () => resolveViewerSource({
    view: 'compare', currentSourceId: 'R2', displayedPdfId: 'R1', shownJobId: JOB_1,
    baseSource: { id: 'R2', source: later },
    pinnedSource: { extractionId: JOB_1, source: earlier },
    compareSource: override,
  })
  const jumps: Array<string | null | undefined> = []
  const deps: CompareEvidenceDispatchDeps = {
    getCurrentSource: () => later,
    getCurrentSourceId: () => 'R2',
    getInspectedSourceId: () => 'R1',
    getJobSourceRevisionId: id => id === JOB_1 ? 'R1' : 'R2',
    getCachedCompareSource: () => override,
    setCompareSource: next => { override = next },
    onJump: (_anchor, _link, revision) => jumps.push(revision),
    readPinnedSource: () => load.promise,
    abortRef: { current: null },
  }
  const click = (id: string) => dispatchCompareEvidence(deps, 'bundled-anchor', undefined, undefined, {
    extractionId: id, currentSource: id === JOB_2,
  })
  assert.equal(viewer().pdfId, 'R1')
  click(JOB_1)
  click(JOB_2)
  load.resolve(earlier)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(jumps, ['R2'])
  assert.equal(viewer().pdfId, 'R2')
  assert.equal(viewer().markdown, later.markdown)
  assert.equal(viewer().parsedDocument, later.document)
  assert.equal(viewer().historicalBanner, null)
  click(JOB_1)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(jumps, ['R2', 'R1'])
  assert.equal(viewer().pdfId, 'R1')
  assert.equal(viewer().markdown, earlier.markdown)
  assert.equal(viewer().parsedDocument, earlier.document)
  assert.ok(viewer().historicalBanner)
  click(JOB_2)
  assert.equal(viewer().pdfId, 'R2')
})

test('P2 Round 2 regressions (#6, #7, #15, #18): undefined currentSource safety, document-switch Compare isolation, History job preservation, and target token limits', async () => {
  const currentDoc = makeParsedDocument()
  const historicalDoc = {
    ...currentDoc,
    evidence_index: {
      anchors: [
        {
          ...currentDoc.evidence_index.anchors[0]!,
          // Same anchor_id 'bundled-anchor' as currentDoc, simulating reused OCR segment ID!
          anchor_id: 'bundled-anchor',
        },
      ],
    },
  } as ParsedDocument

  // #6: When currentSource is undefined on an intermediate snapshot whose job belongs to an older revision,
  // dispatchCompareEvidence MUST NOT take the current-document fast path even if anchor_id exists in currentDoc.
  let activeCompareSource: { documentId?: string; extractionId: string; sourceRevisionId: string | null; source: { document: ParsedDocument; markdown: string } } | null = null
  let currentDocId = 'doc-A'
  const jumps: Array<{ anchorId: string; sourceRevisionId: string | null | undefined }> = []
  const abortRef: { current: AbortController | null } = { current: null }
  let pinnedCalls = 0
  let docAGate = Promise.withResolvers<{ document: ParsedDocument; markdown: string } | null>()

  const deps = {
    getCurrentDocumentId: () => currentDocId,
    getCurrentSource: () => ({ document: currentDoc, markdown: 'Current R2 Markdown' }),
    getInspectedSourceId: () => 'src-rev-2',
    getCurrentSourceId: () => 'src-rev-2',
    getJobSourceRevisionId: (id: string) => (id === JOB_1 ? 'src-rev-1' : 'src-rev-2'),
    getCachedCompareSource: () => activeCompareSource,
    setCompareSource: (next: typeof activeCompareSource) => { activeCompareSource = next },
    onJump: (anchor: { anchor_id: string }, _link: unknown, sourceRevisionId?: string | null) => {
      jumps.push({ anchorId: anchor.anchor_id, sourceRevisionId })
    },
    readPinnedSource: async (_id: string) => {
      pinnedCalls += 1
      return docAGate.promise
    },
    abortRef,
  }

  dispatchCompareEvidence(deps, 'bundled-anchor', undefined, undefined, { extractionId: JOB_1 })
  assert.equal(pinnedCalls, 1, 'intermediate snapshot with undefined currentSource on historical revision must load pinned source')
  assert.equal(jumps.length, 0, 'must not jump synchronously to currentDoc')
  docAGate.resolve({ document: historicalDoc, markdown: 'Historical R1 Markdown' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(jumps, [{ anchorId: 'bundled-anchor', sourceRevisionId: 'src-rev-1' }])
  assert.equal(activeCompareSource?.documentId, 'doc-A')
  assert.equal(activeCompareSource?.sourceRevisionId, 'src-rev-1')

  // #7: Switching from doc-A to doc-B while Compare remains active ignores late doc-A fetch AND drops doc-A source.
  docAGate = Promise.withResolvers()
  activeCompareSource = null
  dispatchCompareEvidence(deps, 'bundled-anchor', undefined, undefined, { extractionId: JOB_1, currentSource: false })
  // User switches document tab to doc-B before doc-A's historical source finishes loading.
  currentDocId = 'doc-B'
  docAGate.resolve({ document: historicalDoc, markdown: 'Doc A Markdown' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(activeCompareSource, null, 'late doc-A Compare fetch must not populate doc-B compareSource')
  assert.equal(jumps.length, 1, 'late doc-A Compare fetch must not trigger jump on doc-B')

  // #15: History of this extraction preserves older extraction jobId and keeps view === 'history'.
  const histView = resolveViewSelection('history', { latestJobId: JOB_2, targetJobId: JOB_1 })
  assert.deepEqual(histView, { panel: 'history', jobId: JOB_1 })
  assert.equal(resolveInspectorView(histView.panel, histView.jobId ?? ''), 'history')
  assert.equal(resolveInspectorView(undefined, JOB_1), 'results')
  assert.equal(resolveInspectorView('chat', JOB_1), 'chat')
  assert.equal(resolveInspectorView('compare', JOB_1), 'compare')

  // #18: desktopDurableApi.getTargetLimits exposes exact per-connection token limits.
  const compatConn = {
    id: 'conn-compat',
    provider: 'openai-compatible' as const,
    model: 'llama-3',
    baseUrl: 'http://localhost:11434/v1',
    credential: 'none' as const,
    contextTokens: 32_768,
    maxTokens: 8_192,
  }
  const openaiConn = {
    id: 'conn-openai',
    provider: 'openai' as const,
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128_000,
    maxTokens: 8_192,
  }
  const limitsApi = createDesktopDurableApi(async <T,>(): Promise<T> => null as T, {
    getWorkspace: () => ({
      connections: [compatConn, openaiConn],
      roles: { extract: compatConn, chat: null, schema: null },
      effectiveRoles: { extract: 'conn-compat', chat: 'conn-compat', schema: 'conn-compat' },
      sessionMissing: [],
      codexRuntime: null,
    }) as never,
  })
  assert.deepEqual(limitsApi.getTargetLimits?.('conn-compat'), { contextTokens: 32_768, maxTokens: 8_192 })
  assert.deepEqual(limitsApi.getTargetLimits?.('conn-openai'), { contextTokens: 128_000, maxTokens: 8_192 })
  assert.deepEqual(limitsApi.getTargetLimits?.(null), { contextTokens: 32_768, maxTokens: 8_192 })
})
