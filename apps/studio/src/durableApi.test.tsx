// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { Component, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ExcelJS from 'exceljs'
import { createActor } from 'xstate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurableCellReceipt, DurableHistory, DurableHistorySummary, DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { ExtractionAttempt } from '../shared/extraction.contract'
import type { DocumentHistory as DocumentHistoryPayload, ValueHistory as ValueHistoryPayload } from '../shared/documentHistory.contract'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import {
  defaultHttpDurableApi,
  DESKTOP_HTTP_FORBIDDEN_ERROR,
  getDefaultDurableApi,
  isDefaultDurableApiForbidden,
  setDefaultDurableApiForbidden,
  useDurableApi,
  type DurableApi,
  type DurableResultsFlushHandle,
} from './durableApi'
import { DurableApiProvider } from './DurableApiProvider'
import { durableRequest, type DurableState } from './durableExtractionApi'
import { createDurableReader } from './durableReader'
import { durableReviewMachine } from './durableReviewMachine'
import { beginDurableInputEdit } from './durableInputEditing'
import { DurableInputs } from './DurableInputs'
import { DurableResults } from './DurableResults'
import DocumentHistory from './DocumentHistory'
import ValueHistory from './ValueHistory'
import ExtractionCompareView from './ExtractionCompareView'
import {
  DEFAULT_EXPORT_CHOICES,
  downloadDurableBatch,
  downloadDurableExport,
  durableExportBlob,
  fixedDurableValues,
  type Fixed,
} from './durableExport'
import { createCellDrafts } from './cellDrafts'
import { createSelectionChannel } from './selectionChannel'
import type { SavedCorrectionLink } from './durableReviewLinks'

type DurableValue = DurablePage['values'][number]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const titleNode: SchemaNode = { id: 'title', name: 'title', type: 'string' }
const itemsNode: SchemaNode = {
  id: 'items',
  name: 'items',
  type: 'array',
  children: [{ id: 'label', name: 'label', type: 'string' }],
}

function makeAttempt(overrides: Partial<ExtractionAttempt> = {}): ExtractionAttempt {
  return {
    extractionId: 'ext-1',
    projectContextId: 'proj-1',
    sourceDocumentId: 'doc-1',
    sourceRepresentationRevisionId: 'src-rev-1',
    schemaRevisionId: 'schema-rev-1',
    strategy: 'CATALOG',
    status: 'COMPLETED',
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:01:00Z',
    ...overrides,
  } as unknown as ExtractionAttempt
}

function makeState(overrides: Partial<DurableState> = {}): DurableState {
  return {
    extractionId: 'ext-1',
    projectId: 'proj-1',
    sourceDocumentId: 'doc-1',
    sourceRevisionId: 'src-rev-1',
    strategy: 'CATALOG',
    status: 'COMPLETED',
    controlVersion: 3,
    snapshotVersion: 1,
    feedbackVersion: 0,
    pendingResume: false,
    pendingSelection: null,
    selection: {
      id: 'sel-1',
      ordinal: 1,
      schemaRevisionId: 'schema-rev-1',
      schemaTree: { recordDescription: 'Item', schemaNodes: [titleNode] },
      method: { settings: { unified: { defaults: 12 } }, models: null },
      resolved: { startPage: 2, catalogConcurrency: 2 },
    },
    records: [{ ordinal: 0, page: 1 }],
    reading: [],
    failure: null,
    ...overrides,
  } as unknown as DurableState
}

function makeValue(overrides: Partial<DurableValue> = {}): DurableValue {
  return {
    id: 'rec-0:title',
    recordId: 'rec-0',
    fieldId: 'title',
    path: ['records', 0, 'title'],
    selectionId: 'sel-1',
    schemaRevisionId: 'schema-rev-1',
    node: titleNode,
    modelValue: 'Bronze Pin',
    evidence: [],
    links: [],
    grounding: 'ungrounded',
    processing: 'saved',
    lineage: [],
    correction: null,
    historicalCorrection: null,
    ...overrides,
  } as unknown as DurableValue
}

function makeTableValue(overrides: Partial<DurableValue> = {}): DurableValue {
  return makeValue({
    id: 'rec-0:items',
    fieldId: 'items',
    path: ['records', 0, 'items'],
    node: itemsNode,
    modelValue: [{ label: 'Ring' }],
    ...overrides,
  })
}

function makePage(values: DurableValue[] = [makeValue()], overrides: Partial<DurablePage> = {}): DurablePage {
  const approved = values.filter((v) => v.correction?.decision.action === 'APPROVED').length
  const edited = values.filter((v) => v.correction?.decision.action === 'EDITED').length
  const rejected = values.filter((v) => v.correction?.decision.action === 'REJECTED').length
  const toCheck = values.length - approved - edited - rejected
  return {
    extractionId: 'ext-1',
    snapshotVersion: 1,
    feedbackVersion: 0,
    status: 'COMPLETED',
    schemaRevisionId: 'schema-rev-1',
    finalization: null,
    coverage: { incomplete: false },
    reviewCounts: { required: values.length, toCheck, approved, edited, rejected },
    values,
    total: values.length,
    next: null,
    ...overrides,
  } as unknown as DurablePage
}

function makeMockApi(overrides: Partial<DurableApi> = {}): DurableApi {
  const state = makeState()
  const page = makePage()
  return {
    readHead: vi.fn(async () => state),
    readValues: vi.fn(async () => page),
    readValue: vi.fn(async () => page),
    saveCorrection: vi.fn(async (extractionId, valueId, body) => ({
      extractionId,
      valueId,
      revision: body.expectedRevision + 1,
      feedbackVersion: 1,
      action: body.action,
      decision: { action: body.action, value: body.value, evidence: body.evidence, included: body.included },
    })) as unknown as DurableApi['saveCorrection'],
    saveCell: vi.fn(async (extractionId, valueId, body): Promise<DurableCellReceipt> => ({
      extractionId,
      snapshotVersion: body.snapshotVersion,
      valueId,
      revision: body.expectedRevision + 1,
      feedbackVersion: 1,
      decision: {
        action: 'APPROVED',
        evidence: [],
        included: true,
        cells: [{ path: [...(body.path ?? [])], approved: body.approved ?? true, value: body.value }],
      },
    } as unknown as DurableCellReceipt)),
    readSource: vi.fn(async () => ({
      document: {
        document: { source: { original_filename: 'Catalog.pdf' } },
        preprocessing: { preprocess_id: 'prep-1' },
        pages: [],
        evidence_index: { anchors: [] },
      } as never,
      markdown: '# Catalog',
    })),
    control: vi.fn(async (_id, body) => ({
      controlVersion: body.expectedVersion + 1,
      status: 'PAUSED' as const,
      pendingResume: false,
    })),
    finalize: vi.fn(async () => undefined),
    saveSelection: vi.fn(async () => undefined),
    adoptSelection: vi.fn(async () => undefined),
    readHistory: vi.fn(async (): Promise<DurableHistory> => ({
      selections: [],
      snapshots: [],
      corrections: [],
    } as unknown as DurableHistory)),
    readHistorySummary: vi.fn(async (): Promise<DurableHistorySummary> => ({
      selections: [],
      finalizations: [],
      snapshots: [{ id: 'snap-1', version: 1, valueCount: 1 }],
    } as unknown as DurableHistorySummary)),
    readDocumentHistory: vi.fn(async (): Promise<DocumentHistoryPayload> => ({
      truncated: false,
      extractions: [],
    })),
    readValueHistory: vi.fn(async (): Promise<ValueHistoryPayload> => ({
      readings: [],
      unmatched: 0,
      untraceableRevisions: 0,
      truncated: false,
    })),
    readExtractionModels: vi.fn(async () => null),
    listSchemaRevisions: vi.fn(async (): Promise<SchemaRevisionSummary[]> => []),
    getSchemaRevision: vi.fn(async (_p, extractionSchemaId, schemaRevisionId): Promise<SchemaRevision> => ({
      schemaRevisionId,
      extractionSchemaId,
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-10T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Item',
      recordScope: 'records',
      schemaNodes: [titleNode],
    })),
    exportResult: vi.fn(async () => undefined),
    exportCompare: vi.fn(async () => undefined),
    ...overrides,
  }
}

class ErrorBoundary extends Component<{ onError: (error: Error) => void; children: ReactNode }, { caught: boolean }> {
  state = { caught: false }
  static getDerivedStateFromError() {
    return { caught: true }
  }
  componentDidCatch(error: Error) {
    this.props.onError(error)
  }
  render() {
    return this.state.caught ? <p role="alert">caught</p> : this.props.children
  }
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error('unexpected_fetch')
  })
  vi.stubGlobal('fetch', fetchSpy)
})

afterEach(() => {
  cleanup()
  setDefaultDurableApiForbidden(false)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('DurableApi fail-closed Desktop guard', () => {
  it('blocks every uninjected HTTP durable path with desktop_http_forbidden and zero fetch calls', async () => {
    expect(isDefaultDurableApiForbidden()).toBe(false)
    setDefaultDurableApiForbidden(true)
    expect(isDefaultDurableApiForbidden()).toBe(true)

    expect(() => getDefaultDurableApi()).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpDurableApi.subscribeSchemaSync?.('proj-1', () => {})).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    await expect(durableRequest('/api/extractions/ext-1/durable')).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(beginDurableInputEdit('ext-1')).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

    const partialFixed: Fixed = {
      state: makeState(),
      page: makePage([], { total: 3 }),
    }
    await expect(fixedDurableValues(partialFixed)).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(
      downloadDurableBatch(
        { batchExtractionId: 'batch-1', name: 'Batch' },
        [{ extractionId: 'ext-1', sourceDocumentId: 'doc-1', sourceDocumentName: 'a.pdf', sourceRevisionId: 'src-1' }],
        'csv',
      ),
    ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

    const reader = createDurableReader(makeAttempt())
    await reader.refresh()
    expect(reader.snapshot().connection).toBe('failed')
    expect(reader.snapshot().error).toBe(DESKTOP_HTTP_FORBIDDEN_ERROR)
    reader.dispose()

    const caught: Error[] = []
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    function Probe() {
      useDurableApi()
      return <span>ok</span>
    }
    render(
      <ErrorBoundary onError={(error) => caught.push(error)}>
        <Probe />
      </ErrorBoundary>,
    )
    expect(caught[0]?.message).toBe(DESKTOP_HTTP_FORBIDDEN_ERROR)
    consoleError.mockRestore()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('Injected DurableApi end-to-end with zero HTTP fetches', () => {
  beforeEach(() => {
    setDefaultDurableApiForbidden(true)
  })

  it('drives createDurableReader with injected api and custom isTransientReadError', async () => {
    const state = makeState()
    const page = makePage()
    const readHead = vi.fn()
      .mockRejectedValueOnce(new Error('ipc_busy'))
      .mockResolvedValueOnce(state)
    const readValues = vi.fn(async () => page)
    const api = makeMockApi({
      readHead,
      readValues,
      isTransientReadError: (error) => error instanceof Error && error.message === 'ipc_busy',
    })
    const reader = createDurableReader(makeAttempt(), api)
    const stop = reader.wantPages()
    await waitFor(() => expect(reader.snapshot().connection).toBe('reconnecting'))
    await reader.refresh()
    await waitFor(() => expect(reader.snapshot().latestPage?.values[0]?.modelValue).toBe('Bronze Pin'))
    stop()
    reader.dispose()
    expect(readHead).toHaveBeenCalledTimes(2)
    expect(readValues).toHaveBeenCalledOnce()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('drives durableReviewMachine save, undo, and refresh through injected api', async () => {
    const value = makeValue()
    const page = makePage([value])
    const api = makeMockApi({
      readValue: vi.fn(async () => page),
      readHistory: vi.fn(async () => ({
        selections: [],
        snapshots: [],
        corrections: [
          {
            valueId: value.id,
            revision: 1,
            feedbackVersion: 1,
            decision: { action: 'APPROVED', evidence: [], included: true },
          },
        ],
      }) as unknown as DurableHistory),
    })

    const actor = createActor(durableReviewMachine, {
      input: { extractionId: 'ext-1', value, snapshotVersion: 1, api },
    }).start()
    actor.send({ type: 'save', action: 'APPROVED' })
    await waitFor(() => expect(actor.getSnapshot().matches('saved')).toBe(true))
    expect(api.saveCorrection).toHaveBeenCalledWith('ext-1', value.id, expect.objectContaining({ action: 'APPROVED' }))
    actor.stop()

    const undoActor = createActor(durableReviewMachine, {
      input: {
        extractionId: 'ext-1',
        value: makeValue({
          correction: {
            revision: 1,
            decision: { action: 'APPROVED', evidence: [], included: true },
          } as unknown as DurableValue['correction'],
        }),
        snapshotVersion: 1,
        api,
      },
    }).start()
    undoActor.send({ type: 'undo' })
    await waitFor(() => expect(undoActor.getSnapshot().matches('saved')).toBe(true))
    expect(api.readHistory).toHaveBeenCalledWith('ext-1', undefined, { valueId: 'rec-0:title', includeSnapshots: false })
    expect(api.saveCorrection).toHaveBeenLastCalledWith('ext-1', value.id, expect.objectContaining({ action: 'PENDING' }))
    undoActor.stop()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('drives DocumentHistory and ValueHistory through DurableApiProvider', async () => {
    const api = makeMockApi({
      readDocumentHistory: vi.fn(async (): Promise<DocumentHistoryPayload> => ({
        truncated: false,
        extractions: [
          {
            extractionId: 'ext-1',
            createdAt: '2026-12-10T10:00:00Z',
            status: 'COMPLETED',
            strategy: 'CATALOG',
            sourceRevisionNumber: 1,
            currentSource: true,
            batchExtractionId: null,
            schemaRevisions: [{ schemaRevisionId: 'schema-rev-1', revisionNumber: 1 }],
            pendingSchemaRevision: null,
            finalizations: [],
          },
        ],
      })),
      readValueHistory: vi.fn(async (): Promise<ValueHistoryPayload> => ({
        readings: [
          {
            extractionId: 'ext-1',
            createdAt: '2026-12-10T10:00:00Z',
            status: 'COMPLETED',
            snapshotVersion: 1,
            processing: 'saved',
            node: titleNode,
            modelValue: 'Bronze Pin',
            decision: null,
            decisionIncompatible: false,
            disagreement: null,
            schemaRevision: { schemaRevisionId: 'schema-rev-1', revisionNumber: 1 },
          },
        ],
        unmatched: 0,
        untraceableRevisions: 0,
        truncated: false,
      })),
    })

    render(
      <DurableApiProvider api={api}>
        <DocumentHistory
          projectContextId="proj-1"
          sourceDocumentId="doc-1"
          visible
          refreshKey="k1"
          shown={{ extractionId: 'ext-1', cut: null }}
          currentSchemaRevision={{ schemaRevisionId: 'schema-rev-1', revisionNumber: 1 }}
          onOpen={vi.fn()}
        />
        <ValueHistory
          projectContextId="proj-1"
          sourceDocumentId="doc-1"
          extractionId="ext-1"
          valueId="rec-0:title"
          name="title"
          visible
          refreshKey="k1"
          shownExtractionId="ext-1"
          onOpen={vi.fn()}
          onBack={vi.fn()}
        />
      </DurableApiProvider>,
    )

    await waitFor(() => expect(screen.getByText('Bronze Pin')).toBeInTheDocument())
    expect(api.readDocumentHistory).toHaveBeenCalledWith('proj-1', 'doc-1', expect.any(AbortSignal))
    expect(api.readValueHistory).toHaveBeenCalledWith('proj-1', 'doc-1', 'ext-1', 'rec-0:title', expect.any(AbortSignal))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('supports localSelectionControls and readExtractionModels() === null in DurableInputs, and respects locked', async () => {
    const saveSelection = vi.fn(async () => undefined)
    const api = makeMockApi({
      readExtractionModels: vi.fn(async () => null),
      saveSelection,
      capabilities: { localSelectionControls: true },
    })
    const onSaved = vi.fn()
    const { rerender } = render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt()}
          state={makeState()}
          acknowledged={4}
          currentSchema="schema-rev-1"
          onSaved={onSaved}
          onEdited={vi.fn(async () => undefined)}
          onCancel={vi.fn()}
        />
      </DurableApiProvider>,
    )

    await waitFor(() => expect(api.readExtractionModels).toHaveBeenCalledOnce())
    expect(screen.queryByLabelText('Field values model')).not.toBeInTheDocument()
    const startPage = screen.getByLabelText('Start page (optional)')
    const concurrency = screen.getByLabelText('Concurrent requests (1–4)')
    expect(startPage).toHaveValue('2')
    expect(concurrency).toHaveValue('2')

    fireEvent.change(startPage, { target: { value: '5' } })
    fireEvent.change(concurrency, { target: { value: '3' } })

    // Locking disables Save without losing local inputs.
    rerender(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt()}
          state={makeState()}
          acknowledged={4}
          currentSchema="schema-rev-1"
          locked
          onSaved={onSaved}
          onEdited={vi.fn(async () => undefined)}
          onCancel={vi.fn()}
        />
      </DurableApiProvider>,
    )
    expect(screen.getByRole('button', { name: 'Save pending inputs' })).toBeDisabled()
    expect(screen.getByLabelText('Start page (optional)')).toHaveValue('5')

    rerender(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt()}
          state={makeState()}
          acknowledged={4}
          currentSchema="schema-rev-1"
          locked={false}
          onSaved={onSaved}
          onEdited={vi.fn(async () => undefined)}
          onCancel={vi.fn()}
        />
      </DurableApiProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
    await waitFor(() => expect(saveSelection).toHaveBeenCalledOnce())
    expect(saveSelection).toHaveBeenCalledWith(
      'ext-1',
      expect.objectContaining({
        expectedVersion: 4,
        schemaRevisionId: 'schema-rev-1',
        startPage: 5,
        catalogConcurrency: 3,
      }),
    )
    expect(onSaved).toHaveBeenCalledOnce()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('drives ExtractionCompareView reads, template diff, and exportCompare through DurableApi', async () => {
    const page1 = makePage([makeValue({ modelValue: 'Bronze Pin', schemaRevisionId: 'rev-1' })], {
      extractionId: 'ext-1',
      schemaRevisionId: 'rev-1',
    })
    const page2 = makePage([makeValue({ modelValue: 'Silver Pin', schemaRevisionId: 'rev-2' })], {
      extractionId: 'ext-2',
      schemaRevisionId: 'rev-2',
    })
    const rev1: SchemaRevision = {
      schemaRevisionId: 'rev-1',
      extractionSchemaId: 'schema-1',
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
      schemaRevisionId: 'rev-2',
      revisionNumber: 2,
      createdAt: '2026-12-10T10:00:00Z',
      schemaNodes: [{ ...titleNode, description: 'Include material' }],
    }
    const exportCompare = vi.fn(async () => undefined)
    const api = makeMockApi({
      readDocumentHistory: vi.fn(async (): Promise<DocumentHistoryPayload> => ({
        truncated: false,
        extractions: [
          {
            extractionId: 'ext-2',
            createdAt: '2026-12-10T10:00:00Z',
            status: 'COMPLETED',
            strategy: 'CATALOG',
            sourceRevisionNumber: 1,
            currentSource: true,
            batchExtractionId: null,
            schemaRevisions: [{ schemaRevisionId: 'rev-2', revisionNumber: 2 }],
            pendingSchemaRevision: null,
            finalizations: [],
          },
          {
            extractionId: 'ext-1',
            createdAt: '2026-12-09T10:00:00Z',
            status: 'COMPLETED',
            strategy: 'CATALOG',
            sourceRevisionNumber: 1,
            currentSource: true,
            batchExtractionId: null,
            schemaRevisions: [{ schemaRevisionId: 'rev-1', revisionNumber: 1 }],
            pendingSchemaRevision: null,
            finalizations: [],
          },
        ],
      })),
      listSchemaRevisions: vi.fn(async (): Promise<SchemaRevisionSummary[]> => [
        {
          schemaRevisionId: 'rev-2',
          extractionSchemaId: 'schema-1',
          revisionNumber: 2,
          origin: 'researcher-edit',
          createdAt: '2026-12-10T10:00:00Z',
          stabilisedAt: null,
          recordScope: 'records',
          summary: 'Added material note',
        },
        {
          schemaRevisionId: 'rev-1',
          extractionSchemaId: 'schema-1',
          revisionNumber: 1,
          origin: 'researcher-edit',
          createdAt: '2026-12-09T10:00:00Z',
          stabilisedAt: null,
          recordScope: 'records',
          summary: 'Initial template',
        },
      ]),
      readValues: vi.fn(async (id) => (id === 'ext-1' ? page1 : page2)),
      getSchemaRevision: vi.fn(async (_p, _s, revId) => (revId === 'rev-1' ? rev1 : rev2)),
      exportCompare,
    })

    render(
      <DurableApiProvider api={api}>
        <ExtractionCompareView
          projectContextId="proj-1"
          sourceDocumentId="doc-1"
          sourceDocumentName="Catalog.pdf"
          extractionSchemaId="schema-1"
          shownExtractionId="ext-2"
        />
      </DurableApiProvider>,
    )

    await waitFor(() => expect(screen.getByText(/Silver/)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Export comparison' }))
    fireEvent.click(screen.getByRole('button', { name: 'CSV file' }))
    await waitFor(() => expect(exportCompare).toHaveBeenCalledOnce())
    expect(exportCompare).toHaveBeenCalledWith(expect.objectContaining({ sourceDocumentName: 'Catalog.pdf', format: 'csv' }))

    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    await waitFor(() => expect(screen.getByText(/Include material/)).toBeInTheDocument())
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('supports onOpenSavedCorrection, custom exportCompleteMessage, locked without unmounting drafts, and onRegisterFlush for whole & cell saves', async () => {
    const historicalCorrection: SavedCorrectionLink = {
      extractionId: 'ext-prev',
      valueId: 'rec-0:title',
      snapshotVersion: 1,
      feedbackVersion: 2,
    }
    const scalar = makeValue({ historicalCorrection })
    const table = makeTableValue()
    const initialPage = makePage([scalar, table])
    let saveDeferred = deferred<Awaited<ReturnType<DurableApi['saveCorrection']>>>()
    let cellDeferred = deferred<DurableCellReceipt>()
    const saveCorrection = vi.fn(() => saveDeferred.promise)
    const saveCell = vi.fn(() => cellDeferred.promise)
    const exportResult = vi.fn(async () => undefined)
    const api = makeMockApi({
      readHead: vi.fn(async () => makeState()),
      readValues: vi.fn(async () => initialPage),
      saveCorrection,
      saveCell,
      exportResult,
      capabilities: { exportCompleteMessage: 'Saved to disk.' },
    })

    const reader = createDurableReader(makeAttempt(), api)
    const selection = createSelectionChannel()
    const drafts = createCellDrafts()
    const onOpenSavedCorrection = vi.fn()
    let registeredHandle: DurableResultsFlushHandle | null = null
    const onRegisterFlush = vi.fn((handle: DurableResultsFlushHandle | null) => {
      registeredHandle = handle
    })

    const renderView = (locked = false) => (
      <DurableApiProvider api={api}>
        <DurableResults
          attempt={makeAttempt()}
          reader={reader}
          drafts={drafts}
          document={null}
          documentRevisionId="src-rev-1"
          currentSchema={null}
          sourceDocumentName="Catalog.pdf"
          onEvidence={vi.fn()}
          selection={selection}
          locked={locked}
          onRegisterFlush={onRegisterFlush}
          onOpenSavedCorrection={onOpenSavedCorrection}
        />
      </DurableApiProvider>
    )

    const { rerender, unmount } = render(renderView(false))
    await waitFor(() => expect(screen.getByText('Bronze Pin')).toBeInTheDocument())
    expect(registeredHandle).not.toBeNull()
    expect(registeredHandle!.hasPending()).toBe(false)

    // 1. Export uses injected api.exportResult and custom exportCompleteMessage.
    fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export…' }))
    fireEvent.click(screen.getByRole('button', { name: 'CSV file' }))
    await waitFor(() => expect(screen.getByText('Saved to disk.')).toBeInTheDocument())
    expect(exportResult).toHaveBeenCalledOnce()

    // 2. Open scalar value: historicalCorrection renders a button calling onOpenSavedCorrection (never <a href>).
    fireEvent.click(screen.getByRole('button', { name: /title Bronze Pin/i }))
    const correctionButton = screen.getByRole('button', { name: 'Open the earlier correction' })
    expect(correctionButton.tagName).toBe('BUTTON')
    fireEvent.click(correctionButton)
    expect(onOpenSavedCorrection).toHaveBeenCalledWith(historicalCorrection)

    // 3. Open edit draft, toggle locked={true}: draft stays mounted with typed text, submission is blocked!
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const editorInput = screen.getByRole('textbox')
    fireEvent.change(editorInput, { target: { value: 'Iron Pin' } })
    expect(editorInput).toHaveValue('Iron Pin')

    rerender(renderView(true))
    expect(screen.getByRole('textbox')).toHaveValue('Iron Pin')
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByRole('button', { name: /Save edit/i })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
    expect(screen.getByRole('menuitem', { name: 'Change inputs' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))

    // Unlock and save: verify flush waits for in-flight whole-value save and rejects on failure!
    rerender(renderView(false))
    expect(screen.getByRole('textbox')).toHaveValue('Iron Pin')
    fireEvent.click(screen.getByRole('button', { name: /Save edit/i }))
    expect(saveCorrection).toHaveBeenCalledTimes(1)
    expect(registeredHandle!.hasPending()).toBe(true)

    let settled = false
    const failedFlush = registeredHandle!.flush().then(
      () => {
        settled = true
        return 'ok'
      },
      (error: Error) => {
        settled = true
        return `err:${error.message}`
      },
    )
    await Promise.resolve()
    expect(settled).toBe(false)

    await act(async () => {
      saveDeferred.reject(new Error('Revision conflict on save'))
      await Promise.resolve()
    })
    expect(await failedFlush).toBe('err:Revision conflict on save')
    expect(registeredHandle!.hasPending()).toBe(true)

    // Retry save and succeed -> flush resolves cleanly!
    saveDeferred = deferred()
    fireEvent.click(screen.getByRole('button', { name: /Save edit/i }))
    expect(registeredHandle!.hasPending()).toBe(true)
    const okFlush = registeredHandle!.flush()
    await act(async () => {
      saveDeferred.resolve({
        extractionId: 'ext-1',
        valueId: scalar.id,
        revision: 1,
        feedbackVersion: 1,
        action: 'EDITED',
        decision: { action: 'EDITED', value: 'Iron Pin', evidence: [], included: true },
      } as unknown as Awaited<ReturnType<DurableApi['saveCorrection']>>)
      await Promise.resolve()
    })
    await expect(okFlush).resolves.toBeUndefined()
    expect(registeredHandle!.hasPending()).toBe(false)

    // 4. Open table value's cell directly, trigger cell approval -> flush awaits in-flight saveCell and rejects on error!
    fireEvent.click(screen.getByRole('button', { name: /To check items › #1 › label Ring/i }))

    // Synchronous imperative lock prevents starting a cell save before re-render.
    act(() => {
      registeredHandle!.setLocked(true)
    })
    const approveCellBefore = screen.queryByRole('button', { name: /^Approve$/i })
    if (approveCellBefore) fireEvent.click(approveCellBefore)
    expect(saveCell).not.toHaveBeenCalled()
    act(() => {
      registeredHandle!.setLocked(false)
    })

    cellDeferred = deferred()
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }))
    expect(saveCell).toHaveBeenCalledTimes(1)
    expect(registeredHandle!.hasPending()).toBe(true)
    const cellFlush = registeredHandle!.flush().then(
      () => 'ok',
      (error: Error) => `err:${error.message}`,
    )
    await act(async () => {
      cellDeferred.reject(new Error('Cell revision conflict'))
      await Promise.resolve()
    })
    expect(await cellFlush).toBe('err:Cell revision conflict')

    unmount()
    expect(registeredHandle).toBeNull()
    reader.dispose()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('uses "in FREE" truncation note and supports injected export transport with zero fetch calls', async () => {
    const longText = 'x'.repeat(32_500)
    const fixed: Fixed = {
      state: makeState(),
      page: makePage([makeValue({ modelValue: longText })]),
    }
    const xlsxBlob = await durableExportBlob(fixed, fixed.page.values, 'xlsx', DEFAULT_EXPORT_CHOICES, 'Catalog.pdf')
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(await xlsxBlob.arrayBuffer())
    const cellValue = String(book.getWorksheet('Results')!.getRow(2).getCell(1).value ?? '')
    expect(cellValue).toContain('[cut: the full value is in FREE]')
    expect(cellValue).not.toContain('in Studio')

    const partial: Fixed = {
      state: makeState(),
      page: makePage([], { total: 1 }),
    }
    const saved: Array<{ blob: Blob; filename: string }> = []
    const api = makeMockApi()
    await downloadDurableExport(partial, 'csv', DEFAULT_EXPORT_CHOICES, 'Catalog.pdf', undefined, {
      readValues: api.readValues,
      download: (blob, filename) => {
        saved.push({ blob, filename })
      },
    })
    expect(api.readValues).toHaveBeenCalledOnce()
    expect(saved).toHaveLength(1)
    expect(saved[0]!.filename).toBe('Catalog-extraction-result-s1.csv')

    const batchSaved: Array<{ blob: Blob; filename: string }> = []
    const ok = await downloadDurableBatch(
      { batchExtractionId: 'batch-1', name: 'Batch' },
      [{ extractionId: 'ext-1', sourceDocumentId: 'doc-1', sourceDocumentName: 'Catalog.pdf', sourceRevisionId: 'src-rev-1' }],
      'csv',
      DEFAULT_EXPORT_CHOICES,
      undefined,
      {
        readHead: api.readHead,
        readValues: api.readValues,
        download: (blob, filename) => {
          batchSaved.push({ blob, filename })
        },
      },
    )
    expect(ok).toBe(true)
    expect(batchSaved).toHaveLength(1)
    expect(batchSaved[0]!.filename).toBe('Batch-batch-extraction-results.csv')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('renders Field values and Reasoning model pickers in localSelectionControls mode, preserves untouched reasoning on settings-only edits, and forwards changes (P4-9)', async () => {
    setDefaultDurableApiForbidden(true)
    const saveSelection = vi.fn(async () => undefined)
    const api = makeMockApi({
      capabilities: { localSelectionControls: true },
      readExtractionModels: vi.fn(async () => ({
        defaults: { fields: 'conn-1::gpt-6.3-astra', reasoning: 'conn-2::claude-sonnet-4-5' },
        models: [
          { key: 'conn-1::gpt-6.3-astra', repo: 'gpt-6.3-astra · Codex CLI (codex://local)', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
          { key: 'conn-1::gpt-5', repo: 'gpt-5 · Codex CLI (codex://local)', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
          { key: 'conn-2::claude-sonnet-4-5', repo: 'claude-sonnet-4-5 · Anthropic (https://api.anthropic.com/v1)', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
        ],
      })),
      saveSelection,
    })
    const dualState = makeState({
      selection: {
        ...makeState().selection,
        target: { id: 'conn-1', model: 'gpt-6.3-astra', contextTokens: 128_000, maxTokens: 16_000 },
        reasoningTarget: { id: 'conn-2', model: 'claude-sonnet-4-5', contextTokens: 200_000, maxTokens: 16_000 },
      } as never,
    })
    const onSaved = vi.fn()
    const view = render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt()}
          state={dualState}
          acknowledged={3}
          currentSchema="schema-rev-1"
          onSaved={onSaved}
          onEdited={async () => {}}
          onCancel={() => {}}
        />
      </DurableApiProvider>,
    )

    // 1. Settings-only save on a dual-role A/B extraction MUST omit both targetId and reasoningTargetId.
    const fieldsPicker = await screen.findByRole('button', { name: 'Field values model' })
    const reasoningPicker = await screen.findByRole('button', { name: 'Reasoning model' })
    expect(fieldsPicker).toHaveTextContent(/gpt-6\.3-astra/)
    expect(reasoningPicker).toHaveTextContent(/claude-sonnet-4-5/)

    fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
    await waitFor(() => expect(saveSelection).toHaveBeenCalledTimes(1))
    const firstCall = (saveSelection.mock.calls[0] as unknown as [string, Record<string, unknown>])[1]
    expect(firstCall.targetId).toBeUndefined()
    expect(firstCall.reasoningTargetId).toBeUndefined()

    // 2. Switching Field values to another model on the SAME connection (`conn-1::gpt-5`) and clearing Reasoning -> forwards targetId + reasoningTargetId: null.
    fireEvent.click(fieldsPicker)
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5 · Codex CLI/i }))
    fireEvent.click(reasoningPicker)
    fireEvent.click(await screen.findByRole('option', { name: /Follow field values model/i }))

    fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
    await waitFor(() => expect(saveSelection).toHaveBeenCalledTimes(2))
    expect(saveSelection).toHaveBeenLastCalledWith(
      'ext-1',
      expect.objectContaining({
        expectedVersion: 3,
        schemaRevisionId: 'schema-rev-1',
        targetId: 'conn-1::gpt-5',
        reasoningTargetId: null,
      }),
    )
    expect(onSaved).toHaveBeenCalledTimes(2)
    expect(fetchSpy).not.toHaveBeenCalled()
    view.unmount()
  })

  it('uses engine 4,096 automatic Catalog reserve and tightest dual-role bounds in DurableInputs (P4-18)', async () => {
    setDefaultDurableApiForbidden(true)
    const limitsByKey: Record<string, { contextTokens: number; maxTokens: number }> = {
      'conn-big::gpt-5': { contextTokens: 128_000, maxTokens: 32_768 },
      'conn-small::qwen': { contextTokens: 32_768, maxTokens: 8_192 },
    }
    const api = makeMockApi({
      capabilities: { localSelectionControls: true },
      readExtractionModels: vi.fn(async () => ({
        defaults: { fields: 'conn-big::gpt-5', reasoning: 'conn-big::gpt-5' },
        models: [
          { key: 'conn-big::gpt-5', repo: 'gpt-5 · OpenAI', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
          { key: 'conn-small::qwen', repo: 'qwen · Ollama', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
        ],
      })),
      getTargetLimits: (id) => (id ? (limitsByKey[id] ?? null) : limitsByKey['conn-big::gpt-5']!),
    })

    // 100k input budget on 128k/32k model with unset output_tokens -> 100k + 4,096 = 104,096 <= 128k -> ACCEPTED!
    const singleView = render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt({ strategy: 'CATALOG' })}
          state={makeState({
            selection: {
              ...makeState().selection,
              target: { id: 'conn-big', model: 'gpt-5', contextTokens: 128_000, maxTokens: 32_768 },
              method: { models: null, settings: { unified: { defaults: 12, input_tokens: 100_000, overlap: 2, candidates: 4, headings: true, entry_version: 13 } } },
            } as never,
          })}
          acknowledged={3}
          currentSchema="schema-rev-1"
          onSaved={() => {}}
          onEdited={async () => {}}
          onCancel={() => {}}
        />
      </DurableApiProvider>,
    )
    expect(await screen.findByText(/32,768 reply tokens, 128,000 total context tokens/i)).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save pending inputs' })).toBeEnabled()
    singleView.unmount()

    // Pairing 128k fields with 32k/8k reasoning model MUST enforce the tighter 32,768 context limit!
    const dualView = render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt({ strategy: 'CATALOG' })}
          state={makeState({
            selection: {
              ...makeState().selection,
              target: { id: 'conn-big', model: 'gpt-5', contextTokens: 128_000, maxTokens: 32_768 },
              reasoningTarget: { id: 'conn-small', model: 'qwen', contextTokens: 32_768, maxTokens: 8_192 },
              method: { models: null, settings: { unified: { defaults: 12, input_tokens: 40_000, overlap: 2, candidates: 4, headings: true, entry_version: 13 } } },
            } as never,
          })}
          acknowledged={3}
          currentSchema="schema-rev-1"
          onSaved={() => {}}
          onEdited={async () => {}}
          onCancel={() => {}}
        />
      </DurableApiProvider>,
    )
    expect(await screen.findByText(/8,192 reply tokens, 32,768 total context tokens/i)).toBeVisible()
    expect(await screen.findByRole('alert')).toHaveTextContent(/32,768/)
    expect(screen.getByRole('button', { name: 'Save pending inputs' })).toBeDisabled()
    dualView.unmount()
  })

  it.each([2, 3])('returns from a named decision cut to live results at decision version %i', async liveVersion => {
    setDefaultDurableApiForbidden(true)
    const livePage = makePage([makeValue({ modelValue: 'Live' })], { snapshotVersion: 1, feedbackVersion: liveVersion })
    const historicalPage = makePage([makeValue({ modelValue: 'Finalized' })], {
      snapshotVersion: 1,
      feedbackVersion: 2,
      finalization: { id: 'fin-1', snapshotVersion: 1, feedbackVersion: 2, createdAt: '2026-12-10T10:00:00Z' },
    } as never)
    const api = makeMockApi({
      readHead: vi.fn(async () => makeState({ snapshotVersion: 1, feedbackVersion: liveVersion })),
      readValues: vi.fn(async (_id, query) => (Number(query.feedbackVersion) === 2 ? historicalPage : livePage)),
    })
    const reader = createDurableReader(makeAttempt(), api)
    const cuts: Array<{ extractionId: string; snapshotVersion: number; feedbackVersion: number; readOnly: boolean; historical?: boolean } | null> = []

    render(
      <DurableApiProvider api={api}>
        <DurableResults
          attempt={makeAttempt()}
          reader={reader}
          initialCut={{ snapshotVersion: 1, feedbackVersion: 2 }}
          drafts={createCellDrafts()}
          document={null}
          documentRevisionId="src-rev-1"
          currentSchema={null}
          sourceDocumentName="Catalog.pdf"
          onEvidence={() => {}}
          selection={createSelectionChannel()}
          onDisplayedCut={(cut) => cuts.push(cut)}
        />
      </DurableApiProvider>,
    )

    await waitFor(() => {
      expect(cuts.at(-1)).toEqual({
        extractionId: 'ext-1',
        snapshotVersion: 1,
        feedbackVersion: 2,
        readOnly: true,
        historical: true,
        pinnedCut: true,
      })
    })

    const showLatestBtn = await screen.findByRole('button', { name: 'Show the latest results' })
    fireEvent.click(showLatestBtn)

    await waitFor(() => {
      expect(cuts.at(-1)).toEqual({
        extractionId: 'ext-1',
        snapshotVersion: 1,
        feedbackVersion: liveVersion,
        readOnly: false,
        historical: false,
        pinnedCut: false,
      })
    })
    expect(screen.queryByRole('button', { name: 'Show the latest results' })).toBeNull()
    reader.dispose()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('keeps an in-flight whole-value save tracked across value-row unmounts and surfaces late failures (#13)', async () => {
    setDefaultDurableApiForbidden(true)
    const v1 = makeValue({ id: 'rec-0:title', modelValue: 'First' })
    const v2 = makeValue({ id: 'rec-0:author', fieldId: 'author', path: ['records', 0, 'author'], node: { id: 'author', name: 'author', type: 'string' }, modelValue: 'Second' })
    const saveGate = deferred<never>()
    const api = makeMockApi({
      readValues: vi.fn(async () => makePage([v1, v2])),
      saveCorrection: vi.fn(() => saveGate.promise),
    })
    const reader = createDurableReader(makeAttempt(), api)
    let flushHandle: DurableResultsFlushHandle | null = null

    render(
      <DurableApiProvider api={api}>
        <DurableResults
          attempt={makeAttempt()}
          reader={reader}
          drafts={createCellDrafts()}
          document={null}
          documentRevisionId="src-rev-1"
          currentSchema={null}
          sourceDocumentName="Catalog.pdf"
          onEvidence={() => {}}
          selection={createSelectionChannel()}
          onRegisterFlush={(handle) => { flushHandle = handle }}
        />
      </DurableApiProvider>,
    )

    // Open value 1, start a slow whole-value Approve save, then immediately switch to value 2 (unmounting value 1's ValueReview).
    const row1 = await screen.findByRole('button', { name: /title/i })
    fireEvent.click(row1)
    fireEvent.click(await screen.findByRole('button', { name: /^Approve$/i }))
    expect(api.saveCorrection).toHaveBeenCalledTimes(1)
    expect(flushHandle!.hasPending()).toBe(true)

    const row2 = screen.getByRole('button', { name: /author/i })
    fireEvent.click(row2)
    // Switching rows MUST NOT drop the in-flight save guard!
    expect(flushHandle!.hasPending()).toBe(true)

    let flushSettled = false
    const flushResult = flushHandle!.flush().then(
      () => { flushSettled = true; return 'ok' },
      (err: Error) => { flushSettled = true; return `err:${err.message}` },
    )
    await Promise.resolve()
    expect(flushSettled).toBe(false)

    // Late rejection after unmount must abort flush AND surface in DurableResults's alert banner.
    await act(async () => {
      saveGate.reject(new Error('Keyring locked'))
      await Promise.resolve()
    })
    expect(await flushResult).toBe('err:Keyring locked')
    expect(await screen.findByRole('alert')).toHaveTextContent('Keyring locked')
    reader.dispose()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('clears discarded reprocessing checkboxes so they never leak into a later staged selection (#14)', async () => {
    setDefaultDurableApiForbidden(true)
    const v1 = makeValue({ id: 'rec-0:title', modelValue: 'First' })
    const selB = { ...makeState().selection, id: 'sel-B', ordinal: 2 }
    const selC = { ...makeState().selection, id: 'sel-C', ordinal: 3 }
    let currentState = makeState({ status: 'PAUSED', controlVersion: 4, pendingSelection: selB } as never)
    const adoptSelection = vi.fn(async () => undefined)
    const control = vi.fn(async (_id: string, body: { action: string }) => {
      if (body.action === 'discard') {
        currentState = makeState({ status: 'PAUSED', controlVersion: 5, pendingSelection: null } as never)
      }
      return { controlVersion: 5, status: 'PAUSED' as const, pendingResume: false }
    })
    const api = makeMockApi({
      readHead: vi.fn(async () => currentState),
      readValues: vi.fn(async () => makePage([v1])),
      control,
      adoptSelection,
    })
    const reader = createDurableReader(makeAttempt({ executionStatus: 'PAUSED' }), api)

    render(
      <DurableApiProvider api={api}>
        <DurableResults
          attempt={makeAttempt({ executionStatus: 'PAUSED' })}
          reader={reader}
          drafts={createCellDrafts()}
          document={null}
          documentRevisionId="src-rev-1"
          currentSchema={null}
          sourceDocumentName="Catalog.pdf"
          onEvidence={() => {}}
          selection={createSelectionChannel()}
        />
      </DurableApiProvider>,
    )

    // Check completed value for reprocessing under selB, then Discard selB.
    const checkbox = await screen.findByRole('checkbox', { name: /title/i })
    fireEvent.click(checkbox)
    expect((checkbox as HTMLInputElement).checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(control).toHaveBeenCalledTimes(1))

    // Stage an unrelated selection selC and apply without touching reprocessing checkboxes -> must submit [].
    currentState = makeState({ status: 'PAUSED', controlVersion: 6, pendingSelection: selC } as never)
    await act(async () => { await reader.refresh() })

    const applyBtn = await screen.findByRole('button', { name: 'Apply changes' })
    fireEvent.click(applyBtn)
    await waitFor(() => expect(adoptSelection).toHaveBeenCalledTimes(1))
    expect(adoptSelection).toHaveBeenCalledWith('ext-1', expect.objectContaining({
      selectionId: 'sel-C',
      reprocessValueIds: [],
    }))
    reader.dispose()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('caps Catalog token budgets to connection limits and saves the advanced Article method in localSelectionControls (#18)', async () => {
    setDefaultDurableApiForbidden(true)
    const saveSelection = vi.fn(async () => undefined)
    const api = makeMockApi({
      capabilities: { localSelectionControls: true },
      readExtractionModels: vi.fn(async () => ({
        defaults: { fields: 'conn-compat', reasoning: 'conn-compat' },
        models: [
          { key: 'conn-compat', repo: 'llama · OpenAI compatible (http://localhost:11434/v1)', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
        ],
      })),
      getTargetLimits: () => ({ contextTokens: 32_768, maxTokens: 8_192 }),
      saveSelection,
    })

    // 1. Catalog: enforces maxTokens=8,192 and contextTokens=32,768.
    const catalogView = render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt({ strategy: 'CATALOG' })}
          state={makeState({
            selection: {
              ...makeState().selection,
              method: { models: null, settings: { unified: { defaults: 12, input_tokens: 28_000, output_tokens: 16_384, overlap: 100, candidates: 4, headings: true, entry_version: 13 } } },
            } as never,
          })}
          acknowledged={3}
          currentSchema="schema-rev-1"
          onSaved={() => {}}
          onEdited={async () => {}}
          onCancel={() => {}}
        />
      </DurableApiProvider>,
    )
    expect(await screen.findByText(/8,192 reply tokens/i)).toBeVisible()
    const alerts = await screen.findAllByRole('alert')
    expect(alerts.some(el => /exceeds this connection’s maximum of 8,192/i.test(el.textContent ?? ''))).toBe(true)
    expect(alerts.some(el => /exceeds this connection’s context limit of 32,768/i.test(el.textContent ?? ''))).toBe(true)
    expect(screen.getByRole('button', { name: 'Save pending inputs' })).toBeDisabled()
    catalogView.unmount()

    // Article uses the same controls locally and saves a changed context mode for this run.
    render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt({ strategy: 'ARTICLE' })}
          state={makeState({
            strategy: 'ARTICLE',
            selection: {
              ...makeState().selection,
              method: { models: null, settings: { article: { context: 'full', grounding: 'semantic', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 } } },
            } as never,
          })}
          acknowledged={3}
          currentSchema="schema-rev-1"
          onSaved={() => {}}
          onEdited={async () => {}}
          onCancel={() => {}}
        />
      </DurableApiProvider>,
    )
    expect(await screen.findByRole('radio', { name: 'Full source' })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: 'Bounded source units' }))
    const settings = screen.getByRole('combobox', { name: 'One-record setting' })
    const rendering = screen.getByRole('option', { name: /Source representation/ }) as HTMLOptionElement
    fireEvent.change(settings, { target: { value: rendering.value } })
    fireEvent.click(screen.getByRole('radio', { name: 'Structured blocks and tables' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
    await waitFor(() => expect(saveSelection).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      method: expect.objectContaining({ settings: expect.objectContaining({
        article: expect.objectContaining({ context: 'bounded', rendering: 'structured' }),
      }) }),
    })))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('P4R2-12 & P4R2-13: forwards expectedControlVersion, keeps omitted pending targets on concurrency edits, and isolates historical endpoint/limit descriptors', async () => {
    setDefaultDurableApiForbidden(true)
    const saveSelection = vi.fn<(id: string, body: Record<string, unknown>) => Promise<void>>(async () => undefined)
    const oldTarget = {
      id: 'conn-1',
      model: 'gpt-5-mini',
      provider: 'openai-compatible',
      baseUrl: 'https://old.example/v1',
      credential: 'session',
      contextTokens: 32_768,
      maxTokens: 8_192,
    }
    const newTargetKey = 'conn-1::gpt-5-mini::openai-compatible::https://new.example/v1::session::128000::32768'
    const oldTargetKey = 'conn-1::gpt-5-mini::openai-compatible::https://old.example/v1::session::32768::8192'

    const api = makeMockApi({
      capabilities: { localSelectionControls: true },
      readExtractionModels: vi.fn(async () => ({
        defaults: { fields: newTargetKey, reasoning: newTargetKey },
        models: [
          {
            key: newTargetKey,
            repo: 'gpt-5-mini · OpenAI compatible (https://new.example/v1)',
            roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[],
            reachable: true,
            serving: true,
          },
        ],
      })),
      getTargetLimits: (fieldsKey) =>
        fieldsKey === oldTargetKey
          ? { contextTokens: 32_768, maxTokens: 8_192 }
          : { contextTokens: 128_000, maxTokens: 32_768 },
      saveSelection,
    })

    // 1. P4R2-13: Historical selection pinned to old.example (32k/8k) while live conn-1 moved to new.example (128k/32k).
    // While unchanged, DurableInputs must still validate against 32k/8k (blocking 16,384 output_tokens!) and show old.example!
    const historicalView = render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt({ strategy: 'CATALOG' })}
          state={makeState({
            controlVersion: 7,
            selection: {
              ...makeState().selection,
              target: oldTarget,
              reasoningTarget: null,
              method: { models: null, settings: { unified: { defaults: 12, input_tokens: 20_000, output_tokens: 16_384, overlap: 2, candidates: 4, headings: true, entry_version: 13 } } },
            } as never,
          } as never)}
          acknowledged={7}
          currentSchema="schema-rev-1"
          onSaved={() => {}}
          onEdited={async () => {}}
          onCancel={() => {}}
        />
      </DurableApiProvider>,
    )
    expect(await screen.findByText(/8,192 reply tokens/i)).toBeVisible()
    expect(screen.getByText(/https:\/\/old\.example\/v1/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save pending inputs' })).toBeDisabled()

    // Switching explicitly to the live new.example destination clears the 8k error and emits targetId = newTargetKey + expectedControlVersion = 7!
    fireEvent.click(screen.getByRole('button', { name: 'Field values model' }))
    fireEvent.click(await screen.findByRole('option', { name: /^gpt-5-mini · OpenAI compatible \(https:\/\/new\.example\/v1\)$/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save pending inputs' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
    await waitFor(() => expect(saveSelection).toHaveBeenCalledTimes(1))
    expect(saveSelection).toHaveBeenLastCalledWith(
      'ext-1',
      expect.objectContaining({
        expectedVersion: 7,
        expectedControlVersion: 7,
        targetId: newTargetKey,
      }),
    )
    historicalView.unmount()

    // 2. P4R2-12: Reopening on a pending selection and changing ONLY concurrency omits both targetId & reasoningTargetId and sends expectedControlVersion.
    saveSelection.mockClear()
    const pendingState = makeState({
      controlVersion: 9,
      pendingSelection: {
        ...makeState().selection,
        id: 'sel-pending',
        ordinal: 2,
        target: oldTarget,
        reasoningTarget: oldTarget,
        method: { models: null, settings: { unified: { defaults: 12, input_tokens: 16_000, output_tokens: 4_096, overlap: 2, candidates: 4, headings: true, entry_version: 13 } } },
      },
    } as never)
    render(
      <DurableApiProvider api={api}>
        <DurableInputs
          attempt={makeAttempt({ strategy: 'CATALOG' })}
          state={pendingState}
          acknowledged={9}
          currentSchema="schema-rev-1"
          onSaved={() => {}}
          onEdited={async () => {}}
          onCancel={() => {}}
        />
      </DurableApiProvider>,
    )
    const concurrencyInput = await screen.findByLabelText(/Concurrent requests/i)
    fireEvent.change(concurrencyInput, { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
    await waitFor(() => expect(saveSelection).toHaveBeenCalledTimes(1))
    const body = saveSelection.mock.calls[0]![1]
    expect(body.expectedControlVersion).toBe(9)
    expect(body.targetId).toBeUndefined()
    expect(body.reasoningTargetId).toBeUndefined()
    expect(body.catalogConcurrency).toBe(2)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('P4R7-9: hides Reprocess completed values, clears stale selections, and submits empty reprocessValueIds when requiresCleanRestart is true', async () => {
    setDefaultDurableApiForbidden(true)
    const fetchSpy = vi.fn(async () => { throw new Error('unexpected_fetch') })
    vi.stubGlobal('fetch', fetchSpy)

    const v1 = makeValue({ id: 'val-restored-1', recordId: 'rec-11111111' })
    const selB = { ...makeState().selection, id: 'sel-restored-B', ordinal: 2 }
    let currentState = makeState({ status: 'PAUSED', controlVersion: 5, pendingSelection: selB, requiresCleanRestart: false } as never)
    const adoptSelection = vi.fn(async () => undefined)
    const api = makeMockApi({
      readHead: vi.fn(async () => currentState),
      readValues: vi.fn(async () => makePage([v1])),
      adoptSelection,
    })
    const reader = createDurableReader(makeAttempt({ executionStatus: 'PAUSED' }), api)

    render(
      <DurableApiProvider api={api}>
        <DurableResults
          attempt={makeAttempt({ executionStatus: 'PAUSED' })}
          reader={reader}
          drafts={createCellDrafts()}
          document={null}
          documentRevisionId="src-rev-1"
          currentSchema={null}
          sourceDocumentName="Restored.pdf"
          onEvidence={() => {}}
          selection={createSelectionChannel()}
        />
      </DurableApiProvider>,
    )

    // Initially selective reprocessing is offered; check a completed value.
    const checkbox = await screen.findByRole('checkbox', { name: /title/i })
    fireEvent.click(checkbox)
    expect((checkbox as HTMLInputElement).checked).toBe(true)

    // Backend reports requiresCleanRestart: true (e.g. restored archive replacing provider).
    currentState = makeState({ status: 'PAUSED', controlVersion: 6, pendingSelection: selB, requiresCleanRestart: true } as never)
    await act(async () => { await reader.refresh() })

    expect(screen.queryByText(/Reprocess completed values/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /title/i })).not.toBeInTheDocument()
    expect(screen.getByText(/all records will be processed again/i)).toBeInTheDocument()

    // Applying changes submits empty reprocessValueIds even though a checkbox was checked before clean-restart became active!
    fireEvent.click(screen.getByRole('button', { name: 'Apply changes' }))
    await waitFor(() => expect(adoptSelection).toHaveBeenCalledTimes(1))
    expect(adoptSelection).toHaveBeenCalledWith('ext-1', expect.objectContaining({
      selectionId: 'sel-restored-B',
      reprocessValueIds: [],
    }))
    reader.dispose()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
