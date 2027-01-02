// @vitest-environment jsdom
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Profiler, StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DocumentWorkspace, { type DocumentWorkspaceProps } from './App'
import { subscribeToAuthenticationRequired } from './auth/authenticatedFetch.ts'
import parsedDocument from './assets/parsed_document.v2.json'
import type { SchemaNode } from 'extraction/schema'
import type { ExtractionAttempt } from '../shared/extraction.contract'
import * as paneScrolling from './scrollWithinPane'
import type { ParsedDocument } from 'extraction/parsed-document'
import { notifySchemaMutation } from './schemaRevisions'
import { createTemplateExit, TemplateExit } from './projectContexts/templateExitGuard'
/** The chat's composer: its own hint, or the way past the step whose card carries it. */
const chatInput = () => screen.getByRole('textbox', { name: /^(Describe a change to the results or the template…|Describe a change to the template…|Something else\? Say what to do instead…|Or describe a change to the template…)$/ })

// The run action is "Run extraction" until the document has an Extraction, then "Re-run extraction".
const RUN_EXTRACTION = /^(Run|Re-run) extraction$/
/** The rail, whose views open from the chat's context lines and lead back to the chat. */
const railScope = () => within(screen.getByRole('complementary', { name: 'Chat, template and results' }))
/** Opens a rail view as the researcher does: back to the chat, then its context line (History: its button). */
function openRailView(view: 'Template' | 'Results' | 'History') {
  const rail = railScope()
  const back = rail.queryByRole('button', { name: 'Back to chat' })
  if (back) fireEvent.click(back)
  fireEvent.click(view === 'History' ? rail.getByRole('button', { name: 'History' })
    : rail.getByRole('button', { name: new RegExp(`^Open ${view.toLowerCase()}:`) }))
}
/** Before the first template the chat asks Article or Catalog, then offers Generate template. */
function generateFirstTemplate(scope: 'Article' | 'Catalog' = 'Article') {
  fireEvent.click(screen.getByRole('button', { name: scope === 'Article' ? 'One record per document' : 'Many records per document' }))
  fireEvent.click(screen.getByRole('button', { name: 'Generate template' }))
}
/** The rail view shown: its header's title. */
const shownRailView = () => railScope().getAllByRole('heading', { level: 2 })[0]!.textContent

HTMLElement.prototype.scrollIntoView = vi.fn()

const {
  destroyLoadingTask,
  getDocument,
  ResponseException,
  scrollPageIntoView,
  updateScale,
} = vi.hoisted(() => {
  class ResponseException extends Error {
    readonly status: number

    constructor(message: string, status: number) {
      super(message)
      this.status = status
    }
  }
  const destroyLoadingTask = vi.fn()
  return {
    destroyLoadingTask,
    getDocument: vi.fn(() => ({
      promise: Promise.resolve({ numPages: 3 }),
      destroy: destroyLoadingTask,
    })),
    ResponseException,
    scrollPageIntoView: vi.fn(),
    updateScale: vi.fn(),
  }
})

// Every start refreshes the account's model choice and submits the PDF reader.
const saved = vi.hoisted(() => ({
  state: {
    status: 'ready',
    config: {
      connections: [{
        id: '51000000-0000-4000-8009-0000000000c1', name: 'Lab', provider: 'vllm',
        baseUrl: 'https://example.invalid/v1', hasKey: false,
      }],
      routes: {
        schemaSuggestion: { connectionId: '51000000-0000-4000-8009-0000000000c1', modelId: 'template-model' },
        interaction: { connectionId: '51000000-0000-4000-8009-0000000000c1', modelId: 'assistant-model' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
  } as import('./savedMethod').SavedMethodState,
  refresh: vi.fn(),
}))
const savedRefresh = async () => (saved.state.status === 'ready' ? saved.state : null)
saved.refresh.mockImplementation(savedRefresh)
vi.mock('./savedMethod', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./savedMethod')>()),
  useSavedMethod: () => saved,
}))
// Every toast the workspace asks for, in order: one completion must be asked for once (a toast replaced at once is still
// announced). The wrapper keeps showToast's identity, so the workspace's hooks see the same callback.
const shownToasts = vi.hoisted(() => [] as string[])
vi.mock('./useToast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useToast')>()
  const { useCallback } = await import('react')
  return {
    ...actual,
    useToast: () => {
      const host = actual.useToast()
      const { showToast } = host
      const recorded = useCallback<typeof showToast>((message, options) => {
        shownToasts.push(message)
        showToast(message, options)
      }, [showToast])
      return { ...host, showToast: recorded }
    },
  }
})
vi.mock('pdfjs-dist/build/pdf.worker.mjs?url', () => ({ default: 'pdf.worker.mjs' }))
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument,
  ResponseException,
  AnnotationEditorType: { HIGHLIGHT: 9 },
  AnnotationMode: { ENABLE: 2 },
}))
// Nothing emits `annotationeditoruimanager`, so the workspace holds no pdf.js
// editors — exactly the state a reopened Source Document's annotations start in.
vi.mock('pdfjs-dist/web/pdf_viewer.mjs', () => ({
  EventBus: class {
    private listeners = new Map<string, Set<(event: unknown) => void>>()

    on(name: string, listener: (event: unknown) => void) {
      const listeners = this.listeners.get(name) ?? new Set()
      listeners.add(listener)
      this.listeners.set(name, listeners)
    }

    off(name: string, listener: (event: unknown) => void) {
      this.listeners.get(name)?.delete(listener)
    }

    dispatch(name: string, event: unknown) {
      this.listeners.get(name)?.forEach((listener) => listener(event))
    }
  },
  PDFViewer: class {
    private pagesReady = false
    private scaleValue: string | null = null
    private scale = 1
    private eventBus: {
      dispatch: (name: string, event: unknown) => void
    }

    firstPagePromise: Promise<void> | null = null

    constructor({
      eventBus,
    }: {
      eventBus: { dispatch: (name: string, event: unknown) => void }
    }) {
      this.eventBus = eventBus
    }

    // As pdf.js: moving to a page announces it.
    set currentPageNumber(pageNumber: number) {
      this.eventBus.dispatch('pagechanging', { pageNumber })
    }

    get currentScale() {
      return this.scale
    }

    set currentScale(value: number) {
      this.scale = Math.min(25, Math.max(0.1, value))
      this.scaleValue = String(this.scale)
      this.eventBus.dispatch('scalechanging', { scale: this.scale })
    }

    setDocument(pdfDocument: unknown) {
      if (!pdfDocument) return
      this.firstPagePromise = Promise.resolve().then(() => {
        this.pagesReady = true
      })
    }

    get currentScaleValue() {
      return this.scaleValue
    }

    set currentScaleValue(value: string | null) {
      if (!this.pagesReady) {
        console.error('scrollPageIntoView: "1" is not a valid pageNumber parameter.')
      }
      this.scaleValue = value
      const scale = Number(value)
      if (Number.isFinite(scale)) this.currentScale = scale
    }

    increaseScale() {
      this.currentScale = this.scale * 2
    }

    decreaseScale() {
      this.currentScale = this.scale / 2
    }

    updateScale(options: { scaleFactor: number; drawingDelay?: number }) {
      updateScale(options)
      const { scaleFactor } = options
      this.currentScale = this.scale * scaleFactor
    }

    scrollPageIntoView = scrollPageIntoView
  },
}))
/** Answers `PATCH /api/extraction-schemas/<id>`: the rename a first generated schema gets (§5). */
function renamedSchema(url: string, init: RequestInit) {
  const { name } = JSON.parse(String(init.body)) as { name: string }
  return Response.json({
    extractionSchema: { extractionSchemaId: url.split('/').at(-1), name, createdAt: '2026-08-09T10:00:00.000Z' },
  })
}

const reopened: DocumentWorkspaceProps = {
  onOpenExtraction: vi.fn(),
  // The real tab-strip slot (DocumentTabBar.tsx) that the workspace's PDF
  // controls portal into; document.body stands in since these tests render
  // DocumentWorkspace without its AppFrame shell.
  tabBarSlot: document.body,
  projectContextId: '51000000-0000-4000-8000-000000000001',
  pdfUrl:
    '/api/project-contexts/51000000-0000-4000-8000-000000000001/source-representations/51000000-0000-4000-8002-000000000001/pdf',
  filename: 'Beretning.pdf',
  sourceRepresentationId: '51000000-0000-4000-8002-000000000001',
  sourceRepresentationCurrent: true,
  markdownUrl:
    '/api/project-contexts/51000000-0000-4000-8000-000000000001/source-representations/51000000-0000-4000-8002-000000000001/markdown',
  parsedDocumentUrl:
    '/api/project-contexts/51000000-0000-4000-8000-000000000001/source-representations/51000000-0000-4000-8002-000000000001/source',
  extractionSchema: {
    extractionSchemaId: '51000000-0000-4000-8005-000000000001',
    name: 'Places',
    schemaRevisionId: '51000000-0000-4000-8005-000000000002',
    revisionNumber: 1,
    recordDescription: 'One place record.',
    recordScope: 'document',
    schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
    sourceCoverage: null,
  },
  persistedExtraction: {
    extractionId: '51000000-0000-4000-8006-000000000001',
    sourceDocumentId: '51000000-0000-4000-8001-000000000001',
    sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000001',
    schemaRevisionId: '51000000-0000-4000-8005-000000000002',
    createdAt: '2026-07-31T12:03:00.000Z',
    strategy: 'ARTICLE',
    requestedModels: null,
    requestedSettings: { article: REFERENCE_ARTICLE },
    executionStatus: 'COMPLETED',
    finalizedReview: null,
    batchExtractionId: null,
    sourceRepresentation: {
      revisionNumber: 1,
      resources: {
        sourcePdfUrl:
          '/api/project-contexts/51000000-0000-4000-8000-000000000001/source-representations/51000000-0000-4000-8002-000000000001/pdf',
        markdownUrl:
          '/api/project-contexts/51000000-0000-4000-8000-000000000001/source-representations/51000000-0000-4000-8002-000000000001/markdown',
        parsedDocumentUrl:
          '/api/project-contexts/51000000-0000-4000-8000-000000000001/source-representations/51000000-0000-4000-8002-000000000001/source',
      },
    },
    extractionSchema: {
      extractionSchemaId: '51000000-0000-4000-8005-000000000001',
      revisionNumber: 1,
      recordDescription: 'One place record.',
      recordScope: 'document',
      schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
    },
  },
}

afterEach(() => {
  cleanup()
  shownToasts.length = 0
  document.querySelector('base')?.remove()
  vi.unstubAllGlobals()
  getDocument.mockClear()
  destroyLoadingTask.mockClear()
  scrollPageIntoView.mockClear()
  updateScale.mockClear()
  saved.refresh.mockReset()
  saved.refresh.mockImplementation(savedRefresh)
})

type RevisionWrite = {
  expectedRevisionNumber: number
  recordDescription: string
  schemaNodes: SchemaNode[]
  recordScope?: 'document' | 'records'
}

/** The id the stubbed server gives revision `revisionNumber` of the reopened Extraction Schema. */
const appendedRevisionId = (revisionNumber: number) =>
  `51000000-0000-4000-8005-0000000001${String(revisionNumber).padStart(2, '0')}`

/**
 * Answers a Schema Revision append the way Studio does: the next revision, with the record scope the write names, else
 * its head's (`headScope`; the reopened schema is an Article). Each write body is kept.
 */
function appendRevision(
  init: RequestInit | undefined,
  writes: RevisionWrite[] = [],
  headScope = reopened.extractionSchema!.recordScope,
) {
  const request = JSON.parse(String(init?.body)) as RevisionWrite
  writes.push(request)
  const named = [...writes].reverse().find((write) => write.recordScope)?.recordScope
  return Response.json({
    revision: {
      schemaRevisionId: appendedRevisionId(request.expectedRevisionNumber + 1),
      extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
      revisionNumber: request.expectedRevisionNumber + 1,
      origin: 'researcher-edit',
      createdAt: '2026-08-12T00:00:00.000Z',
      recordDescription: request.recordDescription,
      recordScope: named ?? headScope,
      schemaNodes: request.schemaNodes,
    },
  }, { status: 201 })
}

/** Answers the durable results reader (`/api/extractions/{id}/durable…`) with one saved value at `cut`, in `status`, at
 *  `controlVersion`. */
function durableRead(url: string, status: ExtractionAttempt['executionStatus'] = 'COMPLETED',
  cut: { snapshotVersion: number; feedbackVersion: number } = { snapshotVersion: 1, feedbackVersion: 0 }, controlVersion = 1): Response | null {
  if (/^\/api\/extractions\/[^/?]+\/durable\/source$/.test(url)) return Response.json({ document: parsedDocument, markdown: '# Beretning' })
  const match = /^\/api\/extractions\/([^/?]+)\/durable(\/values)?(?:\?(.*))?$/.exec(url)
  if (!match) return null
  const [, extractionId, values, query] = match
  const asked = new URLSearchParams(query ?? '')
  const snapshotVersion = Number(asked.get('snapshotVersion') ?? cut.snapshotVersion)
  const feedbackVersion = Number(asked.get('feedbackVersion') ?? cut.feedbackVersion)
  const value = { id: 'place', recordId: 'record', fieldId: 'place', path: ['records', 0, 'place'],
    selectionId: '51000000-0000-4000-8009-000000000001', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
    node: { id: 'place', name: 'place', type: 'string' }, modelValue: 'Elmbrooke', evidence: [], links: [],
    grounding: 'ungrounded', processing: 'saved', lineage: [], correction: null, historicalCorrection: null }
  if (values) return Response.json({ extractionId, snapshotVersion, feedbackVersion, status, finalization: null,
    reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 }, values: [value], total: 1, next: null, coverage: {} })
  return Response.json({ protocol: 1, projectId: reopened.projectContextId, extractionId, status, controlVersion, pendingResume: false,
    selection: { id: value.selectionId, ordinal: 1 }, pendingSelection: null, source: {}, sourceRevisionId: reopened.sourceRepresentationId,
    snapshotVersion: cut.snapshotVersion, feedbackVersion: cut.feedbackVersion, counts: { saved: 1, inFlight: 0, pending: 0 }, failure: null,
    records: null, reading: [] })
}

/** A RUNNING attempt the stubbed server acknowledges for the reopened document's current revision. */
function runningAttempt(extractionId: string) {
  return {
    extractionId,
    sourceDocumentId: '51000000-0000-4000-8001-000000000001',
    sourceRepresentationRevisionId: reopened.sourceRepresentationId,
    schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
    strategy: 'ARTICLE', requestedModels: null, requestedSettings: { article: REFERENCE_ARTICLE }, executionStatus: 'RUNNING',
    finalizedReview: null, batchExtractionId: null, createdAt: '2026-08-10T00:00:00.000Z',
  }
}

/** Renders the reopened workspace, with any props overridden, and waits for indexing to settle. */
async function renderReopened(overrides: Partial<DocumentWorkspaceProps> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request) =>
      Promise.resolve(
        durableRead(String(input)) ?? (String(input).endsWith('/source')
          ? Response.json(parsedDocument)
          : new Response('# Beretning')),
      ),
    ),
  )
  const mounted = render(<DocumentWorkspace {...reopened} {...overrides} />)
  await waitFor(() =>
    expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
  )
  return mounted
}

describe('reopened Source Document workspace', () => {
  describe('the project\'s workflow, led by the chat', () => {
    const here = '51000000-0000-4000-8001-000000000001'
    const others = ['51000000-0000-4000-8001-000000000002', '51000000-0000-4000-8001-000000000003', '51000000-0000-4000-8001-000000000004']
    const documents = [here, ...others].map((id, index) => ({ id, name: index === 0 ? 'Beretning.pdf' : `Letter ${index}.pdf` }))
    const summary = (overrides: Partial<NonNullable<DocumentWorkspaceProps['project']>['summary']> = {}) => ({
      phase: 'pilot' as const, extractionCount: 0, extractedSourceDocumentCount: 0, reviewedSourceDocumentCount: 0, staleSourceDocumentCount: 0,
      pendingExtractionSourceDocumentCount: 4, currentSchemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      schemaStabilised: false, currentSchemaRevisionReviewed: false, lastActivityAt: '2026-11-01T00:00:00.000Z', runningBatch: null, ...overrides })
    const member = (sourceDocumentId: string, reviewed = false) => ({ extractionId: sourceDocumentId.replace('-8001-', '-8006-'), sourceDocumentId,
      sourceRepresentationRevisionId: sourceDocumentId.replace('-8001-', '-8002-'), executionStatus: 'COMPLETED', completed: true, reviewable: true, missingCount: 0,
      currentReview: reviewed ? { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-11-01T00:00:00.000Z', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId } : null })
    const batch = (members: ReturnType<typeof member>[], trial = false) => ({ batchExtractionId: '51000000-0000-4000-8007-000000000001',
      projectContextId: reopened.projectContextId, schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      extractionSchemaId: reopened.extractionSchema!.extractionSchemaId, extractionSchemaName: 'Places', schemaRevisionNumber: 1,
      strategy: 'ARTICLE', executionStatus: 'COMPLETED', createdAt: '2026-11-01T00:00:00.000Z', trial, members })
    /** A reviewed member as the project's read of each document's latest and newest reviewed Extraction has it. */
    const reviewedMember = (sourceDocumentId: string) => ({ sourceDocumentId, extractionId: member(sourceDocumentId).extractionId,
      schemaRevisionId: reopened.extractionSchema!.schemaRevisionId, sourceRepresentationRevisionId: member(sourceDocumentId).sourceRepresentationRevisionId,
      batchExtractionId: batch([]).batchExtractionId, createdAt: '2026-11-01T00:00:00.000Z', completed: true, review: { snapshotVersion: 1, feedbackVersion: 0 } })
    /** The project's read of each document's latest Extractions, as the server answers it for these rounds alone. */
    const projectRead = (batches: ReturnType<typeof batch>[]) => {
      const members = batches.flatMap((round) => round.members)
      const reviewed = members.filter((each) => each.currentReview).map((each) => reviewedMember(each.sourceDocumentId))
      return { latestExtractions: reviewed, reviewedExtractions: reviewed, newestExtractionIds: members.map((each) => each.extractionId) }
    }
    /** The workspace in its project, with the project's Batch Extractions and every batch it opens recorded. */
    async function renderInProject(projectSummary: ReturnType<typeof summary>, batches: ReturnType<typeof batch>[], overrides: Partial<DocumentWorkspaceProps> = {}, replay = false) {
      const opened: Array<Record<string, unknown>> = []
      const stopped: string[] = []
      vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const working = batches.flatMap(round => round.members).find(item =>
          item.executionStatus === 'RUNNING' && url.startsWith(`/api/extractions/${item.extractionId}/durable`))
        if (working && url.endsWith('/control') && init?.method === 'POST') {
          if (JSON.parse(String(init.body)).action === 'stop') stopped.push(working.extractionId)
          return Promise.resolve(Response.json({ controlVersion: 2, status: 'STOPPED', pendingResume: false }))
        }
        if (working) return Promise.resolve(durableRead(url, 'RUNNING')!)
        if (url === '/api/batch-extractions' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { sourceDocumentIds: string[] }
          opened.push(body)
          if (replay) return Promise.resolve(Response.json({ batchExtraction: batch(body.sourceDocumentIds.map(id => member(id))), disposition: 'replayed' }))
          return Promise.resolve(Response.json({ batchExtraction: batch(body.sourceDocumentIds.map((id) => ({ ...member(id), completed: false, executionStatus: 'QUEUED' }))), disposition: 'created' }, { status: 201 }))
        }
        if (url.startsWith('/api/batch-extractions?')) return Promise.resolve(Response.json({ batchExtractions: batches, ...projectRead(batches) }))
        // Every chat message here asks to run the extraction.
        if (url.endsWith('/edit_schema')) return Promise.resolve(Response.json({ status: 'requested', action: 'extract' }))
        return Promise.resolve(durableRead(url) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
      }))
      const onNavigate = vi.fn(), refresh = vi.fn()
      render(<DocumentWorkspace {...reopened} persistedExtraction={null} sourceDocumentId={here} onNavigate={onNavigate}
        project={{ summary: projectSummary, documents, roundId: null, refresh }} {...overrides} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      return { opened, onNavigate, refresh, stopped }
    }

    it.each(['other batch', 'standalone'])('keeps the Back link out of Stop after opening a different result (%s)', async kind => {
      const active = (suffix: string, doc: string) => {
        const queued = { ...member(doc), executionStatus: 'RUNNING', completed: false, reviewable: false }
        const visible = { ...member(here), extractionId: `51000000-0000-4000-8006-0000000000${suffix}` }
        return { ...batch([visible, queued], true), executionStatus: 'RUNNING',
          batchExtractionId: `51000000-0000-4000-8007-0000000000${suffix}` }
      }
      const origin = active('11', others[0]!)
      const selected = active('22', others[1]!)
      const lead = active('33', others[2]!)
      const attempt = { ...reopened.persistedExtraction!,
        extractionId: kind === 'standalone' ? member(here).extractionId : selected.members[0]!.extractionId,
        batchExtractionId: kind === 'standalone' ? null : selected.batchExtractionId }
      const running = summary({ runningBatch: { memberCount: 2, completedMemberCount: 1, batchExtractionId: lead.batchExtractionId } })
      const { stopped } = await renderInProject(running, [origin, selected, lead], {
        project: { summary: running, documents, roundId: origin.batchExtractionId, refresh: vi.fn() },
        routeExtractionId: attempt.extractionId, persistedExtraction: attempt,
      })
      // A standalone result follows the project as if opened from its own link.
      const expected = kind === 'standalone' ? lead : selected
      const step = await screen.findByRole('region', { name: 'Batch extraction' })
      fireEvent.click(await within(step).findByRole('button', { name: 'Stop batch extraction' }))
      await waitFor(() => expect(stopped).toEqual([expected.members[1]!.extractionId]))
    })

    it('waits for the saved PDF destinations before offering a pilot, including from the template builder', async () => {
      const ready = saved.state
      saved.state = { status: 'loading' }
      try {
        const { opened } = await renderInProject(summary(), [], { fromSchemaBuilder: true })
        const step = await screen.findByRole('region', { name: 'Try template on a few documents' })
        expect(within(step).getByRole('button', { name: 'Try on 3 documents' })).toBeDisabled()
        expect(opened).toHaveLength(0)
        expect(saved.refresh).not.toHaveBeenCalled()
      } finally {
        saved.state = ready
      }
    })

    it('pilots the template on the ticked documents from the chat, then opens the first to review', async () => {
      const { opened, onNavigate, refresh } = await renderInProject(summary(), [], { fromSchemaBuilder: true })
      // Built toward a pilot: no run of this document alone.
      expect(screen.queryByRole('button', { name: RUN_EXTRACTION })).not.toBeInTheDocument()
      const step = await screen.findByRole('region', { name: 'Try template on a few documents' })
      expect(screen.getByText(/Field values: .+ · Reasoning: /)).toBeVisible()
      expect(within(step).getAllByRole('checkbox', { checked: true }).map((box) => box.closest('label')!.textContent)).toEqual(['Beretning.pdf', 'Letter 1.pdf', 'Letter 2.pdf'])
      fireEvent.click(within(step).getByRole('checkbox', { name: 'Letter 2.pdf' }))
      fireEvent.click(within(step).getByRole('button', { name: 'Try on 2 documents' }))
      await waitFor(() => expect(onNavigate).toHaveBeenCalledOnce())
      expect(opened).toEqual([expect.objectContaining({ sourceDocumentIds: [here, others[0]], strategy: 'ARTICLE',
        schemaRevisionId: reopened.extractionSchema!.schemaRevisionId })])
      expect(onNavigate).toHaveBeenCalledWith({ kind: 'document', projectContextId: reopened.projectContextId, sourceDocumentId: here,
        extractionId: member(here).extractionId, fromBatchExtractionId: '51000000-0000-4000-8007-000000000001' })
      expect(refresh).toHaveBeenCalled()
    })

    it('opens the saved batch on a chat replay so its original readings and Run again remain visible', async () => {
      const { opened, onNavigate } = await renderInProject(summary(), [], { fromSchemaBuilder: true }, true)
      const step = await screen.findByRole('region', { name: 'Try template on a few documents' })
      fireEvent.click(within(step).getByRole('button', { name: 'Try on 3 documents' }))
      await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({
        kind: 'project', projectContextId: reopened.projectContextId, tab: 'extractions', batchExtractionId: batch([]).batchExtractionId,
      }))
      expect(opened).toHaveLength(1)
      expect(opened[0]).not.toHaveProperty('force')
    })

    it('runs the documents ticked when a chat message asks to extract, as a pilot before the approval', async () => {
      const { opened, onNavigate } = await renderInProject(summary(), [])
      const input = chatInput()
      fireEvent.change(input, { target: { value: 'Generate the results for the other letters' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      const step = await screen.findByRole('region', { name: 'Extract' })
      expect(within(step).getByRole('button', { name: /^Only this document/ })).toBeEnabled()
      fireEvent.click(within(step).getByRole('checkbox', { name: 'Beretning.pdf' }))
      fireEvent.click(within(step).getByRole('button', { name: /^Documents in this project · 2 documents/ }))
      await waitFor(() => expect(opened).toHaveLength(1))
      expect(opened[0]).toMatchObject({ sourceDocumentIds: [others[0], others[1]] })
      await waitFor(() => expect(onNavigate).toHaveBeenCalledWith(expect.objectContaining({ sourceDocumentId: others[0] })))
      expect(screen.queryByRole('region', { name: 'Extract' })).not.toBeInTheDocument()
    })

    it('points a finished project to the project page, where its results are exported (ADR 0041)', async () => {
      const done = summary({ phase: 'review', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 0,
        extractedSourceDocumentCount: 3, reviewedSourceDocumentCount: 3 })
      const { onNavigate } = await renderInProject(done, [batch([member(here, true), member(others[0]!, true), member(others[1]!, true)])])
      const step = await screen.findByRole('region', { name: 'Batch extraction' })
      expect(step).toHaveTextContent('Export the results, or add more documents, on the project page.')
      fireEvent.click(within(step).getByRole('button', { name: 'Open project page' }))
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: 'project', projectContextId: reopened.projectContextId, tab: 'sources' })
    })

    it('leads a pilot round\'s review to its next document, then asks for the approval in a dialog', async () => {
      const round = batch([member(here, true), member(others[0]!), member(others[1]!)], true)
      const { onNavigate } = await renderInProject(summary({ extractedSourceDocumentCount: 3, reviewedSourceDocumentCount: 1 }), [round],
        { project: undefined })
      expect(screen.queryByRole('region', { name: 'Review the trial results' })).not.toBeInTheDocument()
      cleanup()
      const rendered = await renderInProject(summary({ extractedSourceDocumentCount: 3, reviewedSourceDocumentCount: 1 }), [round])
      const step = await screen.findByRole('region', { name: 'Review the trial results' })
      expect(step).toHaveTextContent('1 of 3 documents reviewed')
      fireEvent.click(within(step).getByRole('button', { name: 'Next document · Letter 1.pdf' }))
      expect(rendered.onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: 'document', projectContextId: reopened.projectContextId,
        sourceDocumentId: others[0], extractionId: member(others[0]!).extractionId, fromBatchExtractionId: round.batchExtractionId })
      expect(onNavigate).not.toHaveBeenCalled()
      cleanup()
      await renderInProject(summary({ phase: 'approve', currentSchemaRevisionReviewed: true }), [batch([member(here, true), member(others[0]!, true)])])
      fireEvent.click(within(await screen.findByRole('region', { name: 'Approve template' })).getByRole('button', { name: 'Yes' }))
      expect(await screen.findByText('Approve the template for Batch Extraction?')).toBeInTheDocument()
    })
  })



  it.each(['ready', 'loading'] as const)('sends the current page only while the PDF is %s', async (pdfStatus) => {
    const posts: Array<Record<string, unknown>> = []
    if (pdfStatus === 'loading') getDocument.mockReturnValueOnce({ promise: new Promise<{ numPages: number }>(() => {}), destroy: destroyLoadingTask })
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const durable = durableRead(url)
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.endsWith('/api/extractions') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        posts.push(body)
        return Promise.resolve(Response.json({
          ...runningAttempt(String(body.id)),
          executionStatus: 'FAILED' }, { status: 201 }))
      }
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    if (pdfStatus === 'ready') {
      fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
      expect(screen.getByRole('textbox', { name: 'Current page' })).toHaveValue('2')
    }
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await waitFor(() => expect(posts).toHaveLength(1))
    if (pdfStatus === 'ready') expect(posts[0]).toMatchObject({ startPage: 2 })
    else expect(posts[0]).not.toHaveProperty('startPage')
  })

  it.each(['chat', 'schema'] as const)('a run opens Results from the %s view after re-reading the saved method and hands the admitted Extraction to its controls', async (panel) => {
    const extractionResponse = Promise.withResolvers<Response>()
    const order: string[] = []
    saved.refresh.mockImplementation(async () => { order.push('refresh'); return saved.state.status === 'ready' ? saved.state : null })
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      const durable = durableRead(url, 'RUNNING')
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.endsWith('/api/extractions')) { order.push('post'); return extractionResponse.promise }
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    // Run is the screen's positive; Stop is red (decision 02).
    expect(screen.getByRole('button', { name: RUN_EXTRACTION }).className).toMatch(/(^|\s)bg-green(\s|$)/)
    // While Run can start, Results' empty state points at it.
    openRailView('Results')
    expect(screen.getByText('The chat offers Run extraction as its next step.')).toBeVisible()
    // Run is the chat's step, in view under every rail view.
    if (panel === 'chat') fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    else openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await waitFor(() => expect(order).toEqual(['refresh', 'post']))
    expect(shownRailView()).toBe('Results')
    extractionResponse.resolve(Response.json({ ...runningAttempt('51000000-0000-4000-8006-000000000031') }, { status: 201 }))
    expect(await screen.findByRole('button', { name: 'Pause extraction' })).toBeEnabled()
    expect(shownRailView()).toBe('Results')
    expect(screen.getByRole('button', { name: 'Collapse panel' })).toBeVisible()
    // An admitted Extraction is paused or stopped where it was run; Pause is not the screen's positive.
    expect(screen.getByRole('button', { name: 'Pause extraction' }).className).not.toMatch(/(^|\s)bg-green(\s|$)/)
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
  })

  // Starting opens Results, so completion names its saved values. A run restored on Schema announces completion there.
  it.each([
    ['started here', 'Extraction complete — saved values are ready to review.'],
    ['re-run here', 'Extraction complete — saved values are ready to review.'],
    ['restored while running', '✓ Extraction complete — review it in the Results tab'],
  ] as const)('a run %s that completes while monitored ends in one completion toast', async (origin, message) => {
    // A run started here carries the identity the page made for it.
    let extractionId = '51000000-0000-4000-8006-000000000042'
    const completed = () => ({ ...runningAttempt(extractionId), executionStatus: 'COMPLETED' })
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const durable = durableRead(url)
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.endsWith('/api/extractions')) {
        extractionId = (JSON.parse(String(init?.body)) as { id: string }).id
        return Promise.resolve(Response.json(runningAttempt(extractionId), { status: 201 }))
      }
      if (url.endsWith(`/api/extractions/${extractionId}`)) return Promise.resolve(Response.json({ extraction: completed() }))
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened}
      persistedExtraction={{ 'started here': null, 're-run here': reopened.persistedExtraction,
        'restored while running': { ...reopened.persistedExtraction!, ...runningAttempt(extractionId) } as DocumentWorkspaceProps['persistedExtraction'] }[origin]} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    if (origin !== 'restored while running') {
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      expect(await screen.findByRole('button', { name: 'Pause extraction' })).toBeEnabled()
    }
    expect(await screen.findByText(message, undefined, { timeout: 4_000 })).toBeVisible()
    // One toast: hydrating a reopened completed Extraction says nothing.
    expect(shownToasts.filter(shown => shown.includes('complete —'))).toEqual([message])
    expect(screen.queryByRole('dialog', { name: 'Extraction finished' })).not.toBeInTheDocument()
    if (origin === 'restored while running') {
      expect(screen.queryByRole('button', { name: 'Review now' })).not.toBeInTheDocument()
      return
    }
    expect(screen.queryByRole('button', { name: 'Review now' })).not.toBeInTheDocument()
    expect(shownRailView()).toBe('Results')
  })

  // Review now opens the Results tab even when the researcher collapsed the rail during the run: it opens the rail too.
  it.each(['the rail collapses', 'Latest reviewed is inspected', 'latest Results stays open'] as const)('keeps monitoring after the Results reader reports running and %s', async (inspection) => {
    let extractionId = ''
    let status: ExtractionAttempt['executionStatus'] = 'RUNNING'
    const reads: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const durable = durableRead(url, status)
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.endsWith('/api/extractions') && init?.method === 'POST') {
        extractionId = (JSON.parse(String(init.body)) as { id: string }).id
        return Promise.resolve(Response.json(runningAttempt(extractionId), { status: 201 }))
      }
      if (url === `/api/extractions/${extractionId}`) {
        reads.push(extractionId)
        return Promise.resolve(Response.json({ extraction: { ...runningAttempt(extractionId), executionStatus: status } }))
      }
      return Promise.resolve(new Response('pdf'))
    }))
    const reviewed = { ...reopened.persistedExtraction!, finalizedReview: { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-10-05T00:00:00.000Z' } }
    const view = render(<DocumentWorkspace {...reopened} persistedExtraction={null} latestReviewedExtraction={reviewed} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await screen.findByRole('button', { name: 'Pause extraction' })
    openRailView('Results')
    expect(await screen.findByText('Elmbrooke')).toBeVisible()
    if (inspection === 'the rail collapses') fireEvent.click(screen.getByTitle('Collapse panel'))
    else if (inspection === 'Latest reviewed is inspected') {
      // History opens the reviewed Extraction by its address; the running one stays the document's latest.
      view.rerender(<DocumentWorkspace {...reopened} persistedExtraction={reviewed} newestExtraction={{ ...reopened.persistedExtraction!, extractionId, executionStatus: 'RUNNING' as const }} latestReviewedExtraction={reviewed} />)
      expect(await screen.findByRole('button', { name: 'Open latest' })).toBeVisible()
      expect(await screen.findByText('Elmbrooke')).toBeVisible()
    }
    status = 'COMPLETED'
    if (inspection === 'latest Results stays open') {
      expect(await screen.findByText('Extraction complete — saved values are ready to review.', undefined, { timeout: 4_000 })).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Review now' })).not.toBeInTheDocument()
    } else {
      const reviewNow=await screen.findByRole('button', { name: 'Review now' }, { timeout: 4_000 })
      expect(reviewNow).toBeVisible()
      fireEvent.click(reviewNow)
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Open latest' })).not.toBeInTheDocument())
      // The workspace's reader of the latest saw it complete; the Extraction itself is never polled.
      expect(reads).toEqual([])
    }
    expect(shownToasts.filter(message => message.includes('complete —'))).toHaveLength(1)
    // Each completed run stops at Results ready until the researcher goes on.
    fireEvent.click(within(await screen.findByRole('region', { name: 'Results ready' })).getByRole('button', { name: /Continue/ }))
    expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
  }, 6_000)

  it.each(['COMPLETED', 'PAUSED'] as const)('keeps a different template’s %s extraction out of the selected template’s results', async (status) => {
    const newest = { ...reopened.persistedExtraction!, executionStatus: status,
      extractionSchema: { ...reopened.persistedExtraction!.extractionSchema, extractionSchemaId: '51000000-0000-4000-8005-000000000022' } }
    const onOpenExtraction = vi.fn()
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      return Promise.resolve(durableRead(url, status) ??
        (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
    }))
    render(<DocumentWorkspace {...reopened} onOpenExtraction={onOpenExtraction} persistedExtraction={null} newestExtraction={newest} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    if (status === 'PAUSED') {
      fireEvent.click(await screen.findByRole('button', { name: 'Open other extraction' }))
      expect(onOpenExtraction).toHaveBeenCalledWith(newest.extractionId)
      expect(screen.queryByRole('button', { name: 'Resume extraction' })).not.toBeInTheDocument()
    } else {
      expect(screen.getByRole('button', { name: 'Run extraction' })).toBeEnabled()
    }
    openRailView('Results')
    expect(screen.queryByText('Elmbrooke')).not.toBeInTheDocument()
  })

  it('opens the newest extraction of this template from history while a different one is paused', async () => {
    const latestA = '51000000-0000-4000-8006-000000000075'
    const latestB = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const,
      extractionId: '51000000-0000-4000-8006-000000000076',
      extractionSchema: { ...reopened.persistedExtraction!.extractionSchema, extractionSchemaId: '51000000-0000-4000-8005-000000000022' } }
    const onOpenExtraction = vi.fn()
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      return Promise.resolve(durableRead(url, url.includes(latestB.extractionId) ? 'PAUSED' : 'COMPLETED') ??
        (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
    }))
    render(<DocumentWorkspace {...reopened} onOpenExtraction={onOpenExtraction}
      newestExtraction={latestB} newestTemplateExtractionId={latestA} />)
    openRailView('Results')
    fireEvent.click(await screen.findByRole('button', { name: 'Open latest' }))
    expect(onOpenExtraction).toHaveBeenLastCalledWith(latestA)
    fireEvent.click(await screen.findByRole('button', { name: 'Open other extraction' }))
    expect(onOpenExtraction).toHaveBeenLastCalledWith(latestB.extractionId)
  })

  it.each(['PAUSED', 'FAILED', 'PAUSING', 'STOPPING'] as const)('disables Run while latest is %s and Latest reviewed is inspected', async (status) => {
    const latest = { ...reopened.persistedExtraction!, executionStatus: status }
    const reviewed = { ...reopened.persistedExtraction!, extractionId: '51000000-0000-4000-8006-000000000074',
      finalizedReview: { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-10-05T00:00:00.000Z' } }
    const posts: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/extractions' && init?.method === 'POST') posts.push(JSON.parse(String(init.body)))
      return Promise.resolve(durableRead(url, url.includes(latest.extractionId) ? status : 'COMPLETED') ??
        (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
    }))
    const onOpenExtraction = vi.fn()
    render(<DocumentWorkspace {...reopened} persistedExtraction={{ ...reviewed, executionStatus: 'COMPLETED' }} newestExtraction={latest}
      latestReviewedExtraction={reviewed} onOpenExtraction={onOpenExtraction} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    expect(await screen.findByRole('button', { name: 'Open latest' })).toBeVisible()
    // Opening the newer extraction is explicit. No controls point to it while another one is displayed.
    expect(screen.queryByRole('button', { name: /Resume extraction|Retry extraction|Stop extraction/ })).not.toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: RUN_EXTRACTION }).every(button => button.hasAttribute('disabled'))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Open other extraction' }))
    expect(onOpenExtraction).toHaveBeenCalledWith(latest.extractionId)
    expect(posts).toEqual([])
  })

  it.each(['PAUSING', 'STOPPING'] as const)('locks the Record Scope and offers no Boundaries while latest is %s', async (status) => {
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      return Promise.resolve(durableRead(url, status) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
    }))
    render(<DocumentWorkspace {...reopened} extractionSchema={{ ...reopened.extractionSchema!, recordScope: 'records' }}
      persistedExtraction={{ ...reopened.persistedExtraction!, executionStatus: status }} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Record scope')).toBeDisabled()
    expect(screen.queryByLabelText('Boundaries')).not.toBeInTheDocument()
  })

  it('pauses the displayed extraction by ID even when a newer one is paused on the same document', async () => {
    const newest = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const }
    const older = { ...newest, extractionId: '51000000-0000-4000-8006-000000000075', executionStatus: 'RUNNING' as const }
    const commands: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/durable/control') && init?.method === 'POST') {
        commands.push({ url, ...JSON.parse(String(init.body)) })
        return Promise.resolve(Response.json({ controlVersion: 4, status: 'PAUSING', pendingResume: false }))
      }
      const shown = url.includes(older.extractionId)
      return Promise.resolve(durableRead(url, shown ? commands.length ? 'PAUSING' : 'RUNNING' : 'PAUSED', undefined, shown ? 3 + commands.length : 1)
        ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={older} newestExtraction={newest} />)
    const pause = await screen.findByRole('button', { name: 'Pause extraction' })
    expect(screen.queryByRole('button', { name: 'Resume extraction' })).not.toBeInTheDocument()
    fireEvent.click(pause)
    await waitFor(() => expect(commands).toEqual([expect.objectContaining({
      url: `/api/extractions/${older.extractionId}/durable/control`, expectedVersion: 3, action: 'pause',
    })]))
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Extraction' })).getByRole('status')).toHaveTextContent('Pausing…'))
  })

  it('pauses the latest Extraction from the chat\'s step and offers Resume once its calls are saved', async () => {
    const latest = { ...reopened.persistedExtraction!, executionStatus: 'RUNNING' as const }
    let status: ExtractionAttempt['executionStatus'] = 'RUNNING'
    const commands: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/durable/control') && init?.method === 'POST') {
        commands.push(JSON.parse(String(init.body)))
        status = 'PAUSING'
        return Promise.resolve(Response.json({ controlVersion: 2, status, pendingResume: false }))
      }
      if (url === `/api/extractions/${latest.extractionId}`) return Promise.resolve(Response.json({ extraction: { ...latest, executionStatus: status } }))
      // Each command moves the control version.
      return Promise.resolve(durableRead(url, status, undefined, 1 + commands.length) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={latest} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Pause extraction' }))
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Extraction' })).getByRole('status')).toHaveTextContent('Pausing…'))
    expect(commands).toEqual([expect.objectContaining({ expectedVersion: 1, action: 'pause' })])
    status = 'PAUSED'
    expect(await screen.findByRole('button', { name: 'Resume extraction' }, { timeout: 4_000 })).toBeEnabled()
    expect(screen.queryByRole('button', { name: RUN_EXTRACTION })).not.toBeInTheDocument()
  }, 6_000)

  it('protects unsaved field text on every exit, including a failed reopen in the same project', async () => {
    const exit = createTemplateExit()
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) =>
      durableRead(String(input)) ?? (String(input).endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))))
    render(<TemplateExit.Provider value={exit}><DocumentWorkspace {...reopened} /></TemplateExit.Provider>)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    fireEvent.click(await screen.findByRole('button', { name: '+ Add field' }))
    const field = screen.getByPlaceholderText('field_name')
    fireEvent.change(field, { target: { value: 'Notes for editing' } })
    act(() => { expect(exit.canLeave()).toBe(false) })
    const warning = screen.getByRole('dialog', { name: 'Template changes' })
    fireEvent.click(within(warning).getByRole('button', { name: 'Return to editor' }))
    expect(field).toHaveValue('Notes for editing')
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(exit.canLeave()).toBe(true)
  })

  it.each(['already adopted', 'adopted before Stop'])('keeps Resume for inputs %s without a new publication', async when => {
    const latest = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const,
      schemaRevisionId: '51000000-0000-4000-8005-000000000001' }
    let adopted = when === 'already adopted'
    const commands: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/durable/control') && init?.method === 'POST') commands.push(JSON.parse(String(init.body)).action)
      if (url === `/api/extractions/${latest.extractionId}`) return Response.json({ extraction: latest })
      const response = durableRead(url, 'PAUSED')
      if (response && url.endsWith('/durable')) {
        const state = await response.json()
        return Response.json({ ...state, selection: { ...state.selection,
          schemaRevisionId: adopted ? reopened.extractionSchema!.schemaRevisionId : latest.schemaRevisionId } })
      }
      return response ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={latest} />)
    const resume = await screen.findByRole('button', { name: 'Resume extraction' })
    if (!adopted) {
      const restart = screen.getByRole('button', { name: /Run again with the current template/ })
      await waitFor(() => expect(restart).toBeEnabled())
      adopted = true
      fireEvent.click(restart)
      expect(await screen.findByText(/The active inputs changed/)).toBeVisible()
    }
    await waitFor(() => expect(screen.queryByRole('button', { name: /Run again with the current template/ })).toBeNull())
    expect(resume).toBeEnabled()
    expect(commands).toEqual([])
  })

  it('disables both restart and resume while changed inputs still need a decision', async () => {
    const latest = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const,
      schemaRevisionId: '51000000-0000-4000-8005-000000000001' }
    const posts: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') posts.push(url)
      if (url === `/api/extractions/${latest.extractionId}`) return Response.json({ extraction: latest })
      const response = durableRead(url, 'PAUSED')
      if (response && url.endsWith('/durable')) {
        const state = await response.json()
        return Response.json({ ...state, pendingSelection: { ...state.selection, id: 'staged' } })
      }
      return response ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={latest} />)
    const restart = await screen.findByRole('button', { name: /Run again with the current template/ })
    await waitFor(() => expect(restart).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Resume extraction' })).toBeDisabled()
    fireEvent.click(restart)
    expect(posts).toEqual([])
  })

  it('sends one atomic restart with the paused identity and control version', async () => {
    const latest = { ...reopened.persistedExtraction!, schemaRevisionId: '51000000-0000-4000-8005-000000000001' }
    let status: ExtractionAttempt['executionStatus'] = 'PAUSED'
    const order: string[] = []
    const starts: { id: string; schemaRevisionId: string; restart?: unknown }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/durable/control') && init?.method === 'POST') {
        order.push(JSON.parse(String(init.body)).action)
        status = 'STOPPED'
        return Response.json({ controlVersion: 2, status, pendingResume: false })
      }
      if (url === '/api/extractions' && init?.method === 'POST') {
        order.push('start')
        status = 'STOPPED'
        const body = JSON.parse(String(init.body))
        starts.push(body)
        return Response.json(runningAttempt(body.id), { status: 201 })
      }
      if (url === `/api/extractions/${latest.extractionId}`) return Response.json({ extraction: { ...latest, executionStatus: status } })
      if (starts[0] && url === `/api/extractions/${starts[0].id}`) return Response.json({ extraction: runningAttempt(starts[0].id) })
      return durableRead(url, starts[0] && url.includes(starts[0].id) ? 'RUNNING' : status, undefined, status === 'STOPPED' ? 2 : 1)
        ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={{ ...latest, executionStatus: 'PAUSED' }} />)
    const restart = await screen.findByRole('button', { name: /Run again with the current template/ })
    await waitFor(() => expect(restart).toBeEnabled())
    expect(screen.getByText(/Sending new requests may incur additional charges/)).toBeVisible()
    fireEvent.click(restart)
    await waitFor(() => expect(order).toEqual(['start']))
    expect(starts[0]?.restart).toEqual({ extractionId: latest.extractionId, expectedVersion: 1 })
    expect(starts[0]?.schemaRevisionId).toBe(reopened.extractionSchema!.schemaRevisionId)
    expect(starts[0]?.id).not.toBe(latest.extractionId)
  })

  it('requires a new confirmation when another tab has resumed and paused again on the same inputs', async () => {
    const latest = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const,
      schemaRevisionId: '51000000-0000-4000-8005-000000000001' }
    let version = 1
    const posts: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') posts.push(url)
      if (url === `/api/extractions/${latest.extractionId}`) return Response.json({ extraction: latest })
      return durableRead(url, 'PAUSED', undefined, version)
        ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={latest} />)
    const restart = await screen.findByRole('button', { name: /Run again with the current template/ })
    await waitFor(() => expect(restart).toBeEnabled())
    version = 3
    fireEvent.click(restart)
    expect(await screen.findByText(/The extraction changed. Review it before restarting/)).toBeVisible()
    expect(posts).toEqual([])
    await waitFor(() => expect(restart).toBeEnabled())
  })

  it.each(['model change', 'other cut', 'local cut', 'new edit'])('cancels the Stop before a restart on a %s', async reason => {
    const latest = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const,
      schemaRevisionId: '51000000-0000-4000-8005-000000000001' }
    const commands: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if ((url === '/api/extractions' || url.endsWith('/durable/control')) && init?.method === 'POST') {
        commands.push(JSON.parse(String(init.body)))
        return Promise.resolve(Response.json({ controlVersion: 2, status: 'STOPPED', pendingResume: false }))
      }
      if (url === `/api/extractions/${latest.extractionId}`) return Promise.resolve(Response.json({ extraction: latest }))
      if (url.includes('/durable/history?summary')) return Promise.resolve(Response.json({
        selections: [], snapshots: [{ id: 'one', version: 1, valueCount: 1 }, { id: 'two', version: 2, valueCount: 1 }],
        finalizations: [{ id: 'final', snapshotVersion: 1, feedbackVersion: 1, createdAt: '2026-10-05T00:00:00.000Z' }],
      }))
      if (url.includes('/history')) return Promise.resolve(Response.json({ extractions: [] }))
      const reply = durableRead(url, 'PAUSED', { snapshotVersion: 2, feedbackVersion: 2 })
      if (reply && url.includes('/values?') && url.includes('feedbackVersion=1'))
        return reply.json().then(page => Response.json({ ...page, finalization: { id: 'final' } }))
      return Promise.resolve(reply ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning')))
    }))
    const mounted = render(<DocumentWorkspace {...reopened} sourceDocumentId={latest.sourceDocumentId} persistedExtraction={latest} />)
    const restart = await screen.findByRole('button', { name: /Run again with the current template/ })
    await waitFor(() => expect(restart).toBeEnabled())
    if (saved.state.status !== 'ready') throw new Error('Expected visible destinations')
    if (reason !== 'model change') {
      const visibleSettings = saved.state
      const reading = Promise.withResolvers<typeof visibleSettings>()
      const checked = vi.fn(() => reading.promise)
      saved.refresh.mockImplementationOnce(checked)
      fireEvent.click(restart)
      await waitFor(() => expect(checked).toHaveBeenCalledOnce())
      if (reason === 'new edit') {
        openRailView('Template')
        fireEvent.click(await screen.findByRole('button', { name: '+ Add field' }))
        fireEvent.change(screen.getByPlaceholderText('field_name'), { target: { value: 'Notes' } })
      } else if (reason === 'local cut') {
        openRailView('History')
        const details = (await screen.findByText('This extraction')).closest('details')!
        details.open = true
        fireEvent(details, new Event('toggle'))
        fireEvent.click(await screen.findByRole('button', { name: 'Open finalized review of results 1' }))
        expect((await screen.findAllByText(/· Results 1 of 2$/))[0]).toBeVisible()
      } else {
        mounted.rerender(<DocumentWorkspace {...reopened} sourceDocumentId={latest.sourceDocumentId} persistedExtraction={latest}
          persistedReviewCut={{ snapshotVersion: 1, feedbackVersion: 0 }} />)
      }
      await act(async () => reading.resolve(visibleSettings))
      if (reason === 'new edit') expect(screen.getByPlaceholderText('field_name')).toHaveValue('Notes')
      expect(commands).toEqual([])
      return
    }
    saved.refresh.mockResolvedValueOnce({ config: { ...saved.state.config, extractionModels: { reasoning: 'elsewhere' } } })
    fireEvent.click(restart)
    expect(await screen.findByText('Check the updated extraction models and start again. Nothing was started.')).toBeVisible()
    expect(commands).toEqual([])
    expect(screen.getByRole('button', { name: 'Resume extraction' })).toBeEnabled()
    fireEvent.click(within(screen.getByRole('region', { name: 'Extraction' })).getByRole('button', { name: /Stop/ }))
    await waitFor(() => expect(commands).toEqual([expect.objectContaining({ action: 'stop' })]))
  })

  it.each(['before submission', 'after submission'])('does not substitute a different template revision %s', async when => {
    const latest = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const,
      schemaRevisionId: '51000000-0000-4000-8005-000000000001' }
    let status: ExtractionAttempt['executionStatus'] = 'PAUSED'
    const commands: string[] = []
    const gate = Promise.withResolvers<void>()
    const hold = vi.fn(() => gate.promise)
    let armed = false
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/durable/control') && init?.method === 'POST') {
        commands.push(JSON.parse(String(init.body)).action)
        status = 'STOPPED'
        return Response.json({ controlVersion: 2, status, pendingResume: false })
      }
      if (url === '/api/extractions' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        commands.push(body.schemaRevisionId)
        if (when === 'after submission') await hold()
        return Response.json(runningAttempt(JSON.parse(String(init.body)).id), { status: 201 })
      }
      if (armed && when === 'before submission' && url.endsWith('/durable')) {
        armed = false
        await hold()
      }
      if (url === `/api/extractions/${latest.extractionId}`) return Response.json({ extraction: { ...latest, executionStatus: status } })
      return durableRead(url, status, undefined, status === 'STOPPED' ? 2 : 1)
        ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))
    }))
    const view = render(<DocumentWorkspace {...reopened} persistedExtraction={latest} />)
    const restart = await screen.findByRole('button', { name: /Run again with the current template/ })
    await waitFor(() => expect(restart).toBeEnabled())
    armed = true
    fireEvent.click(restart)
    await waitFor(() => expect(hold).toHaveBeenCalledOnce())
    view.rerender(<DocumentWorkspace {...reopened} persistedExtraction={latest}
      extractionSchema={{ ...reopened.extractionSchema!, schemaRevisionId: appendedRevisionId(2), revisionNumber: 2 }} />)
    await act(async () => gate.resolve())
    expect(commands).toEqual(when === 'before submission' ? [] : [reopened.extractionSchema!.schemaRevisionId])
  })

  it.each(['empty', 'duplicate names', 'GLiFormer on Article'])('keeps Resume when the new template cannot run (%s)', async reason => {
    const initial = saved.state
    if (initial.status !== 'ready') throw new Error('Expected visible destinations')
    const template = reopened.extractionSchema!
    const schemaNodes = reason === 'empty' ? [] : reason === 'duplicate names'
      ? [...template.schemaNodes, { ...template.schemaNodes[0]!, id: 'other' }] : template.schemaNodes
    if (reason === 'GLiFormer on Article') {
      saved.state = { ...initial, config: { ...initial.config, extractionModels: { fields: 'gliformer' } } }
    }
    try {
      const latest = { ...reopened.persistedExtraction!, executionStatus: 'PAUSED' as const,
        schemaRevisionId: '51000000-0000-4000-8005-000000000001' }
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        if (url === `/api/extractions/${latest.extractionId}`) return Response.json({ extraction: latest })
        return durableRead(url, 'PAUSED') ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))
      }))
      render(<DocumentWorkspace {...reopened} persistedExtraction={latest} extractionSchema={{ ...template, schemaNodes }} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      expect(await screen.findByRole('button', { name: /Run again with the current template/ })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Resume extraction' })).toBeEnabled()
    } finally {
      saved.state = initial
    }
  })

  it('shows uncertain re-run admission beside prior results and reconnects the original identity after a page change', async () => {
    const posts: Array<{ id: string; startPage: number }> = []
    const reads: string[] = []
    let readable = false
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const durable = durableRead(url)
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url === '/api/extractions' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)))
        return Promise.resolve(new Response('Bad gateway', { status: 502 }))
      }
      if (/^\/api\/extractions\/[^/]+$/.test(url)) {
        const id = url.split('/').at(-1)!
        reads.push(id)
        return Promise.resolve(readable ? Response.json({ extraction: { ...runningAttempt(id), executionStatus: 'PAUSED' } }) : new Response('Bad gateway', { status: 502 }))
      }
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to update status')
    expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeVisible()
    expect(shownToasts.some(message => message.includes('admission'))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    readable = true
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument())
    expect(posts).toHaveLength(1)
    expect(reads).toEqual([posts[0]!.id, posts[0]!.id])
  })

  it('retries an uncertain request that never committed with its original identity and page', async () => {
    const posts: Array<{ id: string; startPage: number }> = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url=String(input)
      const durable=durableRead(url)
      if(durable)return Promise.resolve(durable)
      if(url.endsWith('/source'))return Promise.resolve(Response.json(parsedDocument))
      if(url.endsWith('/markdown'))return Promise.resolve(new Response('# Beretning'))
      if(url==='/api/extractions'&&init?.method==='POST') {
        const body=JSON.parse(String(init.body)) as (typeof posts)[number]
        posts.push(body)
        return Promise.resolve(posts.length===1 ? new Response('Bad gateway',{status:502})
          : Response.json({...runningAttempt(body.id),executionStatus:'COMPLETED'},{status:201}))
      }
      if(/^\/api\/extractions\/[^/]+$/.test(url))return Promise.resolve(Response.json({error:{code:'not_found',message:'Not admitted.'}},{status:404}))
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened}/>)
    await waitFor(()=>expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button',{name: RUN_EXTRACTION}))
    const retry=await screen.findByRole('button',{name:'Retry original request'})
    fireEvent.click(screen.getByRole('button',{name:'Next page'}))
    expect(screen.getByRole('textbox',{name:'Current page'})).toHaveValue('2')
    expect(screen.getByRole('button',{name: RUN_EXTRACTION})).toBeDisabled()
    fireEvent.click(retry)
    await waitFor(()=>expect(posts).toHaveLength(2))
    expect(posts[1]).toEqual(posts[0])
    expect(posts[1]!.startPage).toBe(1)
    await waitFor(()=>expect(screen.queryByRole('button',{name:'Retry original request'})).not.toBeInTheDocument())
  })

  it('Review now opens a rail collapsed during the run on its Results tab', async () => {
    let extractionId = '51000000-0000-4000-8006-000000000043'
    const completed = () => ({ ...runningAttempt(extractionId), executionStatus: 'COMPLETED' })
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const durable = durableRead(url)
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.endsWith('/api/extractions')) {
        extractionId = (JSON.parse(String(init?.body)) as { id: string }).id
        return Promise.resolve(Response.json(runningAttempt(extractionId), { status: 201 }))
      }
      if (url.endsWith(`/api/extractions/${extractionId}`)) return Promise.resolve(Response.json({ extraction: completed() }))
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    fireEvent.click(screen.getByTitle('Collapse panel'))
    expect(screen.queryByRole('heading', { name: 'Results' })).not.toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'Review now' }, { timeout: 4_000 }))
    expect(shownRailView()).toBe('Results')
    expect(screen.getByTitle('Collapse panel')).toBeVisible()
    expect(screen.getByTitle('Collapse panel')).toHaveFocus()
  })

  it.each(['fields', 'reasoning'])('does not send PDF pages to a changed %s model on retry', async role => {
    const initial = await savedRefresh()
    if (!initial) throw Error('missing saved configuration')
    const changed = { config: { ...initial.config, extractionModels: { [role]: 'replacement' } } }
    saved.refresh.mockResolvedValueOnce(initial).mockResolvedValueOnce(changed)
    const posts: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/extractions') && init?.method === 'POST') {
        posts.push(url)
        return Promise.resolve(Response.json({ error: { code: 'method_changed', message: 'Stale.' } }, { status: 409 }))
      }
      return Promise.resolve(durableRead(url) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('pdf')))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    expect(await screen.findByText('Check the updated extraction models and start again. Nothing was started.')).toBeVisible()
    expect(posts).toHaveLength(1)
  })

  it('a method_changed refusal is retried once with a fresh read, a second one ends with a toast', async () => {
    const posts: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const durable = durableRead(url)
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.endsWith('/api/extractions')) {
        posts.push(JSON.parse(String(init?.body)))
        return Promise.resolve(Response.json({ error: { code: 'method_changed', message: 'Stale.' } }, { status: 409 }))
      }
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await waitFor(() => expect(posts).toHaveLength(2))
    expect(saved.refresh).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('Your saved settings changed. Run again.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
  })

  it('a failed read of the saved method, read again once, starts nothing and says so (Review Focus 1)', async () => {
    saved.refresh.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const posts: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      const durable = durableRead(url)
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.endsWith('/api/extractions')) {
        posts.push(url)
        return Promise.resolve(new Response('unexpected', { status: 500 }))
      }
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    expect(await screen.findByText('Saved extraction settings could not be read. Nothing was started.')).toBeInTheDocument()
    expect(saved.refresh).toHaveBeenCalledTimes(2)
    expect(posts).toHaveLength(0)
    expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
  })

  it('a read of the saved method that an Apply interrupted is read again, and the run goes ahead', async () => {
    // An Apply aborts the read in flight, which resolves null although the settings are ready.
    saved.refresh.mockResolvedValueOnce(null)
    const posts: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const durable = durableRead(url, 'RUNNING')
      if (durable) return Promise.resolve(durable)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.endsWith('/api/extractions')) {
        posts.push(JSON.parse(String(init?.body)))
        return Promise.resolve(Response.json(runningAttempt('51000000-0000-4000-8006-000000000032'), { status: 201 }))
      }
      return Promise.resolve(new Response('pdf'))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(saved.refresh).toHaveBeenCalledTimes(2)
    expect(await screen.findByRole('button', { name: 'Pause extraction' })).toBeEnabled()
    expect(screen.queryByText('Saved extraction settings could not be read. Nothing was started.')).not.toBeInTheDocument()
  })

  it.each(['fields', 'reasoning'] as const)('shows both extraction models and refuses a changed %s destination at the click', async role => {
    const initial = saved.state
    if (initial.status !== 'ready') throw new Error('Fixture requires a ready method')
    const extractionModels = { fields: 'fields-model', reasoning: 'reasoning-model' }
    saved.state = { ...initial, config: { ...initial.config, extractionModels } }
    try {
      await renderReopened({ persistedExtraction: null })
      const destinations = await screen.findByRole('group', { name: 'Model destinations' })
      expect(destinations).toHaveTextContent('Field values: fields-model · Reasoning: reasoning-model')
      saved.refresh.mockResolvedValueOnce({ config: { ...initial.config, extractionModels: { ...extractionModels, [role]: 'other' } } })
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      expect(await screen.findByText('Check the updated extraction models and start again. Nothing was started.')).toBeVisible()
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/extractions'))).toHaveLength(0)
    } finally {
      saved.state = initial
    }
  })

  it('without a saved record scope the chat asks for it before any Run', async () => {
    await renderReopened({ persistedExtraction: null, extractionSchema: { ...reopened.extractionSchema!, recordScope: null } })
    expect(screen.queryByRole('button', { name: RUN_EXTRACTION })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'One record or many?' })).toBeVisible()
    // Results' empty state says why, instead of pointing at the chat's Run.
    openRailView('Results')
    expect(screen.getByText('Choose whether each document holds one record or many in the template header')).toBeVisible()
    expect(screen.queryByText('The chat offers Run extraction as its next step.')).not.toBeInTheDocument()
  })

  it('the toolbar pager navigates on Enter and ignores an invalid page', async () => {
    await renderReopened()
    expect(screen.getByText('/ 3')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Page thumbnails' }))
    const input = screen.getByLabelText('Current page')
    fireEvent.change(input, { target: { value: '3' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('button', { name: 'Go to page 3' })).toHaveAttribute('aria-current', 'page')
    fireEvent.change(screen.getByLabelText('Current page'), { target: { value: '999' } })
    fireEvent.blur(screen.getByLabelText('Current page'))
    expect(screen.getByLabelText('Current page')).toHaveValue('3')
    const previous = screen.getByRole('button', { name: 'Previous page' })
    previous.focus()
    fireEvent.click(previous)
    expect(screen.getByRole('button', { name: 'Go to page 2' })).toHaveAttribute('aria-current', 'page')
    // The pager stays mounted, so the button keeps focus for the next press.
    expect(previous).toHaveFocus()
    expect(screen.getByLabelText('Current page')).toHaveValue('2')
  })

  it('clears a resize drag when the workspace unmounts', async () => {
    const mounted = await renderReopened()
    const separator = mounted.container.querySelector<HTMLElement>(
      '[title="Drag to resize"]',
    )
    expect(separator).not.toBeNull()
    fireEvent.mouseDown(separator!, { clientX: 100 })
    expect(document.body.style.cursor).toBe('col-resize')

    mounted.unmount()
    try {
      expect(document.body.style.cursor).toBe('')
    } finally {
      window.dispatchEvent(new MouseEvent('mouseup'))
      document.body.style.cursor = ''
    }
  })

  it('updates the rail width during a drag and commits React state only on release', async () => {
    await renderReopened()
    cleanup()
    const commits = vi.fn()
    render(<Profiler id="workspace" onRender={commits}><DocumentWorkspace {...reopened} /></Profiler>)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    const rail = screen.getByRole('complementary', { name: 'Chat, template and results' })
    // jsdom has no layout engine. Start the drag at a rendered width inside the fluid range.
    vi.spyOn(rail, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 420, 800))
    const separator = document.querySelector('[title="Drag to resize"]')!
    commits.mockClear()
    fireEvent.mouseDown(separator, { clientX: 500 })
    for (let i = 1; i <= 20; i++) fireEvent.mouseMove(window, { clientX: 500 - i })
    expect(commits.mock.calls.length).toBe(0)
    fireEvent.mouseUp(window)
    expect(commits.mock.calls.length).toBe(1)
    expect(rail).toHaveStyle({ width: 'var(--rail-width)' })
    expect(rail.style.getPropertyValue('--rail-width')).toBe('440px')
    expect(document.body.style.cursor).toBe('')
  })

  it('defers wheel-zoom raster drawing while keeping cursor-centred scale updates immediate', async () => {
    await renderReopened()
    fireEvent.wheel(document.querySelector('.pdf-viewer')!, { ctrlKey: true, deltaY: -50, clientX: 120, clientY: 80 })
    expect(updateScale).toHaveBeenCalledExactlyOnceWith({ drawingDelay: 150,
      scaleFactor: Math.exp(50 * 0.0015), origin: [120, 80] })
  })

  it('does not reload Source Document resources when only its name changes', async () => {
    let renamed = false
    const pending = new Promise<Response>(() => undefined)
    const fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (renamed) return pending
      return Promise.resolve(
        url.endsWith('/source')
          ? Response.json(parsedDocument)
          : new Response('# Beretning'),
      )
    })
    vi.stubGlobal('fetch', fetch)
    const mounted = render(<DocumentWorkspace {...reopened} />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    await waitFor(() => expect(getDocument).toHaveBeenCalledOnce())
    const callsEndingWith = (suffix: string) =>
      fetch.mock.calls.filter(([input]) => String(input).endsWith(suffix)).length
    expect(callsEndingWith('/pdf')).toBe(0)
    expect(callsEndingWith('/markdown')).toBe(1)
    expect(callsEndingWith('/source')).toBe(1)

    renamed = true
    mounted.rerender(
      <DocumentWorkspace {...reopened} filename="Renamed.pdf" />,
    )

    expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument()
    expect(callsEndingWith('/pdf')).toBe(0)
    expect(callsEndingWith('/markdown')).toBe(1)
    expect(callsEndingWith('/source')).toBe(1)
    expect(getDocument).toHaveBeenCalledOnce()
  })

  it('conceals the previous Source Document while switched resources load', async () => {
    const mounted = await renderReopened()
    await waitFor(() => expect(getDocument).toHaveBeenCalledOnce())
    openRailView('Results')
    expect(screen.getByText('Elmbrooke')).toBeVisible()

    const nextSourceRepresentationId =
      '51000000-0000-4000-8002-000000000099'
    const pendingIndex = Promise.withResolvers<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = String(input)
        if (url.includes(nextSourceRepresentationId)) {
          return pendingIndex.promise
        }
        return Promise.resolve(
          url.endsWith('/source')
            ? Response.json(parsedDocument)
            : new Response('# Beretning'),
        )
      }),
    )
    const pendingPdf = Promise.withResolvers<{ numPages: number }>()
    getDocument.mockReturnValueOnce({
      promise: pendingPdf.promise,
      destroy: destroyLoadingTask,
    })

    mounted.rerender(
      <DocumentWorkspace
        {...reopened}
        sourceRepresentationId={nextSourceRepresentationId}
        pdfUrl={`/sources/${nextSourceRepresentationId}/pdf`}
        markdownUrl={`/sources/${nextSourceRepresentationId}/markdown`}
        parsedDocumentUrl={`/sources/${nextSourceRepresentationId}/source`}
        persistedExtraction={null}
      />,
    )

    await waitFor(() => expect(getDocument).toHaveBeenCalledTimes(2))
    expect(destroyLoadingTask).toHaveBeenCalledOnce()
    expect(getDocument).toHaveBeenNthCalledWith(2, {
      url: `/sources/${nextSourceRepresentationId}/pdf`,
      wasmUrl: '/assets/pdfjs-wasm/',
      canvasMaxAreaInBytes: 2 ** 25,
    })
    expect(
      screen.getByRole('status', { name: 'Loading Source Document' }),
    ).toBeVisible()
    expect(screen.queryByText('Elmbrooke')).not.toBeInTheDocument()
  })

  it('keeps the collapsed right rail narrow at mobile widths', async () => {
    await renderReopened()
    const rail = screen.getByRole('complementary', {
      name: 'Chat, template and results',
    })
    const mobileDrawerWidth = 'max-[860px]:!w-[min(90vw,32rem)]'

    expect(rail.className).toContain(mobileDrawerWidth)

    fireEvent.click(screen.getByTitle('Collapse panel'))

    expect(rail.style.getPropertyValue('--rail-width')).toBe('46px')
    expect(rail.className).not.toContain(mobileDrawerWidth)

    fireEvent.click(screen.getByTitle('Expand panel'))

    expect(rail.className).toContain(mobileDrawerWidth)
  })

  it('opens a value link\'s value once on Results, and a snapshot switch neither opens it again nor errors', async () => {
    const reviewed = { ...reopened.persistedExtraction!, extractionId: '51000000-0000-4000-8006-000000000074',
      finalizedReview: { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-10-05T00:00:00.000Z' } }
    const routedValue = { extractionId: reopened.persistedExtraction!.extractionId, key: 'place' }
    const view = await renderReopened({ latestReviewedExtraction: reviewed, routedValue })
    expect(shownRailView()).toBe('Results')
    expect(await screen.findByRole('region', { name: 'Review place' })).toBeVisible()
    // History opens the reviewed Extraction, then the latest again, by their addresses.
    for (const persistedExtraction of [reviewed, reopened.persistedExtraction!]) {
      view.rerender(<DocumentWorkspace {...reopened} persistedExtraction={persistedExtraction} newestExtraction={reopened.persistedExtraction}
        latestReviewedExtraction={reviewed} routedValue={routedValue} />)
      expect(await screen.findByText('Elmbrooke')).toBeVisible()
      expect(screen.queryByRole('region', { name: 'Review place' })).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    }
  })

  it('drops a value link\'s request once the route leaves it before the values are read', async () => {
    const values = Promise.withResolvers<void>()
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/durable/values?')) await values.promise
      return durableRead(url) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning'))
    }))
    const linked = { ...reopened, routedValue: { extractionId: reopened.persistedExtraction!.extractionId, key: 'place' } }
    const { rerender } = render(<DocumentWorkspace {...linked} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    // Another value whose Extraction is not known yet: nothing is asked for until it is.
    rerender(<DocumentWorkspace {...linked} routedValue={{ extractionId: null, key: 'parish' }} />)
    await act(async () => values.resolve())
    expect(await screen.findByText('Elmbrooke')).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Review place' })).not.toBeInTheDocument()
  })

  it('keeps one-by-one and the document tab\'s review progress while the rail is collapsed', async () => {
    const ring = document.body.appendChild(document.createElement('span'))
    try {
      await renderReopened({ tabRingSlot: ring })
      openRailView('Results')
      fireEvent.click(await screen.findByRole('button', { name: 'Review one by one' }))
      expect(screen.getByRole('heading', { name: 'Elmbrooke' })).toHaveFocus()
      // The ring's progress is reported from an effect after the values read.
      await waitFor(() => expect(ring).toHaveTextContent('1 saved values to check in results 1'))
      fireEvent.click(screen.getByTitle('Collapse panel'))
      expect(screen.getByRole('heading', { name: 'Elmbrooke', hidden: true })).not.toBeVisible()
      expect(screen.getByTitle('Expand panel')).toHaveFocus()
      expect(ring).toHaveTextContent('1 saved values to check in results 1')
      fireEvent.click(screen.getByTitle('Expand panel'))
      expect(screen.getByRole('heading', { name: 'Elmbrooke' })).toBeVisible()
      // The review's heading keeps no claim on the focus over the toggle.
      expect(screen.getByTitle('Collapse panel')).toHaveFocus()
    } finally {ring.remove()}
  })

  it('initializes PDF zoom only after the first page is available', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const base = document.createElement('base')
    base.href = '/free/'
    document.head.prepend(base)

    try {
      await renderReopened()
      await waitFor(() =>
        expect(getDocument).toHaveBeenCalledWith({
          url: `/free${reopened.pdfUrl}`,
          wasmUrl: '/free/assets/pdfjs-wasm/',
          canvasMaxAreaInBytes: 2 ** 25,
        }),
      )
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(([input]) => String(input).endsWith('/pdf')),
      ).toBe(false)
      expect(
        vi
          .mocked(fetch)
          .mock.calls.every(
            ([, init]) => init?.credentials === 'same-origin',
          ),
      ).toBe(true)

      expect(consoleError).not.toHaveBeenCalledWith(
        'scrollPageIntoView: "1" is not a valid pageNumber parameter.',
      )
    } finally {
      consoleError.mockRestore()
    }
  })

  it('reports a PDF.js 401 to the application authentication state', async () => {
    const authenticationRequired = vi.fn()
    const unsubscribe = subscribeToAuthenticationRequired(authenticationRequired)
    getDocument.mockReturnValueOnce({
      promise: Promise.reject(
        new ResponseException('Unexpected server response (401).', 401),
      ),
      destroy: destroyLoadingTask,
    })

    try {
      await renderReopened()
      await waitFor(() => expect(authenticationRequired).toHaveBeenCalledOnce())
    } finally {
      unsubscribe()
    }
  })

  it('supports toolbar and keyboard zoom through the documented boundaries', async () => {
    await renderReopened()

    expect(await screen.findByText('/ 3')).toBeInTheDocument()
    const zoomOut = screen.getByRole('button', { name: 'Zoom out' })
    const resetZoom = screen.getByRole('button', {
      name: 'Reset zoom to 100%',
    })
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' })

    expect(resetZoom).toHaveTextContent('100%')
    fireEvent.keyDown(document, { key: '-', ctrlKey: true })
    expect(resetZoom).toHaveTextContent('50%')
    fireEvent.keyDown(document, { key: '+', ctrlKey: true })
    expect(resetZoom).toHaveTextContent('100%')

    for (let index = 0; index < 4; index += 1) fireEvent.click(zoomOut)
    expect(resetZoom).toHaveTextContent('10%')
    expect(zoomOut).toBeDisabled()

    fireEvent.keyDown(document, { key: '0', ctrlKey: true })
    expect(resetZoom).toHaveTextContent('100%')
    for (let index = 0; index < 5; index += 1) fireEvent.click(zoomIn)
    expect(resetZoom).toHaveTextContent('2500%')
    expect(zoomIn).toBeDisabled()

    fireEvent.click(resetZoom)
    expect(resetZoom).toHaveTextContent('100%')
  })

  it('renames the reopened template from the schema/chat panel', async () => {
    const fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (init?.method === 'PATCH')
          return Promise.resolve(
            Response.json({
              extractionSchema: {
                extractionSchemaId:
                  reopened.extractionSchema!.extractionSchemaId,
                name: 'Historic places',
                createdAt: '2026-08-01T12:00:00.000Z',
              },
            }),
          )
        return Promise.resolve(
          url.endsWith('/source')
            ? Response.json(parsedDocument)
            : new Response('# Beretning'),
        )
      },
    )
    vi.stubGlobal('fetch', fetch)
    render(<DocumentWorkspace {...reopened} />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )

    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: 'Rename template Places' }))
    fireEvent.change(screen.getByLabelText('Template name for Places'), {
      target: { value: ' Historic places ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save template name' }))

    expect(
      await screen.findByRole('button', {
        name: 'Rename template Historic places',
      }),
    ).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      `/api/extraction-schemas/${reopened.extractionSchema!.extractionSchemaId}`,
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          projectContextId: reopened.projectContextId,
          name: 'Historic places',
        }),
      }),
    )
  })



  it.each([
    ['the parsed Markdown', '# Beretning'],
    ['that Markdown is unavailable', ''],
  ] as const)('switches the document pane to %s and back', async (_label, markdown) => {
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) =>
      Promise.resolve(String(input).endsWith('/source') ? Response.json(parsedDocument) : new Response(markdown))))
    render(<DocumentWorkspace {...reopened} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    const view = within(screen.getByRole('group', { name: 'Document view' }))
    expect(view.getByRole('button', { name: 'PDF' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByLabelText('Parsed Markdown')).not.toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Markdown' }))
    expect(view.getByRole('button', { name: 'Markdown' })).toHaveAttribute('aria-pressed', 'true')
    if (markdown) {
      expect(screen.getByLabelText('Parsed Markdown')).toHaveTextContent(markdown)
      expect(screen.queryByText('Markdown unavailable')).not.toBeInTheDocument()
    } else {
      expect(screen.getByText('Markdown unavailable')).toBeVisible()
      expect(screen.queryByLabelText('Parsed Markdown')).not.toBeInTheDocument()
    }
    // The PDF stays mounted under it.
    expect(document.querySelector('.pdfViewer')).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'PDF' }))
    expect(screen.queryByLabelText('Parsed Markdown')).not.toBeInTheDocument()
    expect(screen.queryByText('Markdown unavailable')).not.toBeInTheDocument()
  })

  it('reveals shared Evidence directly in Results and keeps the selected field when its passage is clicked again', async () => {
    const linked = (id: string, modelValue: string) => ({ id, recordId: 'record', fieldId: id, path: ['records', 0, id],
      selectionId: '51000000-0000-4000-8009-000000000001', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      node: { id, name: id, type: 'string' }, modelValue, evidence: [], links: [{ resultPath: ['records', 0, id], evidenceAnchorId: 'bundled-anchor' }],
      grounding: 'grounded', processing: 'saved', lineage: [], correction: null, historicalCorrection: null })
    // Each save is a newer snapshot, which the settled rail reads when the window regains focus.
    let cut = { snapshotVersion: 1, values: [linked('place', 'Harlow'), linked('parish', 'Elmbrooke')] }
    const saveAndRead = (values: typeof cut.values) => { cut = { snapshotVersion: cut.snapshotVersion + 1, values }; fireEvent.focus(window) }
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/durable/values?')) return Promise.resolve(Response.json({ extractionId: reopened.persistedExtraction!.extractionId,
        snapshotVersion: cut.snapshotVersion, feedbackVersion: 0, status: 'COMPLETED', finalization: null,
        reviewCounts: { required: 2, toCheck: 2, approved: 0, edited: 0, rejected: 0 }, values: cut.values, total: cut.values.length, next: null, coverage: {} }))
      // The fixture's one text anchor is bytes 21–27 of the parsed Markdown: "Harlow".
      return Promise.resolve(durableRead(url, 'COMPLETED', { snapshotVersion: cut.snapshotVersion, feedbackVersion: 0 })
        ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning\n\nPlaces: Harlow.')))
    }))
    const commits = vi.fn()
    render(<Profiler id="workspace-hover" onRender={commits}><DocumentWorkspace {...reopened} /></Profiler>)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    const view = within(screen.getByRole('group', { name: 'Document view' }))
    fireEvent.click(view.getByRole('button', { name: 'Markdown' }))
    fireEvent.click(await screen.findByRole('button', { name: 'place: Harlow; parish: Elmbrooke' }))
    expect(screen.queryByRole('dialog', { name: 'Values in this passage' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Review place' })).toBeVisible()
    expect(document.querySelectorAll('[data-evidence-linked]')).toHaveLength(2)
    // Hover links the two sides: a row lights its passage, the passage lights its rows.
    const passage = screen.getByRole('button', { name: /place: Harlow/ })
    commits.mockClear()
    fireEvent.mouseMove(screen.getByRole('button', { name: /^To check parish Elmbrooke/ }))
    expect(passage).toHaveClass('hovered')
    fireEvent.mouseLeave(screen.getByRole('button', { name: /^To check parish Elmbrooke/ }))
    fireEvent.mouseMove(passage)
    expect(document.querySelectorAll('[data-result-key].hovered')).toHaveLength(2)
    fireEvent.mouseLeave(passage)
    expect(document.querySelectorAll('[data-result-key].hovered')).toHaveLength(0)
    expect(passage).not.toHaveClass('hovered')
    expect(commits.mock.calls.length).toBe(0)

    saveAndRead([linked('place', 'Harlow'), linked('parish', 'Elmbrook')])
    const parish = await screen.findByRole('button', { name: /^To check parish Elmbrook/ })
    fireEvent.click(parish)
    expect(screen.getByRole('region', { name: 'Review parish' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /place: Harlow; parish: Elmbrook/ }))
    expect(screen.getByRole('region', { name: 'Review parish' })).toBeVisible()
    expect(screen.queryByRole('dialog', { name: 'Values in this passage' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^To check place Harlow/ }))
    saveAndRead([linked('place', 'Harlow')])
    await waitFor(() => expect(screen.getByRole('button', { name: /place: Harlow/ })).not.toHaveAccessibleName(/parish/))
    saveAndRead([linked('place', 'Harlow'), linked('parish', 'Elmbrook')])
    const mark = await screen.findByRole('button', { name: /parish: Elmbrook/ })
    expect(screen.queryByRole('dialog', { name: 'Values in this passage' })).not.toBeInTheDocument()

    fireEvent.click(mark)
    expect(screen.getByRole('region', { name: 'Review place' })).toBeVisible()
    fireEvent.click(view.getByRole('button', { name: 'PDF' }))
    expect(screen.queryByRole('dialog', { name: 'Values in this passage' })).not.toBeInTheDocument()
  })

  it('keeps the selected value when its correction Evidence shares the clicked passage with another value', async () => {
    const linked = (id: string, modelValue: string) => ({ id, recordId: 'record', fieldId: id, path: ['records', 0, id],
      selectionId: '51000000-0000-4000-8009-000000000001', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      node: { id, name: id, type: 'string' }, modelValue, evidence: [], links: [{ resultPath: ['records', 0, id], evidenceAnchorId: 'bundled-anchor' }],
      grounding: 'grounded', processing: 'saved', lineage: [], correction: null, historicalCorrection: null })
    // parish's only Evidence on the page is its correction's, in place's passage.
    const parish = { ...linked('parish', 'Elmbrooke'), links: [], grounding: 'ungrounded', correction: { revision: 1,
      decision: { action: 'EDITED', value: 'Elmbrook', included: true, evidence: [{ anchorId: 'bundled-anchor', occurrenceIds: ['bundled-occurrence'] }] } } }
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/durable/values?')) return Promise.resolve(Response.json({ extractionId: reopened.persistedExtraction!.extractionId,
        snapshotVersion: 1, feedbackVersion: 0, status: 'COMPLETED', finalization: null,
        reviewCounts: { required: 2, toCheck: 1, approved: 0, edited: 1, rejected: 0 }, values: [linked('place', 'Harlow'), parish], total: 2, next: null, coverage: {} }))
      return Promise.resolve(durableRead(url, 'COMPLETED', { snapshotVersion: 1, feedbackVersion: 0 })
        ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning\n\nPlaces: Harlow.')))
    }))
    render(<DocumentWorkspace {...reopened} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    fireEvent.click(within(screen.getByRole('group', { name: 'Document view' })).getByRole('button', { name: 'Markdown' }))
    const passage = await screen.findByRole('button', { name: /^place: Harlow; parish: / })
    fireEvent.click(passage)
    expect(screen.getByRole('region', { name: 'Review place' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /^Edited parish/ }))
    expect(screen.getByRole('region', { name: 'Review parish' })).toBeVisible()
    fireEvent.click(passage)
    expect(screen.getByRole('region', { name: 'Review parish' })).toBeVisible()
  })

  it('picks the selected value\'s part from a passage that also holds its correction Evidence, also from a sibling part', async () => {
    const node = { id: 'site', name: 'site', type: 'object', children: [{ id: 'place', name: 'place', type: 'string' },
      { id: 'note', name: 'note', type: 'string' }, { id: 'kind', name: 'kind', type: 'string' }] }
    // site's unedited place is linked to the passage its correction Evidence names too; its unedited note to none.
    const site = { id: 'site', recordId: 'record', fieldId: 'site', path: ['records', 0, 'site'],
      selectionId: '51000000-0000-4000-8009-000000000001', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      node, modelValue: { place: 'Harlow', note: 'Dry', kind: 'Pit' }, evidence: [], links: [{ resultPath: ['records', 0, 'site', 'place'], evidenceAnchorId: 'bundled-anchor' }],
      grounding: 'grounded', processing: 'saved', lineage: [], historicalCorrection: null, correction: { revision: 1,
        decision: { action: 'EDITED', value: { place: 'Harlow', note: 'Dry', kind: 'Ditch' }, included: true, evidence: [{ anchorId: 'bundled-anchor', occurrenceIds: ['bundled-occurrence'] }] } } }
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/durable/values?')) return Promise.resolve(Response.json({ extractionId: reopened.persistedExtraction!.extractionId,
        snapshotVersion: 1, feedbackVersion: 0, status: 'COMPLETED', finalization: null,
        reviewCounts: { required: 1, toCheck: 0, approved: 0, edited: 1, rejected: 0 }, values: [site], total: 1, next: null, coverage: {} }))
      return Promise.resolve(durableRead(url, 'COMPLETED', { snapshotVersion: 1, feedbackVersion: 0 })
        ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning\n\nPlaces: Harlow.')))
    }))
    render(<DocumentWorkspace {...reopened} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    fireEvent.click(within(screen.getByRole('group', { name: 'Document view' })).getByRole('button', { name: 'Markdown' }))
    const passage = await screen.findByRole('button', { name: /^site › place: Harlow; site: .+, Edited$/ })
    const place = () => screen.getByRole('button', { name: 'site › place: Harlow' })
    fireEvent.click(await screen.findByRole('button', { name: /^Edited site/ }))
    expect(place()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(passage)
    expect(place()).toHaveAttribute('aria-pressed', 'true')
    // With the note chosen, the passage picks its sibling place, not the whole value.
    fireEvent.click(screen.getByRole('button', { name: /^site › note: Dry/ }))
    expect(place()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(passage)
    expect(place()).toHaveAttribute('aria-pressed', 'true')
  })

  it.each([
    ['text', 'Results', true], ['text', 'Markdown', true], ['table', 'Results', true], ['table', 'Markdown', true],
    ['text', 'Results', false], ['table', 'Results', false],
  ] as const)('scrolls from %s evidence in %s to the other pane only (marks shown: %s)', async (kind, from, shown) => {
    const markdown = 'Paris\tRome\nParis', span = { start: 0, end: new TextEncoder().encode(markdown).length }
    const source = structuredClone(parsedDocument) as ParsedDocument
    const base = source.content_stream[0]!, observation = source.evidence_index.anchors[0]!.producer_observations[0]!
    const block = { block_id: 'b_p1_s0', page_number: 1, parser: 'kei-exp', bbox: base.bbox, markdown_span: span }
    const cells = [{ start: 0, end: 5, row: 0, column: 0, text: 'Paris' },
      { start: 6, end: 10, row: 0, column: 1, text: 'Rome' }, { start: 11, end: 16, row: 1, column: 0, text: 'Paris' }]
    const anchorId = (index: number) => kind === 'text' ? 'a_p1_s0' : `a_p1_s0_r${cells[index]!.row}_c${cells[index]!.column}`
    source.pages[0]!.ordered_content = [block.block_id]
    source.pages[0]!.markdown_span = span
    source.content_stream = [kind === 'text' ? { ...block, kind: 'paragraph', text: markdown } : { ...block, kind: 'table', table_id: 't_p1_s0' }]
    if (kind === 'text') source.evidence_index.anchors = [{ ...source.evidence_index.anchors[0]!, kind: 'text',
      anchor_id: anchorId(0), block_id: block.block_id, markdown_span: span, producer_observations: [observation] }]
    else {
      const parser = { parser: 'kei-exp', version: null }
      source.tables = [{ table_id: 't_p1_s0', rows: 2, cols: 2, continuation: 'page_local',
        parser_attribution: { content_parser: parser, structure_parser: parser, geometry_parser: null },
        spans: [{ page_number: 1, producer_table_ref: null, page_local_row_start: 0, page_local_row_end: 1, page_local_col_count: 2 }],
        cells: cells.map((cell, index) => ({ cell_id: `r${cell.row}_c${cell.column}`, row: cell.row, column: cell.column,
          text: cell.text, role: null, rowspan: 1, colspan: 1, bbox: base.bbox, evidence_anchor_id: anchorId(index) })) }]
      source.evidence_index.anchors = cells.map((cell, index) => ({ kind: 'table_cell', anchor_id: anchorId(index),
        content_sha256: source.document.content_sha256, preprocess_id: source.preprocessing.preprocess_id, logical_table_id: 't_p1_s0',
        cell_id: `r${cell.row}_c${cell.column}`, canonical_row: cell.row, canonical_column: cell.column,
        producer_observations: [{ ...observation, occurrence_id: `cell-${index}`, row_offset: cell.row, column_offset: cell.column, row_span: 1, column_span: 1 }] }))
    }
    const value = (id: string, indexes: number[]) => ({ id, recordId: 'record', fieldId: id, path: ['records', 0, id],
      selectionId: '51000000-0000-4000-8009-000000000001', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      node: { id, name: id, type: 'string' }, modelValue: cells[indexes[0]!]!.text, evidence: [],
      links: indexes.map(index => ({ resultPath: ['records', 0, id], evidenceAnchorId: anchorId(index), location: {
        textSpans: [{ segment: 'p1_s0', start: cells[index]!.start, end: cells[index]!.end }], raw: cells[index]!.text } })),
      grounding: 'grounded', processing: 'saved', lineage: [], correction: null, historicalCorrection: null })
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/durable/values?')) return Promise.resolve(Response.json({ extractionId: reopened.persistedExtraction!.extractionId,
        snapshotVersion: 1, feedbackVersion: 0, status: 'COMPLETED', finalization: null,
        reviewCounts: { required: 2, toCheck: 2, approved: 0, edited: 0, rejected: 0 },
        values: [value('place', [0, 2]), value('parish', [1])], total: 2, next: null, coverage: {} }))
      return Promise.resolve(durableRead(url) ?? (url.endsWith('/source') ? Response.json(source) : new Response(markdown)))
    }))
    const reveal = vi.spyOn(paneScrolling, 'scrollWithinPane')
    try {
      render(<DocumentWorkspace {...reopened} extractionSchema={{ ...reopened.extractionSchema!, recordScope: 'records' }}
        persistedExtraction={{ ...reopened.persistedExtraction!, strategy: 'CATALOG',
          extractionSchema: { ...reopened.persistedExtraction!.extractionSchema, recordScope: 'records' } }} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      openRailView('Results')
      fireEvent.click(within(screen.getByRole('group', { name: 'Document view' })).getByRole('button', { name: 'Markdown' }))
      const pane = screen.getByLabelText('Parsed Markdown').parentElement!
      if (!shown) fireEvent.click(screen.getByRole('button', { name: 'Highlight everything' }))
      fireEvent.click(await screen.findByRole('button', { name: /^To check parish Rome/ }))
      if (from === 'Results') {
        // Close and choose it again: reach its own mark, not the first value in a shared anchor.
        fireEvent.click(screen.getByRole('button', { name: /^To check parish Rome/ }))
        // Deselected, every mark shows again, unless the switch was turned off.
        expect(screen.getByRole('button', { name: 'Highlight everything' })).toHaveAttribute('aria-pressed', String(shown))
        const target = [...pane.querySelectorAll<HTMLElement>('[data-evidence-anchor-id]')].find(element => element.textContent === 'Rome')
        reveal.mockClear()
        fireEvent.click(screen.getByRole('button', { name: /^To check parish Rome/ }))
        const mark = screen.getByRole('button', { name: 'parish: Rome' })
        expect(reveal).toHaveBeenCalledExactlyOnceWith(pane, target)
        expect(mark).toHaveAttribute('aria-current', 'true')
      } else {
        const row = document.querySelector<HTMLElement>('[data-result-key="place"]')!
        fireEvent.click(row.closest('section')!.querySelector('button[aria-expanded]')!)
        // The selection isolates its own marks; switching "Highlight everything" back on shows the others again.
        const highlightAll = screen.getByRole('button', { name: 'Highlight everything' })
        expect(highlightAll.className).not.toMatch(/focus-visible:ring-/)
        expect(highlightAll).toHaveAttribute('aria-pressed', 'false')
        expect(screen.queryByRole('button', { name: /^place: Paris/ })).not.toBeInTheDocument()
        fireEvent.click(highlightAll)
        expect(highlightAll).toHaveAttribute('aria-pressed', 'true')
        reveal.mockClear()
        // A value can have several marks. Clicking the later one must not jump the source back to its first.
        fireEvent.click(screen.getByRole('button', { name: 'place: Paris, occurrence 2 of 2' }))
        await waitFor(() => expect(reveal).toHaveBeenCalled())
        const selectedRow = document.querySelector<HTMLElement>('[data-result-key="place"]')!
        expect(reveal).toHaveBeenCalledExactlyOnceWith(selectedRow.closest('.overflow-y-auto'), selectedRow)
        expect(selectedRow.querySelector('button')).toHaveFocus()
        expect(within(screen.getByRole('group', { name: 'Occurrences in the document' })).getByText('2 of 2')).toBeVisible()
        expect(screen.getByRole('button', { name: 'place: Paris, occurrence 2 of 2' })).toHaveAttribute('aria-current', 'true')
        expect(screen.getByRole('button', { name: 'place: Paris, occurrence 1 of 2' })).not.toHaveAttribute('aria-current')
      }
      expect(within(screen.getByRole('group', { name: 'Document view' })).getByRole('button', { name: 'Markdown' })).toHaveAttribute('aria-pressed', 'true')
      // Markdown, as PDF, draws marks only while the rail is on Results.
      openRailView('Template')
      expect(pane.querySelector('.evidence-mark')).toBeNull()
    } finally {
      reveal.mockRestore()
    }
  })

  it('reveals the selected value when switching from PDF to Markdown, including on return', async () => {
    const value = { id: 'place', recordId: 'record', fieldId: 'place', path: ['records', 0, 'place'],
      selectionId: '51000000-0000-4000-8009-000000000001', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      node: { id: 'place', name: 'place', type: 'string' }, modelValue: 'Harlow', evidence: [],
      links: [{ resultPath: ['records', 0, 'place'], evidenceAnchorId: 'bundled-anchor' }],
      grounding: 'grounded', processing: 'saved', lineage: [], correction: null, historicalCorrection: null }
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/durable/values?')) return Promise.resolve(Response.json({ extractionId: reopened.persistedExtraction!.extractionId,
        snapshotVersion: 1, feedbackVersion: 0, status: 'COMPLETED', finalization: null,
        reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 }, values: [value], total: 1, next: null, coverage: {} }))
      return Promise.resolve(durableRead(url) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning\n\nPlaces: Harlow.')))
    }))
    const reveal = vi.spyOn(paneScrolling, 'scrollWithinPane')
    try {
      render(<DocumentWorkspace {...reopened} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      openRailView('Results')
      fireEvent.click(await screen.findByRole('button', { name: /^To check place Harlow/ }))
      const view = within(screen.getByRole('group', { name: 'Document view' }))
      for (let visit = 0; visit < 2; visit++) {
        reveal.mockClear()
        fireEvent.click(view.getByRole('button', { name: 'Markdown' }))
        const mark = screen.getByRole('button', { name: 'place: Harlow' })
        expect(mark).toHaveAttribute('aria-current', 'true')
        expect(reveal).toHaveBeenCalledWith(screen.getByLabelText('Parsed Markdown').parentElement, mark)
        fireEvent.click(view.getByRole('button', { name: 'PDF' }))
      }
    } finally {
      reveal.mockRestore()
    }
  })

  it('hides the Markdown marks while the rail is collapsed, and marks the selected value again on expand', async () => {
    const linked = (id: string, modelValue: string) => ({ id, recordId: 'record', fieldId: id, path: ['records', 0, id],
      selectionId: '51000000-0000-4000-8009-000000000001', schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      node: { id, name: id, type: 'string' }, modelValue, evidence: [], links: [{ resultPath: ['records', 0, id], evidenceAnchorId: 'bundled-anchor' }],
      grounding: 'grounded', processing: 'saved', lineage: [], correction: null, historicalCorrection: null })
    const values = [linked('place', 'Harlow'), linked('parish', 'Elmbrooke')]
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/durable/values?')) return Promise.resolve(Response.json({ extractionId: reopened.persistedExtraction!.extractionId,
        snapshotVersion: 1, feedbackVersion: 0, status: 'COMPLETED', finalization: null,
        reviewCounts: { required: 2, toCheck: 2, approved: 0, edited: 0, rejected: 0 }, values, total: 2, next: null, coverage: {} }))
      // The fixture's one text anchor is bytes 21–27 of the parsed Markdown: "Harlow".
      return Promise.resolve(durableRead(url) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Beretning\n\nPlaces: Harlow.')))
    }))
    render(<DocumentWorkspace {...reopened} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    fireEvent.click(within(screen.getByRole('group', { name: 'Document view' })).getByRole('button', { name: 'Markdown' }))
    // The passage's one mark, whose label lists the reviewed value last.
    const name = /place: Harlow/
    fireEvent.click(await screen.findByRole('button', { name }))
    expect(screen.getByRole('button', { name })).toHaveAttribute('aria-current', 'true')
    fireEvent.click(screen.getByRole('button', { name }))
    expect(screen.getByRole('region', { name: 'Review place' })).toBeVisible()
    expect(screen.queryByRole('dialog', { name: 'Values in this passage' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByTitle('Collapse panel'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Values in this passage' })).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    fireEvent.click(screen.getByTitle('Expand panel'))
    expect(screen.getByRole('button', { name })).toHaveAttribute('aria-current', 'true')
    expect(screen.queryByRole('dialog', { name: 'Values in this passage' })).not.toBeInTheDocument()
  })

  it('persists a generated first template and enables its history', async () => {
    const schemaRevisionId = '51000000-0000-4000-8005-000000000010'
    const extractionSchemaId = '51000000-0000-4000-8005-000000000011'
    let schemaNodes: unknown[] = []
    const renames: Array<{ projectContextId: string; name: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/markdown')) return new Response('# Beretning')
        if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
        if (url.endsWith('/api/generate_schema'))
          return Response.json({ template: { _description: 'One site record.', site: 'string' }, raw: '{}', pages: 1 })
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          schemaNodes = (JSON.parse(String(init.body)) as { schemaNodes: unknown[] }).schemaNodes
          return Response.json({
            revision: {
              schemaRevisionId,
              extractionSchemaId,
              revisionNumber: 1,
              origin: 'suggestion',
              createdAt: '2026-08-09T10:00:00.000Z',
              stabilisedAt: null,
              recordDescription: 'One site record.',
              recordScope: null,
              schemaNodes,
            },
          }, { status: 201 })
        }
        if (url.startsWith('/api/schema-revisions?'))
          return Response.json({
            revisions: [{
              schemaRevisionId,
              extractionSchemaId,
              revisionNumber: 1,
              origin: 'suggestion',
              createdAt: '2026-08-09T10:00:00.000Z',
              recordScope: null,
              stabilisedAt: null,
              summary: 'Initial template',
            }],
          })
        if (url === `/api/extraction-schemas/${extractionSchemaId}` && init?.method === 'PATCH') {
          const rename = JSON.parse(String(init.body)) as { projectContextId: string; name: string }
          renames.push(rename)
          return Response.json({
            extractionSchema: { extractionSchemaId, name: rename.name, createdAt: '2026-08-09T10:00:00.000Z' },
          })
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    render(<DocumentWorkspace {...reopened} extractionSchema={null} persistedExtraction={null} />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )

    const destinations = await screen.findByRole('group', { name: 'Model destinations' })
    await waitFor(() => expect(destinations).toHaveTextContent('Lab · assistant-model'))
    expect(destinations).toHaveTextContent('Lab · template-model')
    openRailView('Template')
    generateFirstTemplate()
    // Generating moves the workflow on: the rail returns to the chat, and the template is opened again to see it.
    openRailView('Template')

    fireEvent.click(await screen.findByRole('button', { name: 'Template actions' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'History' })).toBeEnabled())
    expect(schemaNodes).toHaveLength(1)
    // A first schema is named after its Source Document.
    expect(await screen.findByRole('button', { name: 'Rename template Beretning' })).toBeInTheDocument()
    // Fenced behind the name the server created the schema with (a later rename by anyone wins over it).
    expect(renames).toEqual([{ projectContextId: reopened.projectContextId, name: 'Beretning', expectedName: 'Extraction Template' }])
  })

  // The first generation names the schema after its Source Document; a rename through the pencil meanwhile waits for
  // that save and is the name that stays, whatever the automatic save answers (Ruling: renames are serialized).
  it.each([
    ['succeeds', 'succeeds', 'Elmbrooke graves'],
    ['fails', 'succeeds', 'Elmbrooke graves'],
    ['fails', 'is refused', 'Extraction Template'],
  ] as const)('the automatic first name %s late; a manual rename that %s meanwhile leaves "%s"', async (automatic, manual, expected) => {
    const schemaRevisionId = '51000000-0000-4000-8005-000000000040'
    const extractionSchemaId = '51000000-0000-4000-8005-000000000041'
    const patches: string[] = []
    let releaseAutomatic: (() => void) | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/markdown')) return new Response('# Beretning')
        if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
        if (url.endsWith('/api/generate_schema'))
          return Response.json({ template: { _description: 'One site record.', site: 'string' }, raw: '{}', pages: 1 })
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { schemaNodes: unknown[] }
          return Response.json({ revision: { schemaRevisionId, extractionSchemaId, revisionNumber: 1, origin: 'suggestion',
            createdAt: '2026-08-09T10:00:00.000Z', recordDescription: 'One site record.', recordScope: null, schemaNodes: body.schemaNodes } },
          { status: 201 })
        }
        if (url.startsWith('/api/schema-revisions?')) return Response.json({ revisions: [] })
        if (url.startsWith('/api/model-operations?')) return Response.json({ operations: [] })
        if (url === `/api/extraction-schemas/${extractionSchemaId}` && init?.method === 'PATCH') {
          const { name } = JSON.parse(String(init.body)) as { name: string }
          patches.push(name)
          if (name === 'Beretning') {
            await new Promise<void>((resolve) => { releaseAutomatic = resolve })
            if (automatic === 'fails') return Response.json({ error: { code: 'unavailable', message: 'Try again.' } }, { status: 503 })
          } else if (manual === 'is refused') {
            return Response.json({ error: { code: 'name_taken', message: 'That name is taken.' } }, { status: 409 })
          }
          return renamedSchema(url, init)
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    render(<DocumentWorkspace {...reopened} extractionSchema={null} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    generateFirstTemplate()
    // Generating moves the workflow on: the rail returns to the chat, and the template is opened again to see it.
    openRailView('Template')

    fireEvent.click(await screen.findByRole('button', { name: 'Rename template Beretning' }))
    await waitFor(() => expect(releaseAutomatic).not.toBeNull())
    fireEvent.change(screen.getByLabelText('Template name for Beretning'), { target: { value: 'Elmbrooke graves' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save template name' }))
    // The manual rename waits for the automatic one: the server applies them in the order they were asked for.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(patches).toEqual(['Beretning'])

    releaseAutomatic!()
    await waitFor(() => expect(patches).toEqual(['Beretning', 'Elmbrooke graves']))
    if (manual === 'is refused') {
      expect(await screen.findByRole('alert')).toHaveTextContent('That name is taken.')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel template rename' }))
    }
    expect(await screen.findByRole('heading', { name: expected })).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(screen.getByRole('heading', { name: expected })).toBeInTheDocument()
  })

  // A first name whose request never answers holds the renames behind it only until its time limit (20 s; shortened
  // here): the manual rename then goes out and its name shows. Meanwhile Escape closes the waiting editor.
  it.each(['kept open', 'closed with Escape'] as const)('a first name that never answers lets a manual rename go after its time limit (editor %s)', async (editor) => {
    const schemaRevisionId = '51000000-0000-4000-8005-000000000050'
    const extractionSchemaId = '51000000-0000-4000-8005-000000000051'
    const patches: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/markdown')) return new Response('# Beretning')
        if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
        if (url.endsWith('/api/generate_schema'))
          return Response.json({ template: { _description: 'One site record.', site: 'string' }, raw: '{}', pages: 1 })
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { schemaNodes: unknown[] }
          return Response.json({ revision: { schemaRevisionId, extractionSchemaId, revisionNumber: 1, origin: 'suggestion',
            createdAt: '2026-08-09T10:00:00.000Z', recordDescription: 'One site record.', recordScope: null, schemaNodes: body.schemaNodes } },
          { status: 201 })
        }
        if (url.startsWith('/api/schema-revisions?')) return Response.json({ revisions: [] })
        if (url.startsWith('/api/model-operations?')) return Response.json({ operations: [] })
        if (url === `/api/extraction-schemas/${extractionSchemaId}` && init?.method === 'PATCH') {
          const { name } = JSON.parse(String(init.body)) as { name: string }
          patches.push(name)
          // Never answers; like a real fetch, it gives up only when aborted.
          if (name === 'Beretning')
            return new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
            })
          return renamedSchema(url, init)
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    render(<DocumentWorkspace {...reopened} extractionSchema={null} persistedExtraction={null} automaticRenameTimeoutMs={1_000} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    generateFirstTemplate()
    // Generating moves the workflow on: the rail returns to the chat, and the template is opened again to see it.
    openRailView('Template')

    fireEvent.click(await screen.findByRole('button', { name: 'Rename template Beretning' }))
    await waitFor(() => expect(patches).toEqual(['Beretning']))
    fireEvent.change(screen.getByLabelText('Template name for Beretning'), { target: { value: 'Elmbrooke graves' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save template name' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(patches).toEqual(['Beretning'])
    if (editor === 'closed with Escape') {
      fireEvent.keyDown(screen.getByLabelText('Template name for Beretning'), { key: 'Escape' })
      expect(screen.queryByLabelText('Template name for Beretning')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Beretning' })).toBeInTheDocument()
    }

    await waitFor(() => expect(patches).toEqual(['Beretning', 'Elmbrooke graves']), { timeout: 3_000 })
    expect(await screen.findByRole('heading', { name: 'Elmbrooke graves' })).toBeInTheDocument()
    expect(screen.queryByLabelText(/^Template name for/)).not.toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(screen.getByRole('heading', { name: 'Elmbrooke graves' })).toBeInTheDocument()
  })

  // Giving up on the first name stops the browser's waiting, not the server's write: here its PATCH reaches the server's
  // write only after the manual rename was acknowledged. The automatic name is fenced behind the schema's creation name,
  // so the late write changes nothing and the manual name stays durable.
  it('a first name abandoned after its time limit cannot overwrite the manual name the server acknowledged meanwhile', async () => {
    const schemaRevisionId = '51000000-0000-4000-8005-000000000060'
    const extractionSchemaId = '51000000-0000-4000-8005-000000000061'
    let serverName = 'Extraction Template'
    const bodies: Array<{ name: string; expectedName?: string }> = []
    let releaseWrite: (() => void) | null = null
    let heldWrite: Promise<void> | null = null
    /** The server's PATCH: an unfenced rename always applies; a fenced one only while the stored name is the expected. */
    const serverRename = (rename: { name: string; expectedName?: string }) => {
      if (rename.expectedName === undefined || rename.expectedName === serverName) serverName = rename.name
      return { extractionSchema: { extractionSchemaId, name: serverName, createdAt: '2026-08-09T10:00:00.000Z' } }
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/markdown')) return new Response('# Beretning')
        if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
        if (url.endsWith('/api/generate_schema'))
          return Response.json({ template: { _description: 'One site record.', site: 'string' }, raw: '{}', pages: 1 })
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { schemaNodes: unknown[] }
          return Response.json({ revision: { schemaRevisionId, extractionSchemaId, revisionNumber: 1, origin: 'suggestion',
            createdAt: '2026-08-09T10:00:00.000Z', recordDescription: 'One site record.', recordScope: null, schemaNodes: body.schemaNodes } },
          { status: 201 })
        }
        if (url.startsWith('/api/schema-revisions?')) return Response.json({ revisions: [] })
        if (url.startsWith('/api/model-operations?')) return Response.json({ operations: [] })
        if (url === `/api/extraction-schemas/${extractionSchemaId}` && init?.method === 'PATCH') {
          const rename = JSON.parse(String(init.body)) as { name: string; expectedName?: string }
          bodies.push(rename)
          if (rename.name === 'Beretning') {
            // The server's write waits; the browser gives up on it (an abort rejects only the client's promise).
            heldWrite = new Promise<void>((resolve) => { releaseWrite = resolve }).then(() => { serverRename(rename) })
            return new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
            })
          }
          return Response.json(serverRename(rename))
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    render(<DocumentWorkspace {...reopened} extractionSchema={null} persistedExtraction={null} automaticRenameTimeoutMs={1_000} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    generateFirstTemplate()
    // Generating moves the workflow on: the rail returns to the chat, and the template is opened again to see it.
    openRailView('Template')

    fireEvent.click(await screen.findByRole('button', { name: 'Rename template Beretning' }))
    await waitFor(() => expect(bodies.map(({ name }) => name)).toEqual(['Beretning']))
    fireEvent.change(screen.getByLabelText('Template name for Beretning'), { target: { value: 'Custom' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save template name' }))
    // After the time limit the manual rename goes out and the server applies it at once.
    await waitFor(() => expect(bodies.map(({ name }) => name)).toEqual(['Beretning', 'Custom']), { timeout: 3_000 })
    expect(await screen.findByRole('heading', { name: 'Custom' })).toBeInTheDocument()
    expect(serverName).toBe('Custom')

    // The abandoned write now reaches the server's database.
    releaseWrite!()
    await heldWrite
    expect(serverName).toBe('Custom')
    expect(bodies).toEqual([
      { projectContextId: reopened.projectContextId, name: 'Beretning', expectedName: 'Extraction Template' },
      { projectContextId: reopened.projectContextId, name: 'Custom' },
    ])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(screen.getByRole('heading', { name: 'Custom' })).toBeInTheDocument()
  })

  it('saves a template generated from excerpts with its declaration, and the reopened workspace shows it beside that source only', async () => {
    const excerpted = {
      complete: false, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }],
      sourceRepresentationRevisionId: reopened.sourceRepresentationId,
    }
    const notice = 'Suggested from excerpts: the middle of page 1 was not read (4,040 of 50,040 characters).'
    const written: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/markdown')) return new Response('# Beretning')
        if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
        if (url.endsWith('/api/generate_schema'))
          return Response.json({ template: { _description: 'One site record.', site: 'string' }, raw: '{}', pages: 1, sourceCoverage: excerpted })
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>
          written.push(body)
          return Response.json({
            revision: {
              schemaRevisionId: '51000000-0000-4000-8005-000000000030',
              extractionSchemaId: '51000000-0000-4000-8005-000000000031',
              revisionNumber: 1,
              origin: 'suggestion',
              createdAt: '2026-08-09T10:00:00.000Z',
              recordDescription: body.recordDescription,
              recordScope: (body as { recordScope?: string }).recordScope ?? null,
              schemaNodes: body.schemaNodes,
            },
          }, { status: 201 })
        }
        if (url.startsWith('/api/schema-revisions?')) return Response.json({ revisions: [] })
        if (url.startsWith('/api/model-operations?')) return Response.json({ operations: [] })
        if (url.startsWith('/api/extraction-schemas/') && init?.method === 'PATCH')
          return renamedSchema(url, init)
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    const generated = render(<DocumentWorkspace {...reopened} extractionSchema={null} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    generateFirstTemplate()
    // Generating moves the workflow on: the rail returns to the chat, and the template is opened again to see it.
    openRailView('Template')

    expect(await screen.findByText(notice)).toBeInTheDocument()
    expect(written.map((body) => body.sourceCoverage)).toEqual([excerpted])
    expect(await screen.findByRole('heading', { name: 'Beretning' })).toBeInTheDocument()
    generated.unmount()

    const saved = written[0] as { recordDescription: string; schemaNodes: SchemaNode[] }
    const workspace = (sourceRepresentationId: string) => (
      <DocumentWorkspace
        {...reopened}
        sourceRepresentationId={sourceRepresentationId}
        extractionSchema={{
          extractionSchemaId: '51000000-0000-4000-8005-000000000031',
          name: 'Extraction Template',
          schemaRevisionId: '51000000-0000-4000-8005-000000000030',
          revisionNumber: 1,
          recordDescription: saved.recordDescription,
          recordScope: null,
          schemaNodes: saved.schemaNodes,
          sourceCoverage: excerpted as NonNullable<typeof reopened.extractionSchema>['sourceCoverage'],
        }}
        persistedExtraction={null}
      />
    )
    const view = render(workspace(reopened.sourceRepresentationId))
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    expect(await screen.findByText(notice)).toBeInTheDocument()

    // Another Source Document of the project shares the schema, not the declaration.
    view.rerender(workspace('51000000-0000-4000-8002-0000000000ff'))
    await waitFor(() => expect(screen.queryByText(notice)).not.toBeInTheDocument())
  })

  it('keeps cancelled fields and historical previews non-mutating until explicit creation', async () => {
    const currentRevisionId = '51000000-0000-4000-8005-000000000020'
    const historicalRevisionId = '51000000-0000-4000-8005-000000000019'
    const currentNodes: SchemaNode[] = [{ id: 'current-field', name: 'current_field', type: 'string' }]
    const historicalNodes: SchemaNode[] = [
      {
        id: 'stable-group',
        name: 'historical_group',
        type: 'object',
        children: [{ id: 'stable-leaf', name: 'historical_leaf', type: 'number' }],
      },
      { id: 'stable-title', name: 'historical_title', type: 'string' },
    ]
    const requests: Array<{ url: string; method?: string; body?: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        requests.push({ url, method, body })
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/markdown')) return new Response('# Beretning')
        if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
        if (url.startsWith('/api/schema-revisions?')) {
          return Response.json({
            revisions: [
              {
                schemaRevisionId: currentRevisionId,
                extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
                revisionNumber: 2,
                origin: 'researcher-edit',
                createdAt: '2026-08-09T10:01:00.000Z',
                recordScope: 'document',
                stabilisedAt: null,
                summary: 'Current template',
              },
              {
                schemaRevisionId: historicalRevisionId,
                extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
                revisionNumber: 1,
                origin: 'suggestion',
                createdAt: '2026-08-09T10:00:00.000Z',
                recordScope: 'document',
                stabilisedAt: null,
                summary: 'Initial template',
              },
            ],
          })
        }
        if (url.startsWith(`/api/schema-revisions/${historicalRevisionId}?`)) {
          return Response.json({
            revision: {
              schemaRevisionId: historicalRevisionId,
              extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
              revisionNumber: 1,
              origin: 'suggestion',
              createdAt: '2026-08-09T10:00:00.000Z',
              stabilisedAt: null,
              recordDescription: 'One historical record.',
              recordScope: 'document',
              schemaNodes: historicalNodes,
            },
          })
        }
        if (url === '/api/schema-revisions' && method === 'POST') {
          const request = body as { expectedRevisionNumber: number; recordDescription: string; schemaNodes: unknown[] }
          return Response.json({
            revision: {
              schemaRevisionId: request.expectedRevisionNumber === 2
                ? '51000000-0000-4000-8005-000000000021'
                : '51000000-0000-4000-8005-000000000022',
              extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
              revisionNumber: request.expectedRevisionNumber + 1,
              origin: 'researcher-edit',
              createdAt: '2026-08-09T10:02:00.000Z',
              stabilisedAt: null,
              recordDescription: request.recordDescription,
              recordScope: (request as { recordScope?: string }).recordScope ?? 'document',
              schemaNodes: request.schemaNodes,
            },
          }, { status: 201 })
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    render(<DocumentWorkspace
      {...reopened}
      persistedExtraction={null}
      extractionSchema={{
        ...reopened.extractionSchema!,
        schemaRevisionId: currentRevisionId,
        revisionNumber: 2,
        schemaNodes: currentNodes,
      }}
    />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: 'Template actions' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'History' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Template actions' }))

    fireEvent.click(screen.getByRole('button', { name: '+ Add field' }))
    fireEvent.change(screen.getByPlaceholderText('field_name'), { target: { value: 'unsaved field' } })
    fireEvent.keyDown(screen.getByPlaceholderText('field_name'), { key: 'Escape' })
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Template actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'History' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Template history' })).getByRole('button', { name: /Revision 1/ }))

    expect(await screen.findByText('historical_group')).toBeInTheDocument()
    expect(screen.getByText('historical_title')).toBeInTheDocument()
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: '+ Add field' })).not.toBeInTheDocument()

    fireEvent.click(
      screen.getByRole('button', { name: 'Create Current Template Revision' }),
    )

    await waitFor(() => expect(requests.filter((request) => request.method === 'POST')).toHaveLength(1))
    const getIndex = requests.findIndex((request) =>
      request.url.startsWith(`/api/schema-revisions/${historicalRevisionId}?`),
    )
    const postRequests = requests.filter((request) => request.method === 'POST')
    expect(getIndex).toBeGreaterThan(-1)
    expect(requests.indexOf(postRequests[0])).toBeGreaterThan(getIndex)
    expect((postRequests[0].body as { expectedRevisionNumber: number }).expectedRevisionNumber).toBe(2)
    expect(postRequests[0].body).toEqual({
      projectContextId: reopened.projectContextId,
      extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
      expectedRevisionNumber: 2,
      recordDescription: 'One historical record.',
      schemaNodes: historicalNodes,
      // Restored content is not the current suggestion's: the new revision records no source declaration.
      sourceCoverage: null,
    })
    expect(screen.getByText('historical_group')).toBeInTheDocument()
    expect(screen.getByText('historical_title')).toBeInTheDocument()
    expect(screen.queryByText('unsaved_field')).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText('field_name')).not.toBeInTheDocument()
  })

  it('flushes edits before clearing, then regenerates onto the existing template', async () => {
    const savedRevisionId = '51000000-0000-4000-8005-000000000012'
    const regeneratedRevisionId = '51000000-0000-4000-8005-000000000013'
    const schemaPosts: Array<{
      extractionSchemaId: string
      expectedRevisionNumber: number
      recordDescription: string
      schemaNodes: SchemaNode[]
    }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/markdown')) return new Response('# Beretning')
        if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
        if (url.endsWith('/api/generate_schema')) {
          return Response.json({
            template: { _description: 'A regenerated place record.', locality: 'string' },
            raw: '{}',
            pages: 1,
          })
        }
        if (url.startsWith('/api/schema-revisions?')) return Response.json({ revisions: [] })
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const request = JSON.parse(String(init.body)) as typeof schemaPosts[number]
          schemaPosts.push(request)
          return Response.json({
            revision: {
              schemaRevisionId: request.expectedRevisionNumber === 1
                ? savedRevisionId
                : regeneratedRevisionId,
              extractionSchemaId: request.extractionSchemaId,
              revisionNumber: request.expectedRevisionNumber + 1,
              origin: 'researcher-edit',
              createdAt: '2026-08-14T10:00:00.000Z',
              stabilisedAt: null,
              recordDescription: request.recordDescription,
              recordScope: (request as { recordScope?: string }).recordScope ?? 'document',
              schemaNodes: request.schemaNodes,
            },
          }, { status: 201 })
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )

    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: '+ Add field' }))
    fireEvent.change(screen.getByPlaceholderText('field_name'), { target: { value: 'locality' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(screen.getByRole('button', { name: 'Template actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear template' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Clear current template' })).getByRole('button', { name: 'Clear template' }))

    fireEvent.click(await screen.findByRole('button', { name: 'Generate template' }))

    await waitFor(() => expect(schemaPosts).toHaveLength(2), { timeout: 2_000 })
    expect(schemaPosts[0]).toMatchObject({
      extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
      expectedRevisionNumber: 1,
    })
    expect(schemaPosts[1]).toMatchObject({
      extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
      expectedRevisionNumber: 2,
    })
  })

  it('hydrates the Extraction Template and Extraction Result', async () => {
    await renderReopened()

    // The chat's schema line counts the fields derived from the reopened template.
    expect(screen.getByRole('button', { name: /^Open template: 1 field\b/ })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: RUN_EXTRACTION }),
    ).toBeInTheDocument()
  })

  it('uses the active Source Document for model edits after a workspace switch', async () => {
    const nextSourceRepresentationId =
      '51000000-0000-4000-8002-000000000099'
    let requestedSourceRepresentationId: FormDataEntryValue | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source'))
          return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown'))
          return Promise.resolve(new Response('# Beretning'))
        if (url.endsWith('/edit_schema')) {
          const form = init?.body as FormData
          requestedSourceRepresentationId = form.get(
            'source_representation_revision_id',
          )
          return Promise.resolve(
            Response.json({ status: 'refused', message: 'No edit.' }),
          )
        }
        if (url.startsWith('/api/schema-revisions?'))
          return Promise.resolve(Response.json({ revisions: [] }))
        return Promise.resolve(new Response('pdf'))
      }),
    )
    const { rerender } = render(
      <DocumentWorkspace {...reopened} persistedExtraction={null} />,
    )
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )

    rerender(
      <DocumentWorkspace
        {...reopened}
        sourceRepresentationId={nextSourceRepresentationId}
        pdfUrl={`/sources/${nextSourceRepresentationId}/pdf`}
        markdownUrl={`/sources/${nextSourceRepresentationId}/markdown`}
        parsedDocumentUrl={`/sources/${nextSourceRepresentationId}/source`}
        persistedExtraction={null}
      />,
    )
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    openRailView('Template')
    const input = chatInput()
    fireEvent.change(input, { target: { value: 'Rename place' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await screen.findByText('Request refused: No edit.')).toBeVisible()
    expect(requestedSourceRepresentationId).toBe(
      nextSourceRepresentationId,
    )
  })

  // The tab strip's Run is the only run (decision 03); the Results tab no longer offers a second surface to test.
  it('waits for a dirty template save before starting an Article rerun from the tab strip', async () => {
    const savedSchemaRevisionId = '51000000-0000-4000-8005-000000000099'
    let resolveExtraction!: (response: Response) => void
    const extractionResponse = new Promise<Response>((resolve) => {
      resolveExtraction = resolve
    })
    const extractionRequests: Array<{ strategy?: string; schemaRevisionId?: string }> = []
    const cancellationRequests: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const request = JSON.parse(String(init.body)) as {
            recordDescription: string
            schemaNodes: SchemaNode[]
          }
          return Promise.resolve(Response.json({
            revision: {
              schemaRevisionId: savedSchemaRevisionId,
              extractionSchemaId: reopened.extractionSchema!.extractionSchemaId,
              revisionNumber: 2,
              origin: 'researcher-edit',
              createdAt: '2026-08-12T00:00:00.000Z',
              stabilisedAt: null,
              recordDescription: request.recordDescription,
              recordScope: (request as { recordScope?: string }).recordScope ?? 'document',
              schemaNodes: request.schemaNodes,
            },
          }, { status: 201 }))
        }
        if (url.startsWith('/api/extractions/') && init?.method === 'DELETE') {
          cancellationRequests.push(url)
          return Promise.resolve(new Response(null, { status: 204 }))
        }
        if (url.endsWith('/api/extractions')) {
          extractionRequests.push(JSON.parse(String(init?.body)) as { strategy?: string; schemaRevisionId?: string })
          return extractionResponse
        }
        return Promise.resolve(new Response('# Beretning'))
      }),
    )
    render(<DocumentWorkspace {...reopened} />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: 'Edit place' }))
    fireEvent.change(screen.getByPlaceholderText('field_name'), { target: { value: 'location' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const run = screen.getByRole('button', { name: RUN_EXTRACTION })
    fireEvent.click(run)
    fireEvent.click(run)
    await waitFor(() => expect(run).toBeDisabled())

    await waitFor(() => expect(extractionRequests).toHaveLength(1))
    expect(extractionRequests[0]).toEqual(expect.objectContaining({
      strategy: 'ARTICLE',
      schemaRevisionId: savedSchemaRevisionId,
      startPage: 1,
    }))

    resolveExtraction(Response.json({
      extractionId: '51000000-0000-4000-8006-000000000011',
      sourceDocumentId: '51000000-0000-4000-8001-000000000001',
      sourceRepresentationRevisionId: reopened.sourceRepresentationId,
      schemaRevisionId: savedSchemaRevisionId,
      strategy: 'ARTICLE', executionStatus: 'COMPLETED', finalizedReview: null, requestedSettings: { article: REFERENCE_ARTICLE }, requestedModels: null, batchExtractionId: null,
      createdAt: '2026-08-10T00:00:00.000Z' }))
    expect(
      await screen.findByText(
        'Extraction complete — saved values are ready to review.',
      ),
    ).toBeVisible()
    expect(extractionRequests).toHaveLength(1)
    expect(cancellationRequests).toEqual([])
  })


  it('navigates a long document with the keyboard and offers no sample controls', async () => {
    getDocument.mockReturnValueOnce({
      promise: Promise.resolve({ numPages: 120 }),
      destroy: destroyLoadingTask,
    })
    await renderReopened()
    const toggle = screen.getByRole('button', { name: 'Page thumbnails' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    const navigation = within(await screen.findByRole('navigation', { name: 'Page navigation' }))
    const firstPage = navigation.getByRole('button', { name: 'Go to page 1' })
    expect(navigation.getAllByRole('button', { name: /^Go to page/ })[0]!.querySelector('canvas')).toBeInTheDocument()
    // The mocked document has no getPage, so the thumbnail render fails and the card stays blank.
    await waitFor(() => expect(firstPage.querySelector('canvas')).toHaveAttribute('data-thumbnail', 'unavailable'))
    firstPage.focus()
    fireEvent.keyDown(firstPage, { key: 'End' })
    const lastPage = navigation.getByRole('button', { name: 'Go to page 120' })
    expect(lastPage).toHaveFocus()
    expect(lastPage).toHaveAttribute('aria-current', 'page')
    expect(firstPage).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(lastPage, { key: 'ArrowUp' })
    expect(navigation.getByRole('button', { name: 'Go to page 119' })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    expect(firstPage).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Select sample pages' })).not.toBeInTheDocument()
    expect(navigation.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByText(/admitted samples/)).not.toBeInTheDocument()
    fireEvent.keyDown(firstPage, { key: 'Escape' })
    expect(screen.queryByRole('navigation', { name: 'Page navigation' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Page thumbnails' })).toHaveFocus()
  })

  it('with the unified Catalog enabled, a Catalog start offers no recipe and submits the unified method', async () => {
    const before = saved.state
    saved.state = { ...(before as Extract<typeof before, { status: 'ready' }>), }
    try {
      const extractionRequests: Array<Record<string, unknown>> = []
      vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
        if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
        if (url === '/api/schema-revisions' && init?.method === 'POST') return Promise.resolve(appendRevision(init))
        if (url.endsWith('/api/extractions')) {
          extractionRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          return Promise.resolve(Response.json({ error: { code: 'method_changed', message: 'Stale.' } }, { status: 409 }))
        }
        return Promise.resolve(new Response('pdf'))
      }))
      render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      fireEvent.change(screen.getByLabelText('Record scope'), { target: { value: 'records' } })
      expect(screen.queryByLabelText('Boundaries')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      // The stub refuses every run as method_changed: the click re-reads the saved method and retries once.
      await waitFor(() => expect(extractionRequests).toHaveLength(2))
      for (const request of extractionRequests) {
        expect(request).toMatchObject({ strategy: 'CATALOG', method: { models: null, settings: { reader: 'vision-v1' } } })
        expect(request).not.toHaveProperty('catalogRecipe')
      }
      expect(await screen.findByText('Your saved settings changed. Run again.')).toBeInTheDocument()
    } finally {
      saved.state = before
    }
  })

  describe('Results-tab run action after a Catalog attempt', () => {
    // Every Results-tab run action posts the schema's saved Article/Catalog
    // scope with the toolbar's one-shot boundaries: after a Catalog run the
    // schema stays a Catalog and boundaries return to Model discovery — unless
    // the run failed, which repeats that attempt's recipe.
    const catalogAttempts: Record<'FAILED' | 'SUCCEEDED', ExtractionAttempt> = {
      FAILED: {
        extractionId: '51000000-0000-4000-8006-000000000041',
        sourceDocumentId: '51000000-0000-4000-8001-000000000001',
        sourceRepresentationRevisionId: reopened.sourceRepresentationId,
        schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
        strategy: 'CATALOG', executionStatus: 'FAILED', finalizedReview: null, requestedSettings: { unified: { defaults: 12 } }, requestedModels: null, batchExtractionId: null,
        createdAt: '2026-08-12T00:00:00.000Z' },
      SUCCEEDED: {
        extractionId: '51000000-0000-4000-8006-000000000042',
        sourceDocumentId: '51000000-0000-4000-8001-000000000001',
        sourceRepresentationRevisionId: reopened.sourceRepresentationId,
        schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
        strategy: 'CATALOG', executionStatus: 'COMPLETED', finalizedReview: null, requestedSettings: { unified: { defaults: 12 } }, requestedModels: null, batchExtractionId: null,
        createdAt: '2026-08-12T00:00:00.000Z' },
    }

    /** The exact body a run from this workspace posts for a toolbar selection. Choosing Catalog on the reopened Article
     *  schema saved revision 2, and every Catalog run here runs it. */
    const posted = (strategy: 'ARTICLE' | 'CATALOG') => ({
      id: expect.any(String),
      sourceRepresentationRevisionId: reopened.sourceRepresentationId,
      startPage: 1,
      schemaRevisionId: strategy === 'CATALOG' ? appendedRevisionId(2) : reopened.extractionSchema!.schemaRevisionId,
      strategy,
      method: { models: null, settings: { reader: 'vision-v1' } },
    })

    /** Answers every run with a terminal attempt of the posted strategy and keeps each request body. */
    function stubRuns(outcome: 'FAILED' | 'SUCCEEDED') {
      const bodies: Array<{ id: string; strategy: 'ARTICLE' | 'CATALOG'; schemaRevisionId: string }> = []
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?'))
            return Promise.resolve(Response.json({ revisions: [] }))
          if (url === '/api/schema-revisions' && init?.method === 'POST')
            return Promise.resolve(appendRevision(init))
          if (url.endsWith('/api/extractions') && init?.method === 'POST') {
            const body = JSON.parse(String(init.body)) as { id: string; strategy: 'ARTICLE' | 'CATALOG'; schemaRevisionId: string }
            bodies.push(body)
            return Promise.resolve(Response.json(
              { ...catalogAttempts[outcome], extractionId: body.id, strategy: body.strategy, schemaRevisionId: body.schemaRevisionId },
              { status: 201 },
            ))
          }
          return Promise.resolve(new Response('pdf'))
        }),
      )
      return bodies
    }

    async function renderWorkspace(persistedExtraction: DocumentWorkspaceProps['persistedExtraction'],options:Partial<DocumentWorkspaceProps>={}) {
      render(<DocumentWorkspace {...reopened} persistedExtraction={persistedExtraction} {...options} />)
      await waitFor(() =>
        expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
      )
    }

    /** Saves Catalog and starts a run from the toolbar; acknowledging it resets the one-shot boundaries, unless it
     *  failed. The schema stays a Catalog. */
    async function runCatalogFromToolbar(bodies: unknown[]) {
      fireEvent.change(screen.getByLabelText('Record scope'), { target: { value: 'records' } })
      expect(screen.getByRole('button', { name: RUN_EXTRACTION }))
        .toHaveAttribute('title', expect.stringMatching(/^Find the catalogue entries and extract one record per entry/))
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      await waitFor(() => expect(bodies).toHaveLength(1))
      expect(bodies[0]).toEqual(posted('CATALOG'))
      expect(screen.queryByLabelText('Boundaries')).not.toBeInTheDocument()
      expect(screen.getByLabelText('Record scope')).toHaveValue('records')
    }

    /** The one run (decision 03): the tab strip's, titled for the schema's strategy (decision 05). Results, opened,
     *  offers no run of its own. */
    function tabStripRun(strategy: 'ARTICLE' | 'CATALOG') {
      openRailView('Results')
      expect(screen.queryByRole('button', { name: /^Run (Article |Catalog )?extraction/ })).not.toBeInTheDocument()
      const run = screen.getByRole('button', { name: RUN_EXTRACTION })
      expect(run).toHaveAttribute('title', expect.stringMatching(strategy === 'CATALOG'
        ? /^Find the catalogue entries and extract one record per entry/
        : /^Extract one record from the whole document/))
      return run
    }

    it('titles and posts the template\'s Catalog after a Catalog run that succeeds', async () => {
      const bodies = stubRuns('SUCCEEDED')
      await renderWorkspace(null)
      await runCatalogFromToolbar(bodies)
      // Results is already open when the run completes.
      expect(await screen.findByText('Extraction complete — saved values are ready to review.')).toBeVisible()
      expect(screen.queryByRole('dialog', { name: 'Extraction finished' })).not.toBeInTheDocument()

      expect(screen.queryByLabelText('Boundaries')).not.toBeInTheDocument()
      fireEvent.click(tabStripRun('CATALOG'))
      await waitFor(() => expect(bodies).toHaveLength(2))
      expect(bodies[1]).toEqual(posted('CATALOG'))
    })


    it('titles and posts the template\'s Article after reopening a completed Catalog attempt', async () => {
      const bodies = stubRuns('SUCCEEDED')
      await renderWorkspace({
        ...catalogAttempts.SUCCEEDED,
        sourceRepresentation: reopened.persistedExtraction!.sourceRepresentation,
        extractionSchema: reopened.persistedExtraction!.extractionSchema,
      })
      expect(screen.getByLabelText('Record scope')).toHaveValue('document')

      const run = tabStripRun('ARTICLE')
      // Results shows the reopened Catalog attempt's saved values, not an empty workspace.
      expect(await screen.findByText('Elmbrooke')).toBeVisible()
      fireEvent.click(run)
      await waitFor(() => expect(bodies).toHaveLength(1))
      expect(bodies[0]).toEqual(posted('ARTICLE'))
    })

    it('shows only the newly admitted Article values after a Catalog, even when an old read finishes late', async () => {
      const bodies=stubRuns('SUCCEEDED')
      const previousFetch=vi.mocked(fetch).getMockImplementation()!
      const admission=Promise.withResolvers<Response>(),oldRead=Promise.withResolvers<Response>(),newValues=Promise.withResolvers<Response>()
      const oldId=catalogAttempts.SUCCEEDED.extractionId
      const onExtractionAdmitted=vi.fn()
      let holdOld=false,oldInFlight=false,newId=''
      vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{
        const url=String(input)
        if(url==='/api/extractions'&&init?.method==='POST') {
          const response=await previousFetch(input,init)
          const attempt=await response.json()
          newId=attempt.extractionId
          return admission.promise
        }
        if(holdOld&&url===`/api/extractions/${oldId}/durable`){oldInFlight=true;return oldRead.promise}
        if(newId&&url.startsWith(`/api/extractions/${newId}/durable/values`))return newValues.promise
        if(newId&&url===`/api/extractions/${newId}/durable`)return durableRead(url,'PAUSED')!
        return previousFetch(input,init)
      }))
      await renderWorkspace({...catalogAttempts.SUCCEEDED,
        sourceRepresentation:reopened.persistedExtraction!.sourceRepresentation,
        extractionSchema:reopened.persistedExtraction!.extractionSchema},{routeExtractionId:oldId,onExtractionAdmitted})
      const run=tabStripRun('ARTICLE')
      expect(await screen.findByText('Elmbrooke')).toBeVisible()
      holdOld=true
      fireEvent(window,new Event('focus'))
      await waitFor(()=>expect(oldInFlight).toBe(true))
      fireEvent.click(run)
      await waitFor(()=>expect(bodies).toHaveLength(1))
      await waitFor(()=>expect(newId).not.toBe(''))
      expect(bodies[0]).toEqual(posted('ARTICLE'))
      expect(newId).not.toBe(oldId)
      admission.resolve(Response.json({...catalogAttempts.SUCCEEDED,extractionId:newId,strategy:'ARTICLE',
        schemaRevisionId:reopened.extractionSchema!.schemaRevisionId,executionStatus:'RUNNING'},{status:201}))
      expect(await screen.findByText('Loading saved extraction results…')).toBeVisible()
      expect(onExtractionAdmitted).toHaveBeenCalledExactlyOnceWith(newId,oldId)
      expect(screen.queryByText('Elmbrooke')).not.toBeInTheDocument()
      await act(async()=>{oldRead.resolve(durableRead(`/api/extractions/${oldId}/durable`)!);await oldRead.promise})
      expect(screen.queryByText('Elmbrooke')).not.toBeInTheDocument()
      const page=await durableRead(`/api/extractions/${newId}/durable/values`)!.json()
      page.values[0]={...page.values[0],id:'new-title',fieldId:'title',path:['records',0,'title'],
        node:{id:'title',name:'title',type:'string'},modelValue:'Current article metadata'}
      await act(async()=>{newValues.resolve(Response.json(page));await newValues.promise})
      expect(await screen.findByText('Current article metadata')).toBeVisible()
      expect(screen.queryByText('Elmbrooke')).not.toBeInTheDocument()
      expect(screen.getByRole('button',{name:'Resume extraction'})).toBeVisible()
    })

    it('History opens the routed Extraction again after an unrouted run showed the new one', async () => {
      const bodies = stubRuns('SUCCEEDED')
      const previousFetch = vi.mocked(fetch).getMockImplementation()!
      const oldId = catalogAttempts.SUCCEEDED.extractionId, onOpenExtraction = vi.fn()
      const sourceDocumentId = catalogAttempts.SUCCEEDED.sourceDocumentId
      const listed = (extractionId: string, createdAt: string) => ({ extractionId, createdAt, status: 'COMPLETED', strategy: 'CATALOG',
        batchExtractionId: null, sourceRevisionNumber: 1, currentSource: true, finalizations: [], pendingSchemaRevision: null,
        schemaRevisions: [{ schemaRevisionId: reopened.extractionSchema!.schemaRevisionId, revisionNumber: 1 }] })
      vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => String(input).endsWith(`/source-documents/${sourceDocumentId}/history`)
        ? Promise.resolve(Response.json({ truncated: false, extractions: [listed(bodies[0]!.id, '2026-08-13T00:00:00.000Z'), listed(oldId, '2026-08-12T00:00:00.000Z')] }))
        : previousFetch(input, init)))
      await renderWorkspace({ ...catalogAttempts.SUCCEEDED, sourceRepresentation: reopened.persistedExtraction!.sourceRepresentation,
        extractionSchema: reopened.persistedExtraction!.extractionSchema }, { sourceDocumentId, onOpenExtraction })
      fireEvent.click(tabStripRun('ARTICLE'))
      await waitFor(() => expect(bodies).toHaveLength(1))
      expect(await screen.findByText('Elmbrooke')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Open latest' })).not.toBeInTheDocument()
      openRailView('History')
      fireEvent.click(await screen.findByRole('button', { name: /^Open Extraction of / }))
      // The route stays on the reopened Extraction, so nothing navigates: History pins it again.
      expect(onOpenExtraction).toHaveBeenCalledExactlyOnceWith(oldId, undefined)
      openRailView('Results')
      expect(await screen.findByRole('button', { name: 'Open latest' })).toBeVisible()
    })
  })

  describe('the strategy is the template\'s saved record scope', () => {
    /** A workspace whose fetches answer revision writes (kept) and runs (kept, each refused or queued as given). */
    function stubWorkspace(run: (body: Record<string, unknown>) => Response = (body) => Response.json({
      extractionId: body.id,
      sourceDocumentId: '51000000-0000-4000-8001-000000000001',
      sourceRepresentationRevisionId: reopened.sourceRepresentationId,
      schemaRevisionId: body.schemaRevisionId,
      strategy: body.strategy,
      executionStatus: 'COMPLETED',
      finalizedReview: null,
      requestedSettings: { article: REFERENCE_ARTICLE },
      requestedModels: null,
      batchExtractionId: null, createdAt: '2026-08-12T00:00:00.000Z' }, { status: 201 }), headScope = reopened.extractionSchema!.recordScope) {
      const writes: RevisionWrite[] = []
      const runs: Array<Record<string, unknown>> = []
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?'))
            return Promise.resolve(Response.json({ revisions: [] }))
          if (url === '/api/schema-revisions' && init?.method === 'POST')
            return Promise.resolve(appendRevision(init, writes, headScope))
          if (url.endsWith('/api/extractions') && init?.method === 'POST') {
            const body = JSON.parse(String(init.body)) as Record<string, unknown>
            runs.push(body)
            return Promise.resolve(run(body))
          }
          return Promise.resolve(new Response('pdf'))
        }),
      )
      return { writes, runs }
    }

    async function renderWith(extractionSchema: DocumentWorkspaceProps['extractionSchema']) {
      render(<DocumentWorkspace {...reopened} extractionSchema={extractionSchema} persistedExtraction={null} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      // The schema header holds the scope: its view, opened from the chat.
      openRailView('Template')
    }

    it('shows the revision\'s scope, and a legacy revision with none waits for a choice that is saved before Run', async () => {
      const { writes, runs } = stubWorkspace()
      await renderWith({ ...reopened.extractionSchema!, recordScope: null })

      const selector = screen.getByLabelText('Record scope')
      expect(selector).toHaveValue('')
      // The schema header's own choice explains the two scopes; Run points at it.
      expect(screen.getByRole('option', { name: 'One record or many?' })).toBeDisabled()
      expect(screen.getByRole('option', { name: 'One record per document' })).toBeInTheDocument()
      expect(screen.getByRole('option', { name: 'Many records per document' })).toBeInTheDocument()
      // No Run before the scope: the chat asks for it.
      expect(screen.queryByRole('button', { name: RUN_EXTRACTION })).not.toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'One record or many?' })).toBeInTheDocument()
      openRailView('Results')
      // The Results view offers no run of its own (decision 03).
      expect(screen.queryByRole('button', { name: /^Run (Article |Catalog )?extraction/ })).not.toBeInTheDocument()

      openRailView('Template')
      fireEvent.change(selector, { target: { value: 'records' } })
      expect(selector).toHaveValue('records')
      await waitFor(() => expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))

      await waitFor(() => expect(runs).toHaveLength(1))
      expect(writes).toEqual([expect.objectContaining({ expectedRevisionNumber: 1, recordScope: 'records' })])
      expect(runs[0]).toMatchObject({ strategy: 'CATALOG', schemaRevisionId: appendedRevisionId(2) })
      expect(selector).toHaveValue('records')
    })

    it.each(['Save', 'Cancel'] as const)('blocks chat scope choices during an unfinished edit and restores them after %s', async finish => {
      const { writes } = stubWorkspace(undefined, null)
      await renderWith({ ...reopened.extractionSchema!, recordScope: null })
      fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
      fireEvent.change(screen.getByLabelText('What one record is'), { target: { value: 'Kept description.' } })
      const folded = within(screen.getByRole('region', { name: 'One record or many?' }))
      for (const choice of [/^One record per document/, /^Many records per document/]) {
        expect(folded.getByRole('button', { name: choice })).toBeDisabled()
        expect(folded.getByRole('button', { name: choice })).toHaveAccessibleDescription('Save or Cancel the open edit first.')
      }
      expect(folded.getByText('Save or Cancel the open edit first.')).toBeVisible()
      fireEvent.click(railScope().getByRole('button', { name: 'Back to chat' }))
      const choices = within(screen.getByRole('region', { name: 'One record or many?' }))
      const article = choices.getByRole('button', { name: /^One record per document/ })
      const catalog = choices.getByRole('button', { name: /^Many records per document/ })
      for (const choice of [article, catalog]) {
        expect(choice).toBeDisabled()
        expect(choice).toHaveAccessibleDescription('Save or Cancel the open edit first.')
      }
      expect(choices.getByText('Save or Cancel the open edit first.')).toBeVisible()
      fireEvent.click(article)
      fireEvent.keyDown(screen.getByRole('region', { name: 'One record or many?' }), { key: '2' })
      expect(screen.queryByTitle('One record or many? · One record per document')).not.toBeInTheDocument()
      expect(writes).toHaveLength(0)

      openRailView('Template')
      fireEvent.click(screen.getByRole('button', { name: finish }))
      fireEvent.click(railScope().getByRole('button', { name: 'Back to chat' }))
      const enabled = within(screen.getByRole('region', { name: 'One record or many?' }))
      expect(enabled.getByRole('button', { name: /^One record per document/ })).toBeEnabled()
      expect(enabled.getByRole('button', { name: /^Many records per document/ })).toBeEnabled()
      expect(enabled.queryByText('Save or Cancel the open edit first.')).not.toBeInTheDocument()
      fireEvent.click(enabled.getByRole('button', { name: /^One record per document/ }))
      await waitFor(() => expect(writes).toContainEqual(expect.objectContaining({ recordScope: 'document' })))
    })

    it('keeps the scope through a template edit: the append names none and the server keeps the head\'s', async () => {
      const { writes, runs } = stubWorkspace(undefined, 'records')
      await renderWith({ ...reopened.extractionSchema!, recordScope: 'records' })
      expect(screen.getByLabelText('Record scope')).toHaveValue('records')

      openRailView('Template')
      fireEvent.click(screen.getByRole('button', { name: 'Edit place' }))
      fireEvent.change(screen.getByPlaceholderText('field_name'), { target: { value: 'location' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))

      await waitFor(() => expect(runs).toHaveLength(1))
      expect(writes).toHaveLength(1)
      expect(writes[0]).not.toHaveProperty('recordScope')
      expect(runs[0]).toMatchObject({ strategy: 'CATALOG', schemaRevisionId: appendedRevisionId(2) })
      expect(screen.getByLabelText('Record scope')).toHaveValue('records')
    })

    /** Renames the `place` field in the Schema tab: a field edit the 1500 ms debounce holds. */
    function renamePlaceField() {
      openRailView('Template')
      fireEvent.click(screen.getByRole('button', { name: 'Edit place' }))
      fireEvent.change(screen.getByPlaceholderText('field_name'), { target: { value: 'location' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    }

    it('saves a scope change at once, with the pending field edit in the same revision, and shows the save state', async () => {
      const { writes } = stubWorkspace()
      await renderWith(reopened.extractionSchema)
      renamePlaceField()
      // The toolbar and the Schema panel's footer both show the save state.
      expect(screen.getAllByText('Unsaved changes')).toHaveLength(2)
      expect(writes).toHaveLength(0)

      fireEvent.change(screen.getByLabelText('Record scope'), { target: { value: 'records' } })

      // Well inside the debounce: the scope does not wait for it, and it carries the edit.
      await waitFor(() => expect(writes).toHaveLength(1))
      expect(writes[0]).toMatchObject({
        expectedRevisionNumber: 1,
        recordScope: 'records',
        schemaNodes: [expect.objectContaining({ name: 'location' })],
      })
      await waitFor(() => expect(screen.queryAllByText('Unsaved changes')).toHaveLength(0))
      expect(screen.queryAllByText('Saving…')).toHaveLength(0)
      expect(screen.getByLabelText('Record scope')).toHaveValue('records')
    })

    it('shows a failed scope save, refuses Run until Retry saves it, then runs the saved revision', async () => {
      const { writes, runs } = stubWorkspace()
      const answer = vi.mocked(fetch).getMockImplementation()!
      let failNextWrite = true
      vi.mocked(fetch).mockImplementation((input, init) => {
        if (String(input) === '/api/schema-revisions' && init?.method === 'POST' && failNextWrite) {
          failNextWrite = false
          return Promise.resolve(Response.json(
            { error: { code: 'unavailable', message: 'The database is unavailable.' } },
            { status: 503 },
          ))
        }
        return answer(input, init)
      })
      await renderWith(reopened.extractionSchema)
      const run = screen.getByRole('button', { name: RUN_EXTRACTION })

      fireEvent.change(screen.getByLabelText('Record scope'), { target: { value: 'records' } })
      // One alert and one Retry, the toolbar's (reachable with the Schema view hidden); the Schema panel's footer says it
      // as status text.
      const schemaPanel = screen.getByRole('region', { name: 'Template' })
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent(/^Not saved: .*The database is unavailable\.$/)
      expect(schemaPanel).not.toContainElement(alert)
      expect(schemaPanel).not.toContainElement(screen.getByRole('button', { name: 'Retry save' }))
      expect(
        within(schemaPanel).getAllByRole('status')
          .some((status) => /^Not saved: .*The database is unavailable\.$/.test(status.textContent ?? '')),
      ).toBe(true)
      expect(run).toBeDisabled()
      expect(run).toHaveAttribute('title', 'The template is not saved. Retry the save first.')
      expect(screen.getByLabelText('Record scope')).toHaveValue('records')

      fireEvent.click(screen.getByRole('button', { name: 'Retry save' }))
      await waitFor(() => expect(writes).toHaveLength(1))
      expect(writes[0]).toMatchObject({ expectedRevisionNumber: 1, recordScope: 'records' })
      await waitFor(() => expect(run).toBeEnabled())
      expect(screen.queryAllByRole('alert')).toHaveLength(0)

      fireEvent.click(run)
      await waitFor(() => expect(runs).toHaveLength(1))
      expect(runs[0]).toMatchObject({ strategy: 'CATALOG', schemaRevisionId: appendedRevisionId(2) })
    })

    it('starts the pending save when the workspace closes instead of dropping the edit', async () => {
      const { writes } = stubWorkspace()
      render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      renamePlaceField()
      expect(writes).toHaveLength(0)

      cleanup()

      await waitFor(() => expect(writes).toHaveLength(1))
      expect(writes[0]).toMatchObject({ expectedRevisionNumber: 1, schemaNodes: [expect.objectContaining({ name: 'location' })] })
      expect(writes[0]).not.toHaveProperty('recordScope')
    })

    it.each([
      ['record_scope_mismatch', 'The template is saved as a Catalog; refresh to run it.'],
      ['record_scope_required', 'Choose Article or Catalog for this template before it can run.'],
    ])('shows a %s refusal with the server\'s message as a notice, and starts nothing', async (code, message) => {
      const { runs } = stubWorkspace(() => Response.json({ error: { code, message } }, { status: 409 }))
      await renderWith(reopened.extractionSchema)

      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      // The workspace's toast over the PDF says it in the server's own words, without the code.
      const notice = await within(screen.getByRole('region', { name: 'PDF document' })).findByText(message)
      expect(notice.closest('[role="status"]')?.textContent).toBe(message)
      // Only a changed method is retried.
      expect(runs).toHaveLength(1)
      expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
      expect(screen.queryByText(/Extraction failed/)).not.toBeInTheDocument()
    })

    it('the scope chosen before the first template is asked of the suggestion and saved with its first revision', async () => {
      const written: Array<Record<string, unknown>> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Response.json(parsedDocument)
          if (url.endsWith('/markdown')) return new Response('# Beretning')
          if (url.endsWith('/pdf')) return new Response(new Blob(['pdf']))
          if (url.endsWith('/api/generate_schema'))
            return Response.json({ template: { _description: 'One site record.', site: 'string' }, raw: '{}', pages: 1 })
          if (url === '/api/schema-revisions' && init?.method === 'POST') {
            const body = JSON.parse(String(init.body)) as Record<string, unknown>
            written.push(body)
            return Response.json({
              revision: {
                schemaRevisionId: `51000000-0000-4000-8005-0000000000${40 + written.length * 2}`,
                extractionSchemaId: '51000000-0000-4000-8005-000000000041',
                revisionNumber: written.length,
                origin: written.length === 1 ? 'suggestion' : 'researcher-edit',
                createdAt: '2026-08-09T10:00:00.000Z',
                recordDescription: body.recordDescription,
                recordScope: body.recordScope ?? null,
                schemaNodes: body.schemaNodes,
              },
            }, { status: 201 })
          }
          if (url.startsWith('/api/schema-revisions?')) return Response.json({ revisions: [] })
          if (url.startsWith('/api/extraction-schemas/') && init?.method === 'PATCH')
            return renamedSchema(url, init)
          throw new Error(`Unexpected request: ${url}`)
        }),
      )
      await renderWith(null)
      // The scope is chosen in the schema header, which exists once there is a schema.
      expect(screen.queryByLabelText('Record scope')).not.toBeInTheDocument()

      openRailView('Template')
      // The chat asks Article or Catalog before it offers to generate; the suggestion is asked for that scope.
      expect(screen.queryByRole('button', { name: 'Generate template' })).not.toBeInTheDocument()
      generateFirstTemplate('Catalog')
      const generation = await vi.waitFor(() => {
        const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/api/generate_schema'))
        if (!call) throw new Error('No generation request yet.')
        return call
      })
      expect((generation[1]!.body as FormData).get('record_scope')).toBe('records')
      openRailView('Template')
      await waitFor(() => expect(written).toHaveLength(1))
      // The first revision is saved with it: no second revision, and Run follows the template.
      expect(written[0]).toMatchObject({ recordScope: 'records' })
      expect(await screen.findByRole('heading', { name: 'Beretning' })).toBeInTheDocument()
      expect(screen.getByLabelText('Record scope')).toHaveValue('records')
      // Each generation stops at Template ready until the researcher goes on.
      const ready = await screen.findByRole('region', { name: 'Template ready' })
      fireEvent.click(within(ready).getByRole('button', { name: /Continue/ }))
      await waitFor(() => expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled())
      expect(written).toHaveLength(1)
    })
  })

  describe('the next run after a refused or failed one', () => {

    it('a refused admission keeps the saved revision and re-runs under a new ID; an uncertain one reserves its identity for Reconnect', async () => {
      const writes: RevisionWrite[] = []
      const runs: Array<{ id: string; schemaRevisionId: string }> = []
      const reads: string[] = []
      let readable = false
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?'))
            return Promise.resolve(Response.json({ revisions: [] }))
          if (url === '/api/schema-revisions' && init?.method === 'POST')
            return Promise.resolve(appendRevision(init, writes))
          if (url.endsWith('/api/extractions') && init?.method === 'POST') {
            const body = JSON.parse(String(init.body)) as (typeof runs)[number]
            runs.push(body)
            return Promise.resolve(runs.length === 1
              ? Response.json({ error: { code: 'invalid_request', message: 'The run was refused.' } }, { status: 422 })
              : runs.length === 2
                ? new Response('Bad gateway', { status: 502 })
                : Response.json({ ...reopened.persistedExtraction, extractionId: body.id, schemaRevisionId: body.schemaRevisionId }, { status: 201 }))
          }
          if (/^\/api\/extractions\/[^/]+$/.test(url)) {
            const id = url.split('/').at(-1)!
            reads.push(id)
            return Promise.resolve(readable
              ? Response.json({ extraction: { ...runningAttempt(id), executionStatus: 'PAUSED' } })
              : new Response('Bad gateway', { status: 502 }))
          }
          // Reading the uncertain run fails too, so its admission stays unresolved.
          return Promise.resolve(new Response('pdf'))
        }),
      )
      render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())

      openRailView('Template')
      fireEvent.click(screen.getByRole('button', { name: 'Edit place' }))
      fireEvent.change(screen.getByPlaceholderText('field_name'), { target: { value: 'location' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      await waitFor(() => expect(runs).toHaveLength(1))
      expect(writes).toHaveLength(1)
      expect(runs[0]).toMatchObject({ schemaRevisionId: appendedRevisionId(2) })

      // Refused: the revision stays saved, so running again only admits, under a new identity.
      await waitFor(() => expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      await waitFor(() => expect(runs).toHaveLength(2))
      expect(writes).toHaveLength(1)
      expect(runs[1]).toEqual({ ...runs[0], id: expect.not.stringMatching(runs[0]!.id) })

      // Uncertain (the gateway failed, and so does reading it): Reconnect reads the reserved identity.
      openRailView('Results')
      expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      readable = true
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
      await waitFor(() => expect(reads).toHaveLength(2))
      expect(writes).toHaveLength(1)
      expect(runs).toHaveLength(2)
      expect(reads).toEqual([runs[1]!.id, runs[1]!.id])
    })


    it('a superseded refusal refreshes the document and disables Run without hiding the earlier results', async () => {
      const message =
        "This document has been reprocessed. No new Extraction was started. Open the document from the project's Sources list to run on its current source revision. You can continue reviewing this earlier Extraction."
      const posts: unknown[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?'))
            return Promise.resolve(Response.json({ revisions: [] }))
          if (url.endsWith('/api/extractions') && init?.method === 'POST') {
            posts.push(JSON.parse(String(init.body)))
            return Promise.resolve(Response.json(
              { error: { code: 'source_representation_superseded', message } },
              { status: 409 },
            ))
          }
          return Promise.resolve(new Response('pdf'))
        }),
      )
      // What AppFrame swaps in once the second reopen read answers: the same document, no longer current.
      const onSourceSuperseded = vi.fn(() =>
        rerender(<DocumentWorkspace {...reopened} sourceRepresentationCurrent={false} onSourceSuperseded={onSourceSuperseded} />),
      )
      const { rerender } = render(<DocumentWorkspace {...reopened} onSourceSuperseded={onSourceSuperseded} />)
      await waitFor(() =>
        expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
      )
      openRailView('Results')
      expect(screen.getByText('Elmbrooke')).toBeVisible()

      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      await waitFor(() => expect(onSourceSuperseded).toHaveBeenCalledOnce())
      expect(posts).toHaveLength(1)
      expect(screen.getByText('This document has been reprocessed — no new Extraction was started')).toBeVisible()
      expect(screen.getByText('Elmbrooke')).toBeVisible()
      expect(screen.queryByText(/Extraction failed/)).not.toBeInTheDocument()
      const run = screen.getByRole('button', { name: RUN_EXTRACTION })
      expect(run).toBeDisabled()
      expect(run).toHaveAttribute(
        'title',
        'This view shows an Extraction on an earlier Source Representation. Go back to the current one to run a new Extraction.',
      )
      expect(screen.queryByRole('button', { name: /^Run (Article|Catalog) extraction/ })).not.toBeInTheDocument()
    })

    it('a refusal beside an unfinished Extraction says so and opens the one it names', async () => {
      const message = "This document's latest Extraction is unfinished. No new Extraction was started."
      const unfinished = '51000000-0000-4000-8006-000000000009'
      const posts: unknown[] = []
      vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
        if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
        if (url.endsWith('/api/extractions') && init?.method === 'POST') {
          posts.push(JSON.parse(String(init.body)))
          return Promise.resolve(Response.json(
            { error: { code: 'extraction_in_progress', message, details: { extractionId: unfinished } } },
            { status: 409 },
          ))
        }
        return Promise.resolve(new Response('pdf'))
      }))
      const onOpenExtraction = vi.fn()
      render(<DocumentWorkspace {...reopened} onOpenExtraction={onOpenExtraction} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())

      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      expect(await screen.findByText(message)).toBeVisible()
      // A definite refusal: no identity is left reserved, so Run stays offered.
      expect(posts).toHaveLength(1)
      expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: 'Open it' }))
      expect(onOpenExtraction).toHaveBeenCalledWith(unfinished)
      expect(screen.queryByText(message)).not.toBeInTheDocument()
    })

    it.each([
      [{ status: 'loading' } as const],
      [{ status: 'error', message: 'Unavailable.' } as const],
    ])('requires visible destinations before Run and lets the user retry a failed settings read (%o)', async (state) => {
      const ready = saved.state
      saved.state = state
      try {
        const posts: string[] = []
        vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
          if (url.endsWith('/api/extractions')) posts.push(url)
          return Promise.resolve(new Response('pdf'))
        }))
        render(<DocumentWorkspace {...reopened} />)
        await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
        const run = screen.getByRole('button', { name: RUN_EXTRACTION })
        expect(run).toBeDisabled()
        fireEvent.click(run)
        expect(posts).toHaveLength(0)
        expect(saved.refresh).not.toHaveBeenCalled()
        if (state.status === 'error') {
          fireEvent.click(screen.getByRole('button', { name: 'Retry loading models' }))
          expect(saved.refresh).toHaveBeenCalledOnce()
          expect(posts).toHaveLength(0)
        }
      } finally {
        saved.state = ready
      }
    })

    it('a method_changed refusal re-reads the saved settings and retries once, then says so without a failure', async () => {
      const message = 'Your saved extraction settings changed after this summary was shown. Nothing was started; review the updated summary and start again.'
      const posts: unknown[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?'))
            return Promise.resolve(Response.json({ revisions: [] }))
          if (url.endsWith('/api/extractions') && init?.method === 'POST') {
            posts.push(JSON.parse(String(init.body)))
            return Promise.resolve(Response.json({ error: { code: 'method_changed', message } }, { status: 409 }))
          }
          return Promise.resolve(new Response('pdf'))
        }),
      )
      render(<DocumentWorkspace {...reopened} />)
      await waitFor(() =>
        expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
      )

      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      expect(await screen.findByText('Your saved settings changed. Run again.')).toBeInTheDocument()
      expect(posts).toHaveLength(2)
      expect(saved.refresh).toHaveBeenCalledTimes(2)
      expect(screen.queryByText(message)).not.toBeInTheDocument()
      expect(screen.queryByText(/Extraction failed/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
    })

    it('keeps the superseded notice when the refresh moves a plain route to the reprocessed Source Representation', async () => {
      const posts: unknown[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?'))
            return Promise.resolve(Response.json({ revisions: [] }))
          if (url.endsWith('/api/extractions') && init?.method === 'POST') {
            posts.push(JSON.parse(String(init.body)))
            return Promise.resolve(Response.json(
              { error: { code: 'source_representation_superseded', message: 'This document has been reprocessed.' } },
              { status: 409 },
            ))
          }
          return Promise.resolve(new Response('pdf'))
        }),
      )
      // A plain route reopens the head: after a reprocess, that is the new Source Representation, current and
      // with no attempt yet.
      const reprocessedId = '51000000-0000-4000-8002-000000000077'
      const resource = (artifact: 'pdf' | 'markdown' | 'source') =>
        `/api/project-contexts/${reopened.projectContextId}/source-representations/${reprocessedId}/${artifact}`
      const onSourceSuperseded = vi.fn(() =>
        rerender(
          <DocumentWorkspace
            {...reopened}
            sourceRepresentationId={reprocessedId}
            sourceRepresentationCurrent
            pdfUrl={resource('pdf')}
            markdownUrl={resource('markdown')}
            parsedDocumentUrl={resource('source')}
            persistedExtraction={null}
            latestReviewedExtraction={null}
            onSourceSuperseded={onSourceSuperseded}
          />,
        ),
      )
      const { rerender } = render(<DocumentWorkspace {...reopened} onSourceSuperseded={onSourceSuperseded} />)
      await waitFor(() =>
        expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
      )

      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      await waitFor(() => expect(onSourceSuperseded).toHaveBeenCalledOnce())
      await waitFor(() =>
        expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
      )

      expect(posts).toHaveLength(1)
      expect(screen.getByText('This document has been reprocessed — no new Extraction was started')).toBeVisible()
      // The workspace now shows the reprocessed Source Representation, which can be run.
      expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
    })

    it('a notice that outlives the switch stays above the switched document\'s loading cover', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          const durable = durableRead(url)
          if (durable) return Promise.resolve(durable)
          if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
          if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
          if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
          if (url.endsWith('/api/extractions') && init?.method === 'POST')
            return Promise.resolve(Response.json(
              { error: { code: 'source_representation_superseded', message: 'This document has been reprocessed.' } },
              { status: 409 },
            ))
          return Promise.resolve(new Response('pdf'))
        }),
      )
      const reprocessedId = '51000000-0000-4000-8002-000000000078'
      const resource = (artifact: 'pdf' | 'markdown' | 'source') =>
        `/api/project-contexts/${reopened.projectContextId}/source-representations/${reprocessedId}/${artifact}`
      const onSourceSuperseded = vi.fn(() =>
        rerender(
          <DocumentWorkspace {...reopened} sourceRepresentationId={reprocessedId} sourceRepresentationCurrent
            pdfUrl={resource('pdf')} markdownUrl={resource('markdown')} parsedDocumentUrl={resource('source')}
            persistedExtraction={null} latestReviewedExtraction={null} onSourceSuperseded={onSourceSuperseded} />,
        ),
      )
      const { rerender } = render(<DocumentWorkspace {...reopened} onSourceSuperseded={onSourceSuperseded} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      // The reprocessed document's PDF is still loading when the notice shows.
      getDocument.mockReturnValueOnce({ promise: new Promise<{ numPages: number }>(() => {}), destroy: destroyLoadingTask })

      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
      await waitFor(() => expect(onSourceSuperseded).toHaveBeenCalledOnce())
      const cover = await screen.findByRole('status', { name: 'Loading Source Document' })
      const notice = screen.getByText('This document has been reprocessed — no new Extraction was started').closest('[role="status"]')!
      const host = notice.parentElement!
      // Same stacking context (the document section); the notice's host stacks above the loading cover.
      const z = (element: Element) => Number(/(?:^|\s)z-(\d+)(?:\s|$)/.exec(element.className)?.[1] ?? 0)
      expect(cover.className).toMatch(/(^|\s)absolute(\s|$)/)
      expect(z(host)).toBeGreaterThan(z(cover))
      expect(host.closest('section')).toBe(cover.closest('section'))
    })
  })

  describe('Extraction Model Choice', () => {
    const listing = {
      defaults: { fields: 'nuextract', reasoning: 'instruct' },
      models: [
        { key: 'instruct', repo: 'Qwen/Qwen3.8-27B-FP8', roles: ['fields', 'reasoning'], reachable: true, serving: true },
        { key: 'nuextract', repo: 'numind/NuExtract3-FP8', roles: ['fields'], reachable: true, serving: false },
      ],
    }
    const attemptFor = (body: { models?: object }, executionStatus: 'RUNNING' | 'FAILED') => ({
      extractionId: '51000000-0000-4000-8006-000000000031',
      sourceDocumentId: '51000000-0000-4000-8001-000000000001',
      sourceRepresentationRevisionId: reopened.sourceRepresentationId,
      schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
      strategy: 'ARTICLE', requestedModels: body.models ?? null, requestedSettings: { article: REFERENCE_ARTICLE }, executionStatus,
      finalizedReview: null, batchExtractionId: null, createdAt: '2026-08-12T00:00:00.000Z',
    })
    function stubFetch(models: () => Response, executionStatus: 'RUNNING' | 'FAILED') {
      const extractionRequests: Array<{ models?: object }> = []
      const modelReads: string[] = []
      let acknowledged: ReturnType<typeof attemptFor> | null = null
      vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
        if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
        if (url.endsWith('/api/extraction-models')) {
          modelReads.push(url)
          return Promise.resolve(models())
        }
        if (url.endsWith('/api/extractions') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { models?: object }
          extractionRequests.push(body)
          acknowledged = attemptFor(body, executionStatus)
          return Promise.resolve(Response.json(acknowledged, { status: 201 }))
        }
        if (url.startsWith('/api/extractions/') && acknowledged)
          return Promise.resolve(Response.json({ extraction: acknowledged, pendingReviewDecisions: null }))
        return Promise.resolve(new Response('pdf'))
      }))
      return { extractionRequests, modelReads }
    }

    it('offers no per-run model choice: the run carries none and the header lists no models', async () => {
      const { extractionRequests, modelReads } = stubFetch(() => Response.json(listing), 'FAILED')
      render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
      await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
      expect(screen.queryByLabelText('Field model')).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Reasoning model')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))

      await waitFor(() => expect(extractionRequests).toHaveLength(1))
      expect(extractionRequests[0]).not.toHaveProperty('models')
      expect(modelReads).toHaveLength(0)
    })
  })

  it('abandons a pending run when the active Source Document changes', async () => {
    const nextSourceRepresentationId =
      '51000000-0000-4000-8002-000000000099'
    const save = Promise.withResolvers<Response>()
    const extractionRequests: unknown[] = []
    let savedDefinition:
      | { recordDescription: string; schemaNodes: SchemaNode[] }
      | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source'))
          return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown'))
          return Promise.resolve(new Response('# Beretning'))
        if (url.startsWith('/api/schema-revisions?'))
          return Promise.resolve(Response.json({ revisions: [] }))
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          savedDefinition = JSON.parse(String(init.body)) as {
            recordDescription: string
            schemaNodes: SchemaNode[]
          }
          return save.promise
        }
        if (url.endsWith('/api/extractions')) {
          extractionRequests.push(JSON.parse(String(init?.body)))
          return Promise.resolve(new Response(null, { status: 202 }))
        }
        return Promise.resolve(new Response('pdf'))
      }),
    )
    const mounted = render(
      <DocumentWorkspace {...reopened} persistedExtraction={null} />,
    )
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: 'Edit place' }))
    fireEvent.change(screen.getByPlaceholderText('field_name'), {
      target: { value: 'location' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
      screen.getByRole('button', { name: RUN_EXTRACTION }),
    )
    await waitFor(() => expect(savedDefinition).not.toBeNull())

    mounted.rerender(
      <DocumentWorkspace
        {...reopened}
        sourceRepresentationId={nextSourceRepresentationId}
        pdfUrl={`/sources/${nextSourceRepresentationId}/pdf`}
        markdownUrl={`/sources/${nextSourceRepresentationId}/markdown`}
        parsedDocumentUrl={`/sources/${nextSourceRepresentationId}/source`}
        persistedExtraction={null}
      />,
    )
    save.resolve(
      Response.json(
        {
          revision: {
            schemaRevisionId: '51000000-0000-4000-8005-000000000099',
            extractionSchemaId:
              reopened.extractionSchema!.extractionSchemaId,
            revisionNumber: 2,
            origin: 'researcher-edit',
            createdAt: '2026-08-12T00:00:00.000Z',
            stabilisedAt: null,
            recordDescription: savedDefinition!.recordDescription,
            recordScope: 'document',
            schemaNodes: savedDefinition!.schemaNodes,
          },
        },
        { status: 201 },
      ),
    )

    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    await Promise.resolve()
    expect(extractionRequests).toEqual([])
  })

  it('does not restore an old running Extraction after switching Source Documents', async () => {
    const nextSourceDocumentId =
      '51000000-0000-4000-8001-000000000099'
    const nextSourceRepresentationId =
      '51000000-0000-4000-8002-000000000099'
    const runningAttempt = {
      extractionId: '51000000-0000-4000-8006-000000000099',
      sourceDocumentId: nextSourceDocumentId,
      sourceRepresentationRevisionId: nextSourceRepresentationId,
      schemaRevisionId: reopened.persistedExtraction!.schemaRevisionId,
      strategy: 'CATALOG' as const,
      executionStatus: 'RUNNING' as const,
      finalizedReview: null,
      requestedSettings: { unified: { defaults: 12 } },
      requestedModels: null,
      batchExtractionId: null,
      createdAt: reopened.persistedExtraction!.createdAt }
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        // Only the other document's run is running; this document's own Extraction stays completed.
        const durable = durableRead(url, url.includes(runningAttempt.extractionId) ? 'RUNNING' : 'COMPLETED')
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source'))
          return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown'))
          return Promise.resolve(new Response('# Beretning'))
        if (url.startsWith('/api/schema-revisions?'))
          return Promise.resolve(Response.json({ revisions: [] }))
        if (url.endsWith('/api/extractions')) {
          runningAttempt.extractionId = (JSON.parse(String(init?.body)) as { id: string }).id
          return Promise.resolve(Response.json(runningAttempt, { status: 201 }))
        }
        if (url.includes(`/api/extractions/${runningAttempt.extractionId}`))
          return Promise.resolve(Response.json({ extraction: runningAttempt }))
        return Promise.resolve(new Response('pdf'))
      }),
    )
    const mounted = render(
      <StrictMode>
        <DocumentWorkspace
          {...reopened}
          latestReviewedExtraction={reopened.persistedExtraction}
        />
      </StrictMode>,
    )
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    mounted.rerender(
      <StrictMode>
        <DocumentWorkspace
          {...reopened}
          filename="Next.pdf"
          sourceRepresentationId={nextSourceRepresentationId}
          pdfUrl={`/sources/${nextSourceRepresentationId}/pdf`}
          markdownUrl={`/sources/${nextSourceRepresentationId}/markdown`}
          parsedDocumentUrl={`/sources/${nextSourceRepresentationId}/source`}
          persistedExtraction={null}
          latestReviewedExtraction={null}
        />
      </StrictMode>,
    )
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    fireEvent.click(
      screen.getByRole('button', { name: RUN_EXTRACTION }),
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Pause extraction' }),
      ).toBeInTheDocument(),
    )
    // The record scope is the schema's own, and is locked while the run is active.
    expect(screen.getByLabelText('Record scope')).toBeDisabled()
    openRailView('Results')
    // The durable reader owns the running Extraction's status in Results.
    expect(await screen.findByText('Elmbrooke')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pause extraction' })).toHaveAccessibleName('Pause extraction')

    mounted.rerender(
      <StrictMode>
        <DocumentWorkspace
          {...reopened}
          latestReviewedExtraction={reopened.persistedExtraction}
        />
      </StrictMode>,
    )

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: RUN_EXTRACTION }),
      ).toBeInTheDocument(),
    )
    await new Promise((resolve) => window.setTimeout(resolve, 2_100))
    expect(
      screen.queryByRole('button', { name: 'Pause extraction' }),
    ).not.toBeInTheDocument()
  }, 8_000)


  it.each([
    ['failed', 'FAILED', 'Extraction failed — its saved values remain in Results, where Retry continues it'],
    ['stopped', 'STOPPED', 'Extraction stopped — its saved values and decisions remain in Results'],
  ] as const)('reports a %s Extraction without a success toast', async (_label, executionStatus, message) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const durable = durableRead(url)
        if (durable) return Promise.resolve(durable)
        if (url.endsWith('/source')) return Response.json(parsedDocument)
        if (url.endsWith('/api/extractions')) {
          const request = JSON.parse(String(init?.body)) as { id: string }
          return Response.json({
            extractionId: request.id,
            sourceDocumentId: '51000000-0000-4000-8001-000000000001',
            sourceRepresentationRevisionId: reopened.sourceRepresentationId,
            schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
            strategy: 'ARTICLE',
            executionStatus,
            finalizedReview: null,
            requestedSettings: { article: REFERENCE_ARTICLE },
            requestedModels: null,
            batchExtractionId: null,
            createdAt: '2026-08-10T00:00:00.000Z' }, { status: 201 })
        }
        return new Response('# Beretning')
      }),
    )
    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )

    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.queryByText(/Extraction complete/)).not.toBeInTheDocument()
  })

})


describe('an Extraction reopened on a superseded Source Representation', () => {
  // Reprocessing published `reopened`'s Source Representation after this one,
  // and a Schema Revision after the one `reopened`'s attempts ran with.
  const earlierRepresentationId = '51000000-0000-4000-8002-000000000002'
  const earlierResource = (artifact: 'pdf' | 'markdown' | 'source') =>
    `/api/project-contexts/${reopened.projectContextId}/source-representations/${earlierRepresentationId}/${artifact}`
  const currentSchema = {
    ...reopened.extractionSchema!,
    schemaRevisionId: '51000000-0000-4000-8005-000000000003',
    revisionNumber: 2,
  }
  const earlierSourceRunTitle =
    'This view shows an Extraction on an earlier Source Representation. Go back to the current one to run a new Extraction.'
  /** One Extraction as the attempt contract carries it. */
  const attemptOn = (
    sourceRepresentationRevisionId: string,
    overrides: Partial<ExtractionAttempt> = {},
  ): ExtractionAttempt => ({
    extractionId: '51000000-0000-4000-8006-000000000051',
    sourceDocumentId: '51000000-0000-4000-8001-000000000001',
    sourceRepresentationRevisionId,
    schemaRevisionId: reopened.extractionSchema!.schemaRevisionId,
    strategy: 'ARTICLE', executionStatus: 'COMPLETED', finalizedReview: null, requestedSettings: { article: REFERENCE_ARTICLE }, requestedModels: null, batchExtractionId: null,
    createdAt: '2026-07-31T12:03:00.000Z',
    ...overrides })

  /** The attempt as a reopen pins it to the earlier source and its own Schema Revision. */
  const reopenedOnEarlierSource = (attempt: ExtractionAttempt) => ({
    ...attempt,
    sourceRepresentation: {
      revisionNumber: 1,
      resources: {
        sourcePdfUrl: earlierResource('pdf'),
        markdownUrl: earlierResource('markdown'),
        parsedDocumentUrl: earlierResource('source'),
      },
    },
    extractionSchema: {
      ...reopened.persistedExtraction!.extractionSchema,
      revisionNumber: attempt.schemaRevisionId === currentSchema.schemaRevisionId ? 2 : 1,
    },
  })

  /** What AppFrame opens for `?extractionId=` of an Extraction on the earlier source. */
  function pinnedView(attempt: ExtractionAttempt): DocumentWorkspaceProps {
    const pinned = reopenedOnEarlierSource(attempt)
    return {
      ...reopened,
      sourceRepresentationId: earlierRepresentationId,
      sourceRepresentationCurrent: false,
      pdfUrl: earlierResource('pdf'),
      markdownUrl: earlierResource('markdown'),
      parsedDocumentUrl: earlierResource('source'),
      extractionSchema: currentSchema,
      persistedExtraction: pinned,
      latestReviewedExtraction: attempt.finalizedReview ? pinned : null,
    }
  }

  /** Serves the workspace's reads (`reads`, by URL) and keeps every posted run and cancellation. */
  function stubWorkspace(reads: Record<string, unknown> = {}, durableStatus: ExtractionAttempt['executionStatus'] = 'COMPLETED') {
    const runs: Array<{ id: string; sourceRepresentationRevisionId: string; schemaRevisionId: string }> = []
    const cancellations: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/source') && !url.includes('/durable/')) return Promise.resolve(Response.json(parsedDocument))
        if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
        if (url.startsWith('/api/schema-revisions?'))
          return Promise.resolve(Response.json({ revisions: [] }))
        if (url.endsWith('/api/extractions') && init?.method === 'POST') {
          const run = JSON.parse(String(init.body)) as (typeof runs)[number]
          runs.push(run)
          // A terminal answer, so no monitor outlives the test.
          return Promise.resolve(Response.json(attemptOn(run.sourceRepresentationRevisionId, {
            extractionId: run.id,
            schemaRevisionId: run.schemaRevisionId,
            executionStatus: 'FAILED',
            finalizedReview: null,
            requestedSettings: { article: REFERENCE_ARTICLE },
            requestedModels: null }), { status: 201 }))
        }
        if (url.startsWith('/api/extractions/') && init?.method === 'DELETE') {
          cancellations.push(url)
          return Promise.resolve(Response.json({ extractionId: url.split('/').at(-1) }, { status: 202 }))
        }
        if (url in reads) return Promise.resolve(Response.json(reads[url]))
        const durable = durableRead(url, durableStatus)
        if (durable) return Promise.resolve(durable)
        return Promise.resolve(new Response('pdf'))
      }),
    )
    return { runs, cancellations }
  }

  async function renderView(view: DocumentWorkspaceProps) {
    const mounted = render(<DocumentWorkspace {...view} />)
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    return mounted
  }

  /** The Results view's own run actions: none since decision 03 (the chat's Run is the only one). */
  const resultsRunActions = () =>
    screen.queryAllByRole('button', { name: /^Run (Article |Catalog )?extraction/ })

  it.each([
    ['a finalized result on a previous Template Revision',
      attemptOn(earlierRepresentationId, { finalizedReview: { snapshotVersion: 1, feedbackVersion: 1, createdAt: '2026-08-01T00:00:00.000Z' } }), 'Completed'],
    ['a result on the Current Template Revision', attemptOn(earlierRepresentationId, { schemaRevisionId: currentSchema.schemaRevisionId }), 'Completed'],
    ['a stopped Extraction', attemptOn(earlierRepresentationId, { executionStatus: 'STOPPED' }), 'Stopped'],
  ] as const)('offers no new run from %s', async (_label, attempt, shown) => {
    stubWorkspace({}, attempt.executionStatus)
    await renderView(pinnedView(attempt))

    const run = screen.getByRole('button', { name: RUN_EXTRACTION })
    expect(run).toBeDisabled()
    expect(run).toHaveAttribute('title', earlierSourceRunTitle)
    openRailView('Results')
    // Results keeps the Extraction's saved values beside its lifecycle.
    expect(await screen.findByText(shown, { exact: true })).toBeVisible()
    expect(resultsRunActions()).toEqual([])
  })

  it.each([false, true])('warns about the cost of retrying a failed extraction on its earlier source (same revision: %s)', async (sameRevision) => {
    const attempt = attemptOn(earlierRepresentationId, {
      executionStatus: 'FAILED', ...(sameRevision && { schemaRevisionId: currentSchema.schemaRevisionId }),
    })
    stubWorkspace({}, 'FAILED')
    await renderView(pinnedView(attempt))
    expect(screen.queryByRole('button', { name: RUN_EXTRACTION })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry extraction' })).toBeEnabled()
    expect(screen.getByText(sameRevision ? /Retrying may incur another charge/ : /Sending new requests may incur additional charges/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
  })

  it.each([
    ['the plain view of the current Source Representation', reopened],
    [
      'an Extraction pinned on the current Source Representation',
      {
        ...reopened,
        persistedExtraction: {
          ...reopened.persistedExtraction!,
          extractionId: '51000000-0000-4000-8006-000000000061',
          batchExtractionId: '51000000-0000-4000-8007-000000000001',
        },
      },
    ],
  ] as const)('keeps the run of %s', async (_label, view) => {
    const { runs } = stubWorkspace()
    await renderView(view)

    const run = screen.getByRole('button', { name: RUN_EXTRACTION })
    expect(run).toBeEnabled()
    expect(run).toHaveAttribute('title', expect.stringMatching(/^Extract one record from the whole document/))
    openRailView('Results')
    // The chat's Run is the only run (decision 03).
    expect(resultsRunActions()).toEqual([])
    // Leaving the chat for Results mounts its step anew: the Run shown now.
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(runs[0]).toMatchObject({ sourceRepresentationRevisionId: reopened.sourceRepresentationId })
  })

  it('offers the run again once Back reopens the current Source Representation, and posts that one', async () => {
    const reviewed = attemptOn(earlierRepresentationId, { finalizedReview: { snapshotVersion: 1, feedbackVersion: 1, createdAt: '2026-08-01T00:00:00.000Z' } })
    const { runs } = stubWorkspace()
    const { rerender } = await renderView(pinnedView(reviewed))
    expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toBeDisabled()

    // The plain route: the current Source Representation, its newer unreviewed
    // attempt, and the reviewed one still on the earlier source.
    rerender(
      <DocumentWorkspace
        {...reopened}
        extractionSchema={currentSchema}
        persistedExtraction={{
          ...reopened.persistedExtraction!,
          extractionId: '51000000-0000-4000-8006-000000000052',
          schemaRevisionId: currentSchema.schemaRevisionId,
          extractionSchema: { ...reopened.persistedExtraction!.extractionSchema, revisionNumber: 2 },
        }}
        latestReviewedExtraction={reopenedOnEarlierSource(reviewed)}
      />,
    )
    await waitFor(() =>
      expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument(),
    )
    const run = screen.getByRole('button', { name: RUN_EXTRACTION })
    expect(run).toBeEnabled()
    // "Open latest reviewed" sits in the Results header's ⋯ menu.
    openRailView('Results')
    fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
    expect(screen.getByRole('menuitem', { name: 'Open latest reviewed' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(resultsRunActions()).toEqual([])

    // Leaving the chat for Results mounts its step anew: the Run shown now.
    fireEvent.click(screen.getByRole('button', { name: RUN_EXTRACTION }))
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(runs[0]).toMatchObject({
      sourceRepresentationRevisionId: reopened.sourceRepresentationId,
      schemaRevisionId: currentSchema.schemaRevisionId,
    })
  })
})

describe('updated latest reviewed extraction', () => {
  /** Every request the workspace made, with durable reads answered at the live cut `results 3 · decisions 4`. */
  function stubLatestReviewed() {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      requests.push(url)
      const response = durableRead(url, 'PAUSED', { snapshotVersion: 3, feedbackVersion: 4 })
      if (response && url === finalizedCut(finalizedA.extractionId)) {
        const page = await response.json()
        page.finalization = { ...finalizedA.finalizedReview, id: 'named' }
        page.reviewCounts = { required: 1, toCheck: 0, approved: 1, edited: 0, rejected: 0 }
        page.values[0].correction = { revision: 1, feedbackVersion: 2, decision: { action: 'APPROVED' } }
        return Response.json(page)
      }
      return response ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Source'))
    }))
    return requests
  }
  const finalizedA = { ...reopened.persistedExtraction!, extractionId: '51000000-0000-4000-8006-000000000008', executionStatus: 'PAUSED' as const,
    finalizedReview: { snapshotVersion: 1, feedbackVersion: 2, createdAt: '2026-08-08T00:00:00.000Z' } }
  const finalizedCut = (id: string) => `/api/extractions/${id}/durable/values?limit=500&snapshotVersion=1&feedbackVersion=2`

  it('edits the live results of an older extraction independently of the newest one', async () => {
    stubLatestReviewed()
    render(<DocumentWorkspace {...reopened} persistedExtraction={finalizedA} newestExtraction={reopened.persistedExtraction} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    expect(await screen.findByRole('button', { name: 'Open latest' })).toBeVisible()
    expect(screen.queryByText('Saved review, view only.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /To check place/ })).toBeEnabled()
  })

  it('opens a routed same-source finalized review on its result and decision pair, not its later live cut', async () => {
    const requests = stubLatestReviewed()
    const onOpenExtraction = vi.fn()
    render(<DocumentWorkspace {...reopened} persistedExtraction={finalizedA} newestExtraction={reopened.persistedExtraction}
      onOpenExtraction={onOpenExtraction} persistedReviewCut={{ snapshotVersion: 1, feedbackVersion: 2 }} latestReviewedExtraction={finalizedA} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    expect(await screen.findByText(/Showing saved results 1/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Open latest' })).toBeVisible()
    expect(requests).toContain(finalizedCut(finalizedA.extractionId))
    expect(screen.getByText('Saved review, view only.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Change inputs' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
    expect(onOpenExtraction).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Show the latest results' }))
    await waitFor(() => expect(onOpenExtraction).toHaveBeenCalledWith(finalizedA.extractionId, undefined))
    expect(requests.some((url) => url.includes(`/api/extractions/${reopened.persistedExtraction!.extractionId}/durable/values?`) && url.includes('feedbackVersion'))).toBe(false)
  })

  it('keeps a routed older Extraction shown when a run from it is refused', async () => {
    const posts: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/extractions') && init?.method === 'POST') {
        posts.push(init.body)
        return Promise.resolve(Response.json({ error: { code: 'method_changed', message: 'Stale.' } }, { status: 409 }))
      }
      return Promise.resolve(durableRead(url, 'COMPLETED', { snapshotVersion: 3, feedbackVersion: 4 }) ??
        (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Source')))
    }))
    render(<DocumentWorkspace {...reopened} persistedExtraction={finalizedA} newestExtraction={{ ...reopened.persistedExtraction!, executionStatus: 'COMPLETED' }}
      persistedReviewCut={{ snapshotVersion: 1, feedbackVersion: 2 }} latestReviewedExtraction={finalizedA} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    expect(await screen.findByText(/Showing saved results 1/)).toBeVisible()
    expect(screen.queryByRole('button', { name: RUN_EXTRACTION })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show the latest results' }))
    fireEvent.click(await screen.findByRole('button', { name: RUN_EXTRACTION }))
    expect(await screen.findByText('Your saved settings changed. Run again.')).toBeInTheDocument()
    expect(posts).toHaveLength(2)
    expect(screen.queryByText(/Showing saved results 1/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open latest' })).toBeVisible()
  })

  it('follows an open value into History and back to the whole document', async () => {
    const sourceDocumentId = '51000000-0000-4000-8001-000000000001', extractionId = reopened.persistedExtraction!.extractionId
    const historyUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.includes(`/source-documents/${sourceDocumentId}/history`)) historyUrls.push(url)
      if (url.includes('/history/value?')) return Promise.resolve(Response.json({ truncated: false, untraceableRevisions: 0, unmatched: 0, readings: [{
        extractionId, createdAt: '2026-08-08T00:00:00.000Z', status: 'COMPLETED', snapshotVersion: 1,
        schemaRevision: { schemaRevisionId: reopened.extractionSchema!.schemaRevisionId, revisionNumber: 1 },
        node: { id: 'place', name: 'place', type: 'string' }, processing: 'saved', modelValue: 'Elmbrooke', disagreement: null, decision: null, decisionIncompatible: false }] }))
      if (url.endsWith(`/source-documents/${sourceDocumentId}/history`)) return Promise.resolve(Response.json({ truncated: false, extractions: [] }))
      return Promise.resolve(durableRead(url) ?? (url.endsWith('/source') ? Response.json(parsedDocument) : new Response('# Source')))
    }))
    render(<DocumentWorkspace {...reopened} sourceDocumentId={sourceDocumentId} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    fireEvent.click(await screen.findByRole('button', { name: /To check place/ }))
    fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'History of this value' }))
    expect(shownRailView()).toBe('History')
    const readings = await screen.findByRole('list', { name: 'Readings of place' })
    expect(readings).toHaveTextContent('Elmbrooke')
    expect(within(readings).getByText('Shown')).toBeVisible()
    expect(historyUrls).toContain(`/api/project-contexts/${reopened.projectContextId}/source-documents/${sourceDocumentId}/history/value?extractionId=${extractionId}&valueId=place`)
    fireEvent.click(screen.getByRole('button', { name: 'Whole document' }))
    expect(await screen.findByText('No Extractions of this document yet.')).toBeVisible()
  })

  it('keeps the live cut when the latest attempt is itself the latest reviewed', async () => {
    const requests = stubLatestReviewed()
    const latest = { ...reopened.persistedExtraction!, finalizedReview: finalizedA.finalizedReview }
    render(<DocumentWorkspace {...reopened} persistedExtraction={latest} latestReviewedExtraction={latest} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    expect(await screen.findByText('Elmbrooke')).toBeVisible()
    expect(screen.queryByText(/Showing saved results/)).not.toBeInTheDocument()
    expect(requests.some((url) => url.includes('feedbackVersion='))).toBe(false)
  })

  it('opens a latest reviewed Extraction on another source with its finalized pair', async () => {
    stubLatestReviewed()
    const onOpenExtraction = vi.fn()
    const elsewhere = { ...finalizedA, sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000077' }
    render(<DocumentWorkspace {...reopened} latestReviewedExtraction={elsewhere} onOpenExtraction={onOpenExtraction} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    fireEvent.click(await screen.findByRole('button', { name: 'More result actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open latest reviewed' }))
    expect(onOpenExtraction).toHaveBeenCalledWith(elsewhere.extractionId, { snapshotVersion: 1, feedbackVersion: 2 })
  })

  it('reads the routed Extraction at the cut its route names', async () => {
    const requests = stubLatestReviewed()
    render(<DocumentWorkspace {...reopened} persistedExtraction={finalizedA} persistedReviewCut={{ snapshotVersion: 1, feedbackVersion: 2 }} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Results')
    expect(await screen.findByText(/Showing saved results 1/)).toBeVisible()
    expect(requests).toContain(finalizedCut(finalizedA.extractionId))
  })
})

describe('Issue #491 hidden state recovery and self-healing sync in DocumentWorkspace', () => {
  const schemaId = reopened.extractionSchema!.extractionSchemaId
  const rev1Id = reopened.extractionSchema!.schemaRevisionId
  const rev2Id = '51000000-0000-4000-8005-000000000092'
  const rev2Revision = {
    schemaRevisionId: rev2Id,
    extractionSchemaId: schemaId,
    revisionNumber: 2,
    origin: 'researcher-edit' as const,
    createdAt: '2026-08-10T00:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'Updated place record.',
    recordScope: 'document' as const,
    schemaNodes: [{ id: 'place', name: 'city', type: 'string' as const }],
  }
  const rev2 = {
    ...rev2Revision,
    name: 'Places',
    sourceCoverage: null,
  }

  it('auto-closes historicalPreview on sourceRepresentationId switch and clears projectError', async () => {
    const historicalId = '51000000-0000-4000-8005-000000000019'
    const nextSourceId = '51000000-0000-4000-8002-000000000099'
    const here = '51000000-0000-4000-8001-000000000001'
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) {
        return Promise.resolve(Response.json({
          revisions: [
            { schemaRevisionId: rev1Id, extractionSchemaId: schemaId, revisionNumber: 2, origin: 'suggestion', createdAt: '2026-08-09T10:01:00.000Z', recordScope: 'document', stabilisedAt: null, summary: 'Current' },
            { schemaRevisionId: historicalId, extractionSchemaId: schemaId, revisionNumber: 1, origin: 'suggestion', createdAt: '2026-08-09T10:00:00.000Z', recordScope: 'document', stabilisedAt: null, summary: 'Older' },
          ],
        }))
      }
      if (url.startsWith(`/api/schema-revisions/${historicalId}?`)) {
        return Promise.resolve(Response.json({
          revision: {
            schemaRevisionId: historicalId,
            extractionSchemaId: schemaId,
            revisionNumber: 1,
            origin: 'suggestion',
            createdAt: '2026-08-09T10:00:00.000Z',
            stabilisedAt: null,
            recordDescription: 'Historical record.',
            recordScope: 'document',
            schemaNodes: [{ id: 'old', name: 'old_field', type: 'string' }],
          },
        }))
      }
      if (url.startsWith('/api/batch-extractions?')) {
        return Promise.resolve(Response.json({ batchExtractions: [], latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }))
      }
      if (url === '/api/batch-extractions' && init?.method === 'POST') {
        return Promise.resolve(Response.json({ error: { code: 'invalid_request', message: 'Batch error from doc 1.' } }, { status: 422 }))
      }
      if (url.startsWith('/api/extraction-schemas?')) {
        return Promise.resolve(Response.json({ extractionSchemas: [{ extractionSchemaId: schemaId, name: 'Places', currentRevision: { ...reopened.extractionSchema!, stabilisedAt: null, origin: 'suggestion', createdAt: '2026-08-09T10:00:00.000Z' } }] }))
      }
      return Promise.resolve(durableRead(url) ?? new Response('pdf'))
    }))

    const project = {
      summary: { phase: 'pilot' as const, extractionCount: 0, extractedSourceDocumentCount: 0, reviewedSourceDocumentCount: 0, staleSourceDocumentCount: 0, pendingExtractionSourceDocumentCount: 2, currentSchemaRevisionId: rev1Id, schemaStabilised: false, currentSchemaRevisionReviewed: false, lastActivityAt: '2026-11-01T00:00:00.000Z', runningBatch: null },
      documents: [{ id: here, name: 'Beretning.pdf' }, { id: '51000000-0000-4000-8001-000000000002', name: 'Two.pdf' }],
      roundId: null,
      refresh: vi.fn(),
    }
    const { rerender } = render(
      <DocumentWorkspace
        {...reopened}
        extractionSchema={{ ...reopened.extractionSchema!, revisionNumber: 2 }}
        persistedExtraction={null}
        sourceDocumentId={here}
        project={project}
      />,
    )
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())

    // Trigger projectError on doc 1
    fireEvent.click(screen.getByRole('button', { name: /Try on 2 documents/ }))
    expect(await screen.findByText('Batch error from doc 1.')).toBeVisible()

    // Open historical preview in Template view
    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: 'Template actions' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'History' })).toBeEnabled())
    fireEvent.click(screen.getByRole('menuitem', { name: 'History' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Template history' })).getByRole('button', { name: /Revision 1/ }))
    expect(await screen.findByText('old_field')).toBeVisible()

    // Switch Source Document
    rerender(
      <DocumentWorkspace
        {...reopened}
        extractionSchema={{ ...reopened.extractionSchema!, revisionNumber: 2 }}
        sourceRepresentationId={nextSourceId}
        pdfUrl={`/sources/${nextSourceId}/pdf`}
        markdownUrl={`/sources/${nextSourceId}/markdown`}
        parsedDocumentUrl={`/sources/${nextSourceId}/source`}
        persistedExtraction={null}
        sourceDocumentId={here}
        project={project}
      />,
    )
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    expect(screen.queryByText('old_field')).not.toBeInTheDocument()
    expect(screen.queryByText('Batch error from doc 1.')).not.toBeInTheDocument()
  })

  it('shows Unfinished template edit · Open in tabBarSlot when collapsed and opens Template on click', async () => {
    await renderReopened({ persistedExtraction: null })
    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    expect(screen.getByText('You have an unfinished template edit.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Unfinished template edit · Open' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByTitle('Collapse panel'))
    const openBtn = screen.getByRole('button', { name: 'Unfinished template edit · Open' })
    expect(openBtn).toBeVisible()
    fireEvent.click(openBtn)
    expect(shownRailView()).toBe('Template')
  })

  it('recovers from 409 conflict via SchemaSaveStatus Reload and RightRail Reload latest template', async () => {
    let headRevision: import('./schemaSaveCoordinator').ReconcilableServerRevision & { origin: 'suggestion' | 'researcher-edit' | 'model-edit'; createdAt: string } = {
      ...reopened.extractionSchema!,
      stabilisedAt: null,
      origin: 'suggestion',
      createdAt: '2026-08-09T10:00:00.000Z',
    }
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) {
        return Promise.resolve(Response.json({
          revisions: [{
            schemaRevisionId: headRevision.schemaRevisionId,
            extractionSchemaId: schemaId,
            revisionNumber: headRevision.revisionNumber,
            origin: 'researcher-edit',
            createdAt: '2026-08-10T00:00:00.000Z',
            recordScope: headRevision.recordScope,
            stabilisedAt: null,
            summary: 'Head',
          }],
        }))
      }
      if (url === '/api/schema-revisions' && init?.method === 'POST') {
        headRevision = { ...rev2 }
        return Promise.resolve(Response.json({ error: { code: 'revision_conflict', message: 'Conflict', details: { currentRevision: rev2Revision } } }, { status: 409 }))
      }
      if (url.startsWith('/api/extraction-schemas?')) {
        return Promise.resolve(Response.json({
          extractionSchemas: [{
            extractionSchemaId: schemaId,
            name: 'Places',
            createdAt: '2026-08-09T10:00:00.000Z',
            currentRevision: {
              schemaRevisionId: headRevision.schemaRevisionId,
              revisionNumber: headRevision.revisionNumber,
              origin: headRevision.origin,
              createdAt: headRevision.createdAt,
            },
          }],
        }))
      }
      if (url.startsWith(`/api/schema-revisions/${rev2Id}?`)) {
        return Promise.resolve(Response.json({ revision: rev2Revision }))
      }
      if (url.startsWith('/api/schema-revisions/51000000-0000-4000-8005-000000000093?')) {
        return Promise.resolve(Response.json({
          revision: {
            ...rev2Revision,
            schemaRevisionId: '51000000-0000-4000-8005-000000000093',
            revisionNumber: 3,
          },
        }))
      }
      return Promise.resolve(durableRead(url) ?? new Response('pdf'))
    }))

    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    fireEvent.change(screen.getByLabelText('Record scope'), { target: { value: 'records' } })
    await waitFor(() => expect(screen.getAllByText('Not saved: the template changed elsewhere').length).toBeGreaterThan(0))
    expect(screen.getByRole('button', { name: RUN_EXTRACTION })).toHaveAttribute('title', 'The template changed elsewhere. Reload it first.')

    // Switch to chat: RightRail shows conflict banner with Reload latest template
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    expect(screen.getByText('The template changed in another tab or window.')).toBeVisible()
    expect(screen.getAllByRole('button', { name: 'Reload latest template' }).length).toBeGreaterThan(0)

    // Clicking Reload in tabBarSlot SchemaSaveStatus recovers from conflict
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(screen.queryByText('Not saved: the template changed elsewhere')).not.toBeInTheDocument())
    expect(await screen.findByRole('button', { name: RUN_EXTRACTION })).toBeEnabled()
    expect(screen.queryByRole('region', { name: 'Template ready' })).not.toBeInTheDocument()
  })

  it('self-heals on 409 invalid_extraction_pins and 422 invalid_batch_selection, and uses live extractableSchemaRevisionId for approval', async () => {
    const here = '51000000-0000-4000-8001-000000000001'
    let serverHead: import('./schemaSaveCoordinator').ReconcilableServerRevision & { origin: 'suggestion' | 'researcher-edit' | 'model-edit'; createdAt: string } = {
      ...reopened.extractionSchema!,
      stabilisedAt: null,
      origin: 'suggestion',
      createdAt: '2026-08-09T10:00:00.000Z',
    }
    let batchRefusalMode: 'stale-schema' | 'deleted-doc' = 'stale-schema'
    const approvePosts: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) {
        return Promise.resolve(Response.json({
          revisions: [{
            schemaRevisionId: serverHead.schemaRevisionId,
            extractionSchemaId: schemaId,
            revisionNumber: serverHead.revisionNumber,
            origin: 'researcher-edit',
            createdAt: '2026-08-10T00:00:00.000Z',
            recordScope: serverHead.recordScope,
            stabilisedAt: null,
            summary: 'Head',
          }],
        }))
      }
      if (url.startsWith('/api/extraction-schemas?')) {
        return Promise.resolve(Response.json({
          extractionSchemas: [{
            extractionSchemaId: schemaId,
            name: 'Places',
            createdAt: '2026-08-09T10:00:00.000Z',
            currentRevision: {
              schemaRevisionId: serverHead.schemaRevisionId,
              revisionNumber: serverHead.revisionNumber,
              origin: serverHead.origin,
              createdAt: serverHead.createdAt,
            },
          }],
        }))
      }
      if (url.startsWith(`/api/schema-revisions/${rev2Id}?`)) {
        return Promise.resolve(Response.json({ revision: rev2Revision }))
      }
      if (url.startsWith('/api/schema-revisions/51000000-0000-4000-8005-000000000093?')) {
        return Promise.resolve(Response.json({
          revision: {
            ...rev2Revision,
            schemaRevisionId: '51000000-0000-4000-8005-000000000093',
            revisionNumber: 3,
          },
        }))
      }
      if (url === '/api/extractions' && init?.method === 'POST') {
        serverHead = { ...rev2 }
        return Promise.resolve(Response.json({ error: { code: 'invalid_extraction_pins', message: 'Revision is not current.' } }, { status: 409 }))
      }
      if (url.startsWith('/api/batch-extractions?')) {
        return Promise.resolve(Response.json({ batchExtractions: [], latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }))
      }
      if (url === '/api/batch-extractions' && init?.method === 'POST') {
        if (batchRefusalMode === 'stale-schema') {
          serverHead = { ...rev2, schemaRevisionId: '51000000-0000-4000-8005-000000000093', revisionNumber: 3 }
        }
        return Promise.resolve(Response.json({ error: { code: 'invalid_batch_selection', message: 'Selected documents are no longer available.' } }, { status: 422 }))
      }
      if (url === '/api/stabilise_schema_revision' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { schemaRevisionId: string }
        approvePosts.push(body.schemaRevisionId)
        return Promise.resolve(Response.json({ schemaRevisionId: body.schemaRevisionId, stabilisedAt: '2026-08-10T01:00:00.000Z' }))
      }
      return Promise.resolve(durableRead(url) ?? new Response('pdf'))
    }))

    const refresh = vi.fn()
    const project = {
      summary: { phase: 'pilot' as const, extractionCount: 0, extractedSourceDocumentCount: 0, reviewedSourceDocumentCount: 0, staleSourceDocumentCount: 0, pendingExtractionSourceDocumentCount: 2, currentSchemaRevisionId: rev1Id, schemaStabilised: false, currentSchemaRevisionReviewed: false, lastActivityAt: '2026-11-01T00:00:00.000Z', runningBatch: null },
      documents: [{ id: here, name: 'Beretning.pdf' }, { id: '51000000-0000-4000-8001-000000000002', name: 'Two.pdf' }],
      roundId: null,
      refresh,
    }
    const { rerender } = render(
      <DocumentWorkspace
        {...reopened}
        extractionSchema={{ ...reopened.extractionSchema!, revisionNumber: 2 }}
        persistedExtraction={null}
        sourceDocumentId={here}
        project={project}
      />,
    )
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())

    // 1. 409 invalid_extraction_pins on single run syncs schema to rev2 and refreshes project
    fireEvent.click(screen.getByRole('button', { name: /^Only this document/ }))
    expect(await screen.findByText('Template updated to the latest revision. Run again.')).toBeVisible()
    expect(refresh).toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: /^Only this document/ })).toBeEnabled()
    expect(screen.queryByRole('region', { name: 'Template ready' })).not.toBeInTheDocument()

    // 2. ApproveSchemaDialog uses live extractableSchemaRevisionId (rev2Id) over lagging summary.currentSchemaRevisionId (rev1Id)
    rerender(
      <DocumentWorkspace
        {...reopened}
        persistedExtraction={null}
        sourceDocumentId={here}
        project={{
          ...project,
          summary: { ...project.summary, phase: 'approve', currentSchemaRevisionId: rev1Id, currentSchemaRevisionReviewed: true },
        }}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Yes' }))
    const approveDialog = await screen.findByRole('dialog')
    fireEvent.click(within(approveDialog).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approvePosts).toEqual([rev2Id]))

    // 3. 422 invalid_batch_selection when schema already current ('noop') preserves server message
    batchRefusalMode = 'deleted-doc'
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    rerender(
      <DocumentWorkspace
        {...reopened}
        persistedExtraction={null}
        sourceDocumentId={here}
        project={{ ...project, summary: { ...project.summary, phase: 'pilot', currentSchemaRevisionId: rev2Id } }}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /Try on 2 documents/ }))
    expect(await screen.findByText('Selected documents are no longer available.')).toBeVisible()

    // 4. 422 invalid_batch_selection when schema updated elsewhere ('adopted') reports template sync
    batchRefusalMode = 'stale-schema'
    fireEvent.click(screen.getByRole('button', { name: /Try on 2 documents/ }))
    expect(await screen.findByText('Template updated to the latest revision. Review it and start again.')).toBeVisible()
  })

  it('resets schemaName to null on external deletion so a subsequent import can auto-name', async () => {
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) return Promise.resolve(Response.json({ revisions: [] }))
      if (url.startsWith('/api/extraction-schemas?')) return Promise.resolve(Response.json({ extractionSchemas: [] }))
      return Promise.resolve(durableRead(url) ?? new Response('pdf'))
    }))

    await renderReopened({ persistedExtraction: null })
    openRailView('Template')
    expect(screen.getByRole('heading', { name: 'Places' })).toBeInTheDocument()

    act(() => {
      notifySchemaMutation({ projectContextId: reopened.projectContextId, kind: 'deleted', extractionSchemaId: schemaId })
    })
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Places' })).not.toBeInTheDocument())
    expect(screen.getByRole('heading', { name: 'Beretning.pdf' })).toBeInTheDocument()
  })

  it('keeps the acknowledged rename when schema.sync() finishes while renameSchema is in flight', async () => {
    const patchGate = Promise.withResolvers<Response>()
    let headName = 'Places'
    let headRevision = {
      ...reopened.extractionSchema!,
      stabilisedAt: null,
      origin: 'suggestion' as 'suggestion' | 'researcher-edit',
      createdAt: '2026-08-09T10:00:00.000Z',
    }
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/source')) return Promise.resolve(Response.json(parsedDocument))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response('# Beretning'))
      if (url.startsWith('/api/schema-revisions?')) {
        return Promise.resolve(Response.json({
          revisions: [{
            schemaRevisionId: headRevision.schemaRevisionId,
            extractionSchemaId: schemaId,
            revisionNumber: headRevision.revisionNumber,
            origin: 'researcher-edit',
            createdAt: headRevision.createdAt,
            recordScope: headRevision.recordScope,
            stabilisedAt: null,
            summary: 'Head',
          }],
        }))
      }
      if (url.startsWith('/api/extraction-schemas?')) {
        return Promise.resolve(Response.json({
          extractionSchemas: [{
            extractionSchemaId: schemaId,
            name: headName,
            createdAt: headRevision.createdAt,
            currentRevision: {
              schemaRevisionId: headRevision.schemaRevisionId,
              revisionNumber: headRevision.revisionNumber,
              origin: headRevision.origin,
              createdAt: headRevision.createdAt,
            },
          }],
        }))
      }
      if (url.startsWith(`/api/schema-revisions/${rev2Id}?`)) {
        return Promise.resolve(Response.json({ revision: rev2Revision }))
      }
      if (url === `/api/extraction-schemas/${schemaId}` && init?.method === 'PATCH') {
        return patchGate.promise
      }
      return Promise.resolve(durableRead(url) ?? new Response('pdf'))
    }))

    render(<DocumentWorkspace {...reopened} persistedExtraction={null} />)
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())
    openRailView('Template')
    fireEvent.click(screen.getByRole('button', { name: 'Rename template Places' }))
    fireEvent.change(screen.getByLabelText('Template name for Places'), { target: { value: 'Updated Places' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save template name' }))

    // Background sync completes with a newer revision while renameSchema is still in flight.
    headName = 'Synced Earlier Name'
    headRevision = { ...headRevision, ...rev2Revision, origin: 'researcher-edit', createdAt: '2026-08-10T00:00:00.000Z' }
    act(() => {
      notifySchemaMutation({ projectContextId: reopened.projectContextId, kind: 'revision', extractionSchemaId: schemaId, schemaRevisionId: rev2Id })
    })
    await waitFor(() => expect(screen.getByText('city')).toBeInTheDocument())

    // Now rename PATCH resolves with 'Updated Places': UI must keep 'Updated Places', not revert to 'Synced Earlier Name'.
    await act(async () => {
      patchGate.resolve(Response.json({
        extractionSchema: {
          extractionSchemaId: schemaId,
          name: 'Updated Places',
          createdAt: '2026-08-09T10:00:00.000Z',
        },
      }))
    })
    expect(await screen.findByRole('heading', { name: 'Updated Places' })).toBeInTheDocument()
  })
})

describe('Compare PDF evidence navigation', () => {
  it.each([true, false])('highlights Later source in PDF on the first click after viewing an Earlier source revision (opened current reading: %s)', async (openedCurrent) => {
    const earlierAnchor = openedCurrent ? 'earlier-anchor' : 'bundled-anchor'
    const earlierExtId = '51000000-0000-4000-8006-000000000010'
    const laterExtId = reopened.persistedExtraction!.extractionId
    const earlierDoc = {
      ...parsedDocument,
      pages: parsedDocument.pages.map((page) =>
        page.page_number === 1
          ? { ...page, ordered_content: [], markdown_span: null }
          : page.page_number === 2
            ? { ...page, ordered_content: ['bundled-title'], markdown_span: { start: 21, end: 27 } }
            : page,
      ),
      content_stream: parsedDocument.content_stream.map((block) => ({
        ...block,
        page_number: 2,
        bbox: { x0: 40, y0: 40, x1: 120, y1: 60 },
      })),
      evidence_index: {
        anchors: [{
          kind: 'text',
          anchor_id: earlierAnchor,
          content_sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          preprocess_id: 'bundled-fixture',
          block_id: 'bundled-title',
          markdown_span: { start: 21, end: 27 },
          producer_observations: [{
            occurrence_id: 'earlier-occurrence',
            page_number: 2,
            producer_ref: '#/texts/1',
            bbox: { x0: 40, y0: 40, x1: 120, y1: 60 },
          }],
        }],
      },
    }
    const schemaRev = reopened.extractionSchema!
    const schemaRevObj = {
      schemaRevisionId: schemaRev.schemaRevisionId,
      extractionSchemaId: schemaRev.extractionSchemaId,
      revisionNumber: schemaRev.revisionNumber,
      origin: 'researcher-edit',
      createdAt: '2026-08-01T00:00:00.000Z',
      stabilisedAt: null,
      recordDescription: schemaRev.recordDescription,
      recordScope: schemaRev.recordScope,
      schemaNodes: schemaRev.schemaNodes,
    }
    const makeValueFor = (id: string, value: string, anchorId: string) => ({
      id: `v-${id}`,
      recordId: 'record-0',
      fieldId: 'place',
      path: ['document', 'place'],
      selectionId: '51000000-0000-4000-8009-000000000001',
      schemaRevisionId: schemaRev.schemaRevisionId,
      node: schemaRev.schemaNodes[0],
      modelValue: value,
      evidence: [],
      links: [{ resultPath: ['document', 'place'], evidenceAnchorId: anchorId, precision: 'exact' }],
      grounding: 'grounded',
      processing: 'saved',
      lineage: [],
      correction: null,
      historicalCorrection: null,
      correctionCompatibility: 'compatible',
    })

    const delayedLater = Promise.withResolvers<Response>()
    let holdLater = false
    let laterPending = false
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/source') && !url.includes('/durable/')) return Promise.resolve(Response.json(openedCurrent ? parsedDocument : earlierDoc))
      if (url.endsWith('/markdown')) return Promise.resolve(new Response(openedCurrent ? '# Beretning' : '# Earlier'))
      if (holdLater && url === `/api/extractions/${laterExtId}/durable/source`) {
        laterPending = true
        return delayedLater.promise
      }
      if (url.endsWith('/history')) {
        return Promise.resolve(Response.json({
          truncated: false,
          extractions: [
            {
              extractionId: laterExtId,
              createdAt: '2026-08-02T10:00:00.000Z',
              status: 'COMPLETED',
              strategy: 'ARTICLE',
              batchExtractionId: null,
              sourceRevisionNumber: 2,
              currentSource: true,
              schemaRevisions: [{ schemaRevisionId: schemaRev.schemaRevisionId, revisionNumber: schemaRev.revisionNumber }],
              pendingSchemaRevision: null,
              finalizations: [],
            },
            {
              extractionId: earlierExtId,
              createdAt: '2026-08-01T10:00:00.000Z',
              status: 'COMPLETED',
              strategy: 'ARTICLE',
              batchExtractionId: null,
              sourceRevisionNumber: 1,
              currentSource: false,
              schemaRevisions: [{ schemaRevisionId: schemaRev.schemaRevisionId, revisionNumber: schemaRev.revisionNumber }],
              pendingSchemaRevision: null,
              finalizations: [],
            },
          ],
        }))
      }
      if (url.startsWith('/api/schema-revisions?')) {
        return Promise.resolve(Response.json({ revisions: [schemaRevObj] }))
      }
      if (url.startsWith(`/api/schema-revisions/${schemaRev.schemaRevisionId}?`)) {
        return Promise.resolve(Response.json({ revision: schemaRevObj }))
      }
      if (url === `/api/extractions/${earlierExtId}/durable/source`) {
        return Promise.resolve(Response.json({ document: earlierDoc, markdown: '# Earlier' }))
      }
      if (url.startsWith(`/api/extractions/${earlierExtId}/durable/values`)) {
        return Promise.resolve(Response.json({
          extractionId: earlierExtId,
          snapshotVersion: 1,
          assessmentVersion: 0,
          feedbackVersion: 0,
          finalization: null,
          review: null,
          reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 },
          status: 'COMPLETED',
          coverage: null,
          schemaRevisionId: schemaRev.schemaRevisionId,
          schemaRevisions: [],
          values: [makeValueFor('early', 'Old Elm', earlierAnchor)],
          total: 1,
          next: null,
        }))
      }
      if (url.startsWith(`/api/extractions/${laterExtId}/durable/values`)) {
        return Promise.resolve(Response.json({
          extractionId: laterExtId,
          snapshotVersion: 1,
          assessmentVersion: 0,
          feedbackVersion: 0,
          finalization: null,
          review: null,
          reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 },
          status: 'COMPLETED',
          coverage: null,
          schemaRevisionId: schemaRev.schemaRevisionId,
          schemaRevisions: [],
          values: [makeValueFor('late', 'Elmbrooke', 'bundled-anchor')],
          total: 1,
          next: null,
        }))
      }
      if (url.includes('/durable/history?summary')) {
        return Promise.resolve(Response.json({ snapshots: [{ version: 1, createdAt: '2026-08-02T10:00:00.000Z' }] }))
      }
      return Promise.resolve(durableRead(url) ?? new Response('pdf'))
    }))

    render(
      <DocumentWorkspace
        {...reopened}
        sourceRepresentationCurrent={openedCurrent}
        persistedExtraction={openedCurrent ? reopened.persistedExtraction : { ...reopened.persistedExtraction!, extractionId: earlierExtId }}
        sourceDocumentId={reopened.persistedExtraction!.sourceDocumentId}
        routedCompare={{ mode: 'runs', baselineExtractionId: earlierExtId, targetExtractionId: laterExtId }}
      />,
    )
    await waitFor(() => expect(screen.queryByText('Indexing document…')).not.toBeInTheDocument())

    const viewer = document.querySelector('.pdfViewer')!
    const page1 = document.createElement('div')
    page1.className = 'page'
    page1.dataset.pageNumber = '1'
    const page2 = document.createElement('div')
    page2.className = 'page'
    page2.dataset.pageNumber = '2'
    viewer.append(page1, page2)

    // Expand the changed "place" row and click Earlier source
    fireEvent.click(await screen.findByRole('button', { name: /Old Elm/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Earlier source' }))
    await waitFor(() => expect(page2.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1))

    if (!openedCurrent) {
      // The same anchor ID exists on both readings. A late response cannot undo another click.
      holdLater = true
      fireEvent.click(screen.getByRole('button', { name: 'Later source' }))
      await waitFor(() => expect(laterPending).toBe(true))
      holdLater = false
      fireEvent.click(screen.getByRole('button', { name: 'Earlier source' }))
      await act(async () => delayedLater.resolve(Response.json({ document: parsedDocument, markdown: '# Beretning' })))
      expect(page1.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
      expect(page2.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Later source' }))
    await waitFor(() => expect(page1.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1))
    expect(page2.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Earlier source' }))
    await waitFor(() => expect(page2.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1))
    expect(page1.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
  })
})
