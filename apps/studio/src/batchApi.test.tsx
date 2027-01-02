// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { Component, useEffect, type ReactNode } from 'react'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import type { SchemaNode } from 'extraction/schema'
import type { BatchExtraction } from '../shared/batchExtraction.contract'
import type { ModelConfig } from '../shared/modelConfig.contract'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import {
  defaultHttpBatchApi,
  DESKTOP_HTTP_FORBIDDEN_ERROR,
  getDefaultBatchApi,
  isDefaultBatchApiForbidden,
  setDefaultBatchApiForbidden,
  useBatchApi,
  type BatchActionConfirmation,
  type BatchApi,
  type ExtractionSchemaListItem,
} from './batchApi'
import { BatchApiProvider } from './BatchApiProvider'
import {
  setDefaultDurableApiForbidden,
  type DurableApi,
} from './durableApi'
import { DurableApiProvider } from './DurableApiProvider'
import type { DurableState } from './durableExtractionApi'
import {
  defaultHttpProjectApi,
  getDefaultProjectApi,
  isDefaultProjectApiForbidden,
  setDefaultProjectApiForbidden,
  useProjectApi,
  type ProjectApi,
} from './projectApi'
import { ProjectApiProvider } from './ProjectApiProvider'
import { useSavedMethod } from './savedMethod'
import { stopBatchExtraction } from './stopBatchExtraction'
import BatchCompareScreen from './projectContexts/BatchCompareScreen'
import BatchExtractionsPanel from './projectContexts/BatchExtractionsPanel'
import { BatchPreparation } from './projectContexts/BatchPreparation'
import BatchReviewGrid from './projectContexts/BatchReviewGrid'
import { listProjectExtractions } from './projectContexts/batchExtractions'
import { loadBatchComparison } from './projectContexts/loadBatchComparison'
import ProjectContextPage from './projectContexts/ProjectContextPage'
import { ProjectContextsProvider } from './projectContexts/ProjectContextsProvider'
import { exportProjectResults } from './projectContexts/projectExport'
import { StudioHome } from './projectContexts/StudioHome'
import { listProjectContexts, provisionalSummary, type ProjectContext } from './projectContexts/transport'
import { useProjectContexts } from './projectContexts/useProjectContexts'
import { useProjectPins } from './projectContexts/useProjectPins'
import { useSourceDocumentDownload } from './projectContexts/useSourceDocumentDownload'

const PROJECT_ID = '51000000-0000-4000-8000-000000000001'
const PROJECT_ID_2 = '51000000-0000-4000-8000-000000000002'
const DOC_A_ID = '51000000-0000-4000-8001-000000000001'
const DOC_B_ID = '51000000-0000-4000-8001-000000000002'
const SRC_REV_A = '51000000-0000-4000-8002-000000000001'
const SRC_REV_B = '51000000-0000-4000-8002-000000000002'
const SCHEMA_ID = '51000000-0000-4000-8003-000000000001'
const REV_1 = '51000000-0000-4000-8004-000000000001'
const EXT_A1 = '51000000-0000-4000-8006-000000000001'
const EXT_B1 = '51000000-0000-4000-8006-000000000002'
const EXT_A2 = '51000000-0000-4000-8006-000000000003'
const BATCH_1 = '51000000-0000-4000-8007-000000000001'
const BATCH_2 = '51000000-0000-4000-8007-000000000002'

const titleNode: SchemaNode = { id: 'title', name: 'Title', type: 'string' }

const baseConfig: ModelConfig = {
  connections: [],
  routes: { schemaSuggestion: null, interaction: null },
  extractionModels: {},
  ingestionModels: {},
  extractionSettings: { article: REFERENCE_ARTICLE },
}

function makeRevision(overrides: Partial<SchemaRevision> = {}): SchemaRevision {
  return {
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T10:00:00.000Z',
    stabilisedAt: '2026-12-01T10:05:00.000Z',
    recordDescription: 'One article',
    recordScope: 'document',
    schemaNodes: [titleNode],
    ...overrides,
  }
}

function makeSchemaListItem(overrides: Partial<ExtractionSchemaListItem> = {}): ExtractionSchemaListItem {
  const rev = makeRevision()
  return {
    extractionSchemaId: SCHEMA_ID,
    name: 'Articles Template',
    createdAt: rev.createdAt,
    currentRevision: {
      schemaRevisionId: rev.schemaRevisionId,
      revisionNumber: rev.revisionNumber,
      origin: rev.origin,
      createdAt: rev.createdAt,
    },
    ...overrides,
  }
}

function makeBatch(overrides: Partial<BatchExtraction> = {}): BatchExtraction {
  return {
    batchExtractionId: BATCH_1,
    projectContextId: PROJECT_ID,
    schemaRevisionId: REV_1,
    extractionSchemaId: SCHEMA_ID,
    extractionSchemaName: 'Articles Template',
    schemaRevisionNumber: 1,
    strategy: 'ARTICLE',
    trial: false,
    executionStatus: 'COMPLETED',
    createdAt: '2026-12-01T11:00:00.000Z',
    members: [
      {
        extractionId: EXT_A1,
        sourceDocumentId: DOC_A_ID,
        sourceRepresentationRevisionId: SRC_REV_A,
        executionStatus: 'COMPLETED',
        completed: true,
        reviewable: true,
        missingCount: 0,
        currentReview: null,
      },
    ],
    ...overrides,
  } as BatchExtraction
}

function makeDurableState(overrides: Partial<DurableState> = {}): DurableState {
  return {
    extractionId: EXT_A1,
    projectId: PROJECT_ID,
    sourceDocumentId: DOC_A_ID,
    sourceRevisionId: SRC_REV_A,
    strategy: 'ARTICLE',
    status: 'COMPLETED',
    controlVersion: 2,
    snapshotVersion: 1,
    feedbackVersion: 0,
    pendingResume: false,
    pendingSelection: null,
    selection: {
      id: 'sel-1',
      ordinal: 1,
      schemaRevisionId: REV_1,
      schemaTree: { recordDescription: 'One article', schemaNodes: [titleNode] },
      method: { models: null, settings: { reader: 'vision-v1' as const } },
    },
    records: [{ ordinal: 0, page: 1 }],
    reading: [],
    failure: null,
    ...overrides,
  } as unknown as DurableState
}

function makeDurablePage(
  extractionId: string,
  modelValue: string,
  overrides: Partial<DurablePage> = {},
): DurablePage {
  return {
    extractionId,
    snapshotVersion: 1,
    feedbackVersion: 0,
    finalization: null,
    status: 'COMPLETED',
    values: [
      {
        id: `${extractionId}:title`,
        recordId: 'record-0',
        fieldId: 'title',
        path: ['records', 0, 'title'],
        selectionId: 'sel-1',
        schemaRevisionId: REV_1,
        node: titleNode,
        modelValue,
        evidence: [],
        links: [],
        grounding: 'ungrounded',
        processing: 'saved',
        lineage: [],
        correction: null,
        historicalCorrection: null,
        correctionCompatibility: 'compatible',
      } as unknown as DurablePage['values'][number],
    ],
    total: 1,
    next: null,
    reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 },
    coverage: null,
    schemaRevisionId: REV_1,
    schemaRevisions: [],
    ...overrides,
  } as unknown as DurablePage
}

function makeMockDurableApi(overrides: Partial<DurableApi> = {}): DurableApi {
  return {
    readHead: vi.fn(async (id: string) => makeDurableState({ extractionId: id })),
    readValues: vi.fn(async (id: string) =>
      makeDurablePage(id, id === EXT_A2 ? 'Updated Title' : 'Original Title'),
    ),
    readValue: vi.fn(async (id: string) => makeDurablePage(id, 'Original Title')),
    saveCorrection: vi.fn(async () => ({
      id: '51000000-0000-4000-8009-000000000001' as const,
      revision: 1,
      feedbackVersion: 1,
      included: true,
    })),
    saveCell: vi.fn(async () => ({}) as never),
    readSource: vi.fn(async () => ({ document: {} as never, markdown: '' })),
    control: vi.fn(async () => ({
      controlVersion: 3,
      status: 'STOPPED' as const,
      pendingResume: false,
    })),
    finalize: vi.fn(async () => undefined),
    saveSelection: vi.fn(async () => undefined),
    adoptSelection: vi.fn(async () => undefined),
    readHistory: vi.fn(async () => ({ snapshots: [], feedback: [], selections: [], finalizations: [] } as never)),
    readHistorySummary: vi.fn(async () => ({ snapshots: 1, feedback: 0, finalizations: 0 } as never)),
    readDocumentHistory: vi.fn(async () => ({ extractions: [] } as never)),
    readValueHistory: vi.fn(async () => ({ entries: [] } as never)),
    readExtractionModels: vi.fn(async () => null),
    listSchemaRevisions: vi.fn(async () => {
      const rev = makeRevision()
      return [
        {
          schemaRevisionId: rev.schemaRevisionId,
          extractionSchemaId: rev.extractionSchemaId,
          revisionNumber: rev.revisionNumber,
          origin: rev.origin,
          createdAt: rev.createdAt,
          stabilisedAt: rev.stabilisedAt,
          recordScope: rev.recordScope,
          summary: 'Initial template',
        },
      ]
    }),
    getSchemaRevision: vi.fn(async () => makeRevision()),
    exportResult: vi.fn(async () => true),
    exportCompare: vi.fn(async () => undefined),
    ...overrides,
  }
}

function makeMockBatchApi(overrides: Partial<BatchApi> = {}): BatchApi {
  const batch = makeBatch()
  return {
    readBatchHistory: vi.fn(async () => []),
    listProjectExtractions: vi.fn(async () => ({
      batchExtractions: [batch],
      latestExtractions: [],
      reviewedExtractions: [],
      newestExtractionIds: [EXT_A1],
    })),
    openBatchExtraction: vi.fn(async () => ({
      disposition: 'created' as const,
      batchExtraction: makeBatch({ batchExtractionId: BATCH_2 }),
    })),
    estimateBatchExtraction: vi.fn(async () => ({
      available: false,
      estimatedMs: null,
      estimatedQueueWaitMs: null,
      calibrationSource: 'fallback' as const,
      sampleCount: 0,
      documentCount: 1,
      totalPages: 1,
    })),
    compareBatchExtractions: vi.fn(async () => {
      throw Object.assign(new Error('Unsupported'), { code: 'unsupported_operation' })
    }),
    listExtractionSchemas: vi.fn(async () => [makeSchemaListItem()]),
    readSavedMethod: vi.fn(async () => ({ config: baseConfig })),
    listSchemaSuggestions: vi.fn(async () => []),
    createSchemaSuggestion: vi.fn(async () => {
      throw new Error('suggestions disabled')
    }),
    applySchemaSuggestion: vi.fn(async () => {
      throw new Error('suggestions disabled')
    }),
    stopSchemaSuggestion: vi.fn(async () => {
      throw new Error('suggestions disabled')
    }),
    retrySchemaSuggestion: vi.fn(async () => {
      throw new Error('suggestions disabled')
    }),
    exportBatch: vi.fn(async () => true),
    exportBatchCompare: vi.fn(async () => undefined),
    capabilities: {
      schemaSuggestions: false,
      liveEstimate: false,
      batchCompareProjection: false,
    },
    ...overrides,
  }
}

function makeProject(id: string, name: string, sourceDocumentCount = 1): ProjectContext {
  return {
    projectContextId: id,
    name,
    createdAt: '2026-12-01T09:00:00.000Z',
    sourceDocumentCount,
    summary: {
      ...provisionalSummary('2026-12-01T09:00:00.000Z', sourceDocumentCount),
      currentSchemaRevisionId: REV_1,
      schemaStabilised: true,
    },
  }
}

function makeMockProjectApi(overrides: Partial<ProjectApi> = {}): ProjectApi {
  const projectA = makeProject(PROJECT_ID, 'Alpha Project', 1)
  const projectB = makeProject(PROJECT_ID_2, 'Beta Project', 0)
  const pins = new Set<string>([PROJECT_ID_2])
  return {
    listProjectContexts: vi.fn(async () => ({
      projectContexts: [projectA, projectB],
      recentActivity: [],
    })),
    getProjectContextWithDocuments: vi.fn(async (projectContextId: string) => ({
      projectContext: {
        projectContextId,
        name: projectContextId === PROJECT_ID ? 'Alpha Project' : 'Beta Project',
        createdAt: '2026-12-01T09:00:00.000Z',
      },
      sourceDocuments:
        projectContextId === PROJECT_ID
          ? [
              {
                sourceDocumentId: DOC_A_ID,
                name: 'Report-A.pdf',
                createdAt: '2026-12-01T09:10:00.000Z',
                pageCount: 4,
              },
            ]
          : [],
    })),
    createProjectContext: vi.fn(async (name: string) => ({
      projectContextId: '51000000-0000-4000-8000-000000000099',
      name,
      createdAt: '2026-12-02T09:00:00.000Z',
    })),
    renameProjectContext: vi.fn(async (projectContextId: string, name: string) => ({
      projectContextId,
      name,
      createdAt: '2026-12-01T09:00:00.000Z',
    })),
    deleteProjectContext: vi.fn(async () => undefined),
    deleteSourceDocument: vi.fn(async () => undefined),
    ingestSourceDocument: vi.fn(async () => ({ kind: 'admitted' as const, workflowId: 'wf-1' })),
    listSourceIngestions: vi.fn(async () => ({ ingestions: [], absent: [] })),
    retrySourceIngestion: vi.fn(async () => ({ kind: 'admitted' as const, workflowId: 'wf-2' })),
    dismissSourceIngestion: vi.fn(async () => undefined),
    getDocumentReopenSnapshot: vi.fn(async () => ({}) as never),
    reprocessSourceDocument: vi.fn(async () => ({}) as never),
    searchSourceDocuments: vi.fn(async () => ({
      total: 0,
      documents: [],
    })),
    downloadSource: vi.fn(async () => undefined),
    readPins: vi.fn(async () => new Set(pins)),
    togglePin: vi.fn(async (projectContextId: string) => {
      if (pins.has(projectContextId)) pins.delete(projectContextId)
      else pins.add(projectContextId)
      return new Set(pins)
    }),
    capabilities: {
      spreadsheets: false,
      evaluationRounds: false,
    },
    ...overrides,
  }
}

class ErrorBoundary extends Component<
  { onError: (error: Error) => void; children: ReactNode },
  { caught: boolean }
> {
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
  setDefaultBatchApiForbidden(false)
  setDefaultProjectApiForbidden(false)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('BatchApi and ProjectApi fail-closed Desktop guards', () => {
  it('blocks every uninjected default BatchApi and ProjectApi method with desktop_http_forbidden and zero fetch calls', async () => {
    expect(isDefaultBatchApiForbidden()).toBe(false)
    expect(isDefaultProjectApiForbidden()).toBe(false)
    setDefaultDurableApiForbidden(true)
    setDefaultBatchApiForbidden(true)
    setDefaultProjectApiForbidden(true)
    expect(isDefaultBatchApiForbidden()).toBe(true)
    expect(isDefaultProjectApiForbidden()).toBe(true)

    expect(() => getDefaultBatchApi()).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => getDefaultProjectApi()).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

    expect(() => defaultHttpBatchApi.listProjectExtractions(PROJECT_ID)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpBatchApi.readBatchHistory(PROJECT_ID, { batchExtractionId: PROJECT_ID })).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() =>
      defaultHttpBatchApi.openBatchExtraction({
        projectContextId: PROJECT_ID,
        schemaRevisionId: REV_1,
        strategy: 'ARTICLE',
        sourceDocumentIds: [DOC_A_ID],
        method: { models: null, settings: { reader: 'vision-v1' as const } },
      }),
    ).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() =>
      defaultHttpBatchApi.estimateBatchExtraction({
        projectContextId: PROJECT_ID,
        schemaRevisionId: REV_1,
        sourceDocumentIds: [DOC_A_ID],
      }),
    ).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() =>
      defaultHttpBatchApi.compareBatchExtractions({
        projectContextId: PROJECT_ID,
        baselineBatchId: BATCH_1,
        targetBatchId: BATCH_2,
      }),
    ).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpBatchApi.listExtractionSchemas(PROJECT_ID)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(defaultHttpBatchApi.readSavedMethod()).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpBatchApi.subscribeSavedMethod?.(() => {})).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpBatchApi.listSchemaSuggestions(PROJECT_ID)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpBatchApi.createSchemaSuggestion(PROJECT_ID, [DOC_A_ID], 'displayed routes')).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpBatchApi.applySchemaSuggestion(PROJECT_ID, 'sug-1')).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpBatchApi.stopSchemaSuggestion(PROJECT_ID, 'sug-1')).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpBatchApi.retrySchemaSuggestion(PROJECT_ID, 'sug-1', 1, 'displayed routes')).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    await expect(
      defaultHttpBatchApi.exportBatch({ batchExtractionId: BATCH_1, name: 'B' }, [], 'csv'),
    ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(
      defaultHttpBatchApi.exportBatchCompare({} as never),
    ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

    await expect(listProjectExtractions(PROJECT_ID)).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(stopBatchExtraction([makeBatch()])).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(
      loadBatchComparison(
        {
          projectContextId: PROJECT_ID,
          baseline: makeBatch(),
          target: makeBatch({ batchExtractionId: BATCH_2 }),
          documentName: () => 'A.pdf',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(
      exportProjectResults(
        PROJECT_ID,
        { summary: { currentSchemaRevisionId: REV_1 }, documents: [] },
        'Proj',
        'csv',
        { rowsRepresent: '__root__', otherRepeatedFields: 'preserve' },
      ),
    ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

    expect(() => defaultHttpProjectApi.listProjectContexts()).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpProjectApi.getProjectContextWithDocuments(PROJECT_ID)).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpProjectApi.createProjectContext('New')).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpProjectApi.renameProjectContext(PROJECT_ID, 'Renamed')).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpProjectApi.deleteProjectContext(PROJECT_ID)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpProjectApi.deleteSourceDocument(PROJECT_ID, DOC_A_ID)).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpProjectApi.listSourceIngestions(PROJECT_ID, [])).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpProjectApi.retrySourceIngestion(PROJECT_ID, 'wf-1')).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpProjectApi.dismissSourceIngestion(PROJECT_ID, 'wf-1')).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() => defaultHttpProjectApi.getDocumentReopenSnapshot(PROJECT_ID, DOC_A_ID)).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    expect(() =>
      defaultHttpProjectApi.reprocessSourceDocument(PROJECT_ID, DOC_A_ID, {
        requestKey: 'k',
        expectedRepresentationId: SRC_REV_A,
        layout: 'pages',
      }),
    ).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() =>
      defaultHttpProjectApi.searchSourceDocuments('q', 1, new AbortController().signal),
    ).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    await expect(
      defaultHttpProjectApi.downloadSource(PROJECT_ID, DOC_A_ID, 'a.pdf'),
    ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpProjectApi.readPins()).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpProjectApi.togglePin(PROJECT_ID)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
    expect(() => defaultHttpProjectApi.subscribeSchemaSync?.(null, () => {})).toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )
    await expect(listProjectContexts(new AbortController().signal)).rejects.toThrow(
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    )

    const caught: Error[] = []
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    function BatchProbe() {
      useBatchApi()
      return <span>ok</span>
    }
    function ProjectProbe() {
      useProjectApi()
      return <span>ok</span>
    }
    render(
      <>
        <ErrorBoundary onError={(error) => caught.push(error)}>
          <BatchProbe />
        </ErrorBoundary>
        <ErrorBoundary onError={(error) => caught.push(error)}>
          <ProjectProbe />
        </ErrorBoundary>
      </>,
    )
    expect(caught.map((e) => e.message)).toEqual([
      DESKTOP_HTTP_FORBIDDEN_ERROR,
      DESKTOP_HTTP_FORBIDDEN_ERROR,
    ])
    consoleError.mockRestore()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('Reused Studio Batch & Project orchestrators run fail-closed with injected APIs', () => {
  beforeEach(() => {
    setDefaultDurableApiForbidden(true)
    setDefaultBatchApiForbidden(true)
    setDefaultProjectApiForbidden(true)
  })

  it('mounts BatchPreparation with suggestions & estimates disabled, gates Run via batch consent, and handles invalid_batch_selection by code alone', async () => {
    const durableApi = makeMockDurableApi()
    const confirmations: BatchActionConfirmation[] = []
    let allowConfirm = false
    const confirmBatchAction = vi.fn(async (action: BatchActionConfirmation) => {
      confirmations.push(action)
      return allowConfirm
    })
    const openBatchExtraction = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Selection no longer valid.'), { code: 'invalid_batch_selection' }),
      )
      .mockResolvedValueOnce({
        disposition: 'created' as const,
        batchExtraction: makeBatch({ batchExtractionId: BATCH_2 }),
      })
    const batchApi = makeMockBatchApi({
      openBatchExtraction,
      capabilities: {
        schemaSuggestions: false,
        liveEstimate: false,
        batchCompareProjection: false,
        confirmBatchAction,
      },
    })
    const onOpened = vi.fn()

    render(
      <DurableApiProvider api={durableApi}>
        <BatchApiProvider api={batchApi}>
          <BatchPreparation
            projectContextId={PROJECT_ID}
            sourceDocuments={[{ sourceDocumentId: DOC_A_ID, name: 'Report-A.pdf', pageCount: 4 }]}
            batches={[]}
            kind="custom"
            initialSchemaRevisionId={REV_1}
            initialSelection={[DOC_A_ID]}
            saved={{ state: { status: 'ready', config: baseConfig }, refresh: vi.fn(async () => ({ config: baseConfig })) }}
            onCancel={vi.fn()}
            onOpened={onOpened}
          />
        </BatchApiProvider>
      </DurableApiProvider>,
    )

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Run 1 Source Document' })).toBeEnabled(),
    )

    // Suggestions option is hidden and neither suggestions nor estimates were fetched.
    expect(screen.queryByRole('option', { name: /Suggest fields/i })).not.toBeInTheDocument()
    expect(batchApi.listSchemaSuggestions).not.toHaveBeenCalled()
    expect(batchApi.estimateBatchExtraction).not.toHaveBeenCalled()

    // Declining batch-level consent aborts before calling openBatchExtraction.
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 Source Document' }))
    await waitFor(() => expect(confirmBatchAction).toHaveBeenCalledTimes(1))
    expect(confirmations[0]).toMatchObject({
      kind: 'open',
      projectContextId: PROJECT_ID,
      schemaRevisionId: REV_1,
      strategy: 'ARTICLE',
      sourceDocumentIds: [DOC_A_ID],
    })
    expect(openBatchExtraction).not.toHaveBeenCalled()

    // Approving consent submits; error code `invalid_batch_selection` (without HTTP 422) refreshes schemas.
    allowConfirm = true
    const listCallsBefore = vi.mocked(batchApi.listExtractionSchemas).mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 Source Document' }))
    await waitFor(() => expect(openBatchExtraction).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(vi.mocked(batchApi.listExtractionSchemas).mock.calls.length).toBeGreaterThan(listCallsBefore),
    )

    // Second approved attempt opens the batch.
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 Source Document' }))
    await waitFor(() => expect(onOpened).toHaveBeenCalledTimes(1))

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('mounts BatchExtractionsPanel end-to-end (members, Run again with code-only errors & consent, Resume, Stop, Export) without HTTP', async () => {
    const runningBatch = makeBatch({
      executionStatus: 'RUNNING',
      members: [
        {
          extractionId: EXT_A1,
          sourceDocumentId: DOC_A_ID,
          sourceRepresentationRevisionId: SRC_REV_A,
          executionStatus: 'RUNNING',
          completed: false,
          reviewable: false,
          missingCount: 0,
          currentReview: null,
        },
        {
          extractionId: EXT_B1,
          sourceDocumentId: DOC_B_ID,
          sourceRepresentationRevisionId: SRC_REV_B,
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
      ],
    })
    const durableApi = makeMockDurableApi({
      readHead: vi.fn(async () => makeDurableState({ status: 'RUNNING', controlVersion: 5 })),
      listSchemaRevisions: vi.fn(async () => {
        throw Object.assign(new Error('Not found'), { code: 'not_found' })
      }),
    })
    const confirmBatchAction = vi.fn(async () => true)
    const onResumeBatch = vi.fn(async () => undefined)
    const openBatchExtraction = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Selection changed.'), { code: 'invalid_batch_selection' }),
      )
    const batchApi = makeMockBatchApi({
      listProjectExtractions: vi.fn(async () => ({
        batchExtractions: [runningBatch],
        latestExtractions: [],
        reviewedExtractions: [],
        newestExtractionIds: [EXT_A1],
      })),
      openBatchExtraction,
      capabilities: {
        schemaSuggestions: false,
        liveEstimate: false,
        batchCompareProjection: false,
        confirmBatchAction,
      },
    })

    render(
      <DurableApiProvider api={durableApi}>
        <BatchApiProvider api={batchApi}>
          <BatchExtractionsPanel
            projectContextId={PROJECT_ID}
            sourceDocuments={[{ sourceDocumentId: DOC_A_ID, name: 'Report-A.pdf', pageCount: 4 }]}
            openBatchExtractionId={BATCH_1}
            pilotSchemaRevisionId={null}
            onNavigate={vi.fn()}
            onResumeBatch={onResumeBatch}
          />
        </BatchApiProvider>
      </DurableApiProvider>,
    )

    expect(await screen.findByText('Report-A.pdf')).toBeVisible()
    // listSchemaRevisions rejected with `{ code: 'not_found' }` (no HTTP 404 status) — Run again stays offered.
    const runAgain = screen.getByRole('button', { name: /Run again/i })
    await waitFor(() => expect(runAgain).toBeEnabled())

    const listCallsBefore = vi.mocked(batchApi.listProjectExtractions).mock.calls.length
    fireEvent.click(runAgain)
    await waitFor(() => expect(confirmBatchAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rerun' })))
    await waitFor(() => expect(openBatchExtraction).toHaveBeenCalledTimes(1))
    // `invalid_batch_selection` triggered reload without requiring HTTP 422.
    await waitFor(() =>
      expect(vi.mocked(batchApi.listProjectExtractions).mock.calls.length).toBeGreaterThan(listCallsBefore),
    )

    // Batch Resume routes through batch-level consent.
    fireEvent.click(screen.getByRole('button', { name: 'Resume batch' }))
    await waitFor(() => expect(confirmBatchAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'resume' })))
    await waitFor(() => expect(onResumeBatch).toHaveBeenCalledTimes(1))

    // Stop routes through DurableApi.readHead + DurableApi.control without HTTP.
    fireEvent.click(screen.getByRole('button', { name: /Stop/i }))
    await waitFor(() => expect(durableApi.control).toHaveBeenCalledWith(
      EXT_A1,
      expect.objectContaining({ expectedVersion: 5, action: 'stop' }),
    ))

    // Export routes through BatchApi.exportBatch with injected DurableApi.
    async function exportAs(name: string) {
      fireEvent.click(screen.getByRole('button', { name: 'Export' }))
      const dialog = await screen.findByRole('dialog')
      fireEvent.click(within(dialog).getByRole('button', { name }))
    }
    await exportAs('CSV file')
    expect(await screen.findByText(/Documents with no saved records have no rows/)).toBeVisible()
    expect(vi.mocked(batchApi.exportBatch).mock.calls[0]?.[5]).toBe(durableApi)
    await exportAs('JSON file')
    expect(await screen.findByText(/JSON includes every document/)).toBeVisible()
    await exportAs('Excel workbook')
    expect(await screen.findByText(/Members sheet lists every document/)).toBeVisible()
    vi.mocked(batchApi.exportBatch).mockResolvedValueOnce('cancelled')
    await exportAs('CSV file')
    await waitFor(() => expect(batchApi.exportBatch).toHaveBeenCalledTimes(4))
    expect(screen.queryByText(/Recall is unmeasured/)).not.toBeInTheDocument()

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('mounts BatchReviewGrid and performs read, approve, and finalize via injected DurableApi', async () => {
    let feedbackVersion = 0
    let approved = false
    const durableApi = makeMockDurableApi({
      readHead: vi.fn(async () => makeDurableState({ feedbackVersion })),
      readValues: vi.fn(async (id: string) =>
        makeDurablePage(id, 'Bronze Pin', {
          feedbackVersion,
          values: [
            {
              ...makeDurablePage(id, 'Bronze Pin').values[0]!,
              correction: approved
                ? {
                    revision: 1,
                    decision: { action: 'APPROVED', included: true, evidence: [] },
                  }
                : null,
            },
          ],
          reviewCounts: approved
            ? { required: 1, toCheck: 0, approved: 1, edited: 0, rejected: 0 }
            : { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 },
        }),
      ),
      saveCorrection: vi.fn(async () => {
        approved = true
        feedbackVersion = 1
        return {
          id: '51000000-0000-4000-8009-000000000002' as const,
          revision: 1,
          feedbackVersion: 1,
          included: true,
        }
      }),
      finalize: vi.fn(async () => undefined),
    })
    const onFinalized = vi.fn()

    render(
      <DurableApiProvider api={durableApi}>
        <BatchReviewGrid
          batch={makeBatch()}
          schemaNodes={[titleNode]}
          documentName={() => 'Report-A.pdf'}
          onBack={vi.fn()}
          onOpenMember={vi.fn()}
          onFinalized={onFinalized}
        />
      </DurableApiProvider>,
    )

    expect(await screen.findByText('Bronze Pin')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /Approve remaining/i }))
    await waitFor(() => expect(durableApi.saveCorrection).toHaveBeenCalledTimes(1))

    const finalizeButton = await screen.findByRole('button', { name: 'Mark as reviewed' })
    await waitFor(() => expect(finalizeButton).toBeEnabled())
    fireEvent.click(finalizeButton)
    await waitFor(() => expect(durableApi.finalize).toHaveBeenCalledWith(EXT_A1, {
      snapshotVersion: 1,
      feedbackVersion: 1,
    }))
    expect(onFinalized).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('mounts BatchCompareScreen in capability-driven legacy mode and exports via BatchApi without HTTP', async () => {
    const baseline = makeBatch({ batchExtractionId: BATCH_1, createdAt: '2026-12-01T10:00:00.000Z' })
    const target = makeBatch({
      batchExtractionId: BATCH_2,
      createdAt: '2026-12-02T10:00:00.000Z',
      members: [
        {
          extractionId: EXT_A2,
          sourceDocumentId: DOC_A_ID,
          sourceRepresentationRevisionId: SRC_REV_A,
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
      ],
    })
    const durableApi = makeMockDurableApi()
    const batchApi = makeMockBatchApi({
      capabilities: {
        schemaSuggestions: false,
        liveEstimate: false,
        batchCompareProjection: false,
      },
    })

    render(
      <DurableApiProvider api={durableApi}>
        <BatchApiProvider api={batchApi}>
          <BatchCompareScreen
            projectContextId={PROJECT_ID}
            batches={[target, baseline]}
            initialBaselineId={BATCH_1}
            initialTargetId={BATCH_2}
            documentName={() => 'Report-A.pdf'}
            onBack={vi.fn()}
            onCompareDocument={vi.fn()}
          />
        </BatchApiProvider>
      </DurableApiProvider>,
    )

    expect(await screen.findByText('Report-A.pdf')).toBeVisible()
    // Because batchCompareProjection is false, compareBatchExtractions was skipped completely.
    expect(batchApi.compareBatchExtractions).not.toHaveBeenCalled()
    expect(durableApi.readHead).toHaveBeenCalled()
    expect(durableApi.readValues).toHaveBeenCalled()

    // Also verify code-based fallback when capability is enabled and backend throws `unsupported_operation`.
    const fallbackBatchApi = makeMockBatchApi({
      capabilities: { batchCompareProjection: true },
    })
    const loaded = await loadBatchComparison(
      {
        projectContextId: PROJECT_ID,
        baseline,
        target,
        documentName: () => 'Report-A.pdf',
      },
      new AbortController().signal,
      { batchApi: fallbackBatchApi, durableApi },
    )
    expect(fallbackBatchApi.compareBatchExtractions).toHaveBeenCalledTimes(1)
    expect(loaded.model.rows).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /Export/i }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /CSV file/i }))
    await waitFor(() => expect(batchApi.exportBatchCompare).toHaveBeenCalledTimes(1))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('mounts ProjectContextsProvider, StudioHome, ProjectContextPage, useProjectPins, useSourceDocumentDownload, and useSavedMethod without HTTP', async () => {
    const durableApi = makeMockDurableApi()
    const batchApi = makeMockBatchApi()
    const projectApi = makeMockProjectApi()

    // 1. ProjectContextsProvider + StudioHome (async SQLite-backed pins + search + project list).
    render(
      <ProjectApiProvider api={projectApi}>
        <ProjectContextsProvider>
          <StudioHome
            onNavigate={vi.fn()}
            onOpenSourceDocument={vi.fn()}
          />
        </ProjectContextsProvider>
      </ProjectApiProvider>,
    )

    expect(await screen.findByText('Alpha Project')).toBeVisible()
    expect(screen.getByText('Beta Project')).toBeVisible()
    expect(projectApi.readPins).toHaveBeenCalled()

    // 2. Async pin toggle + rollback on persistence failure.
    const failingToggle = vi.fn(async () => {
      throw new Error('disk_full')
    })
    const pinApi = makeMockProjectApi({
      readPins: vi.fn(async () => new Set([PROJECT_ID])),
      togglePin: failingToggle,
    })
    const { result: pinResult } = renderHook(
      () => useProjectPins([makeProject(PROJECT_ID, 'Alpha'), makeProject(PROJECT_ID_2, 'Beta')]),
      {
        wrapper: ({ children }) => <ProjectApiProvider api={pinApi}>{children}</ProjectApiProvider>,
      },
    )
    await waitFor(() => expect(pinResult.current.pinned.has(PROJECT_ID)).toBe(true))
    act(() => {
      pinResult.current.togglePin(PROJECT_ID_2)
    })
    await waitFor(() => expect(failingToggle).toHaveBeenCalledWith(PROJECT_ID_2))
    await waitFor(() => expect(pinResult.current.pinned.has(PROJECT_ID_2)).toBe(false))

    // 3. useSourceDocumentDownload delegates to ProjectApi.downloadSource.
    const { result: dlResult } = renderHook(() => useSourceDocumentDownload(PROJECT_ID), {
      wrapper: ({ children }) => (
        <ProjectApiProvider api={projectApi}>{children}</ProjectApiProvider>
      ),
    })
    await act(async () => {
      await dlResult.current.downloadSource(DOC_A_ID, 'Report-A.pdf')
    })
    expect(projectApi.downloadSource).toHaveBeenCalledWith(
      PROJECT_ID,
      DOC_A_ID,
      'Report-A.pdf',
      expect.any(AbortSignal),
    )

    // 4. useSavedMethod delegates to BatchApi.readSavedMethod without HTTP.
    const { result: savedResult } = renderHook(() => useSavedMethod(), {
      wrapper: ({ children }) => <BatchApiProvider api={batchApi}>{children}</BatchApiProvider>,
    })
    await waitFor(() => expect(savedResult.current.state.status).toBe('ready'))
    expect(batchApi.readSavedMethod).toHaveBeenCalled()

    // 5. ProjectContextPage (Status, Sources, Schemas, Runs) with spreadsheets & evaluationRounds disabled.
    cleanup()
    function BranchLoader({ children }: { children: ReactNode }) {
      const { loadBranch } = useProjectContexts()
      useEffect(() => {
        loadBranch(PROJECT_ID)
      }, [loadBranch])
      return <>{children}</>
    }
    const { rerender } = render(
      <DurableApiProvider api={durableApi}>
        <BatchApiProvider api={batchApi}>
          <ProjectApiProvider api={projectApi}>
            <ProjectContextsProvider>
              <BranchLoader>
                <ProjectContextPage
                  projectContextId={PROJECT_ID}
                  resource={{ tab: 'sources' }}
                  onNavigate={vi.fn()}
                  onOpenSourceDocument={vi.fn()}
                />
              </BranchLoader>
            </ProjectContextsProvider>
          </ProjectApiProvider>
        </BatchApiProvider>
      </DurableApiProvider>,
    )
    expect(await screen.findByText('Alpha Project')).toBeVisible()
    rerender(
      <DurableApiProvider api={durableApi}>
        <BatchApiProvider api={batchApi}>
          <ProjectApiProvider api={projectApi}>
            <ProjectContextsProvider>
              <ProjectContextPage
                projectContextId={PROJECT_ID}
                resource={{ tab: 'schemas' }}
                onNavigate={vi.fn()}
                onOpenSourceDocument={vi.fn()}
              />
            </ProjectContextsProvider>
          </ProjectApiProvider>
        </BatchApiProvider>
      </DurableApiProvider>,
    )
    expect(await screen.findByText('Articles Template')).toBeVisible()
    expect(screen.queryByText(/suggest a template from a spreadsheet/i)).not.toBeInTheDocument()

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
